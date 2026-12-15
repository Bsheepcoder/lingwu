/**
 * Agent 插件的按需安装与连接编排。
 *
 * 统一保证两条纪律：
 *  1. 默认不安装；首次连接时才执行插件自己的 prepare，并写入本机安装账本；
 *  2. 安装失败不改链接；卸载前先断开并停止适配器。
 */

import type { AgentCommandResult } from "../../shared/ipc";
import type { AgentPluginDefinition } from "./types";
import type { AgentPluginStore } from "./plugin-store";

export interface AgentPluginLifecycleOptions {
  definitions: () => readonly AgentPluginDefinition[];
  store: Pick<AgentPluginStore, "load" | "isInstalled" | "install" | "uninstall"> &
    Partial<Pick<AgentPluginStore, "getLoadError">>;
  linkedId: () => string | null | undefined;
  enabled: () => boolean;
  setLink: (id: string | null) => void;
  apply: () => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPromptPlugin(definition: AgentPluginDefinition): boolean {
  return definition.plugin.descriptor.installMode === "prompt";
}

export class AgentPluginLifecycle {
  private queueTail: Promise<void> = Promise.resolve();

  constructor(private readonly opts: AgentPluginLifecycleOptions) {}

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task, task);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 启动时读取账本；旧配置或手工删除留下的悬空链接会被清掉。 */
  init(): Promise<void> {
    return this.serialize(() => this.initUnlocked());
  }

  private async initUnlocked(): Promise<void> {
    await this.opts.store.load();
    // 账本读不出来时无法判断哪些插件仍安装着，保持现状比误清链接更安全。
    if (this.opts.store.getLoadError?.()) return;
    // prompt 插件归对应 Agent 管理；清掉旧版本误写入的本机安装记录。
    for (const definition of this.opts.definitions()) {
      if (isPromptPlugin(definition) && this.opts.store.isInstalled(definition.id)) {
        await this.opts.store.uninstall(definition.id).catch(() => {});
      }
    }
    const linked = this.opts.linkedId();
    const definition = linked
      ? this.opts.definitions().find((item) => item.id === linked)
      : undefined;
    const missingLocalInstall =
      definition !== undefined &&
      !isPromptPlugin(definition) &&
      !this.opts.store.isInstalled(definition.id);
    if (typeof linked === "string" && linked && (!definition || missingLocalInstall)) {
      this.opts.setLink(null);
      await this.opts.apply();
    }
  }

  isInstalled(id: string): boolean {
    const definition = this.opts.definitions().find((item) => item.id === id);
    if (definition && isPromptPlugin(definition)) return false;
    return this.opts.store.isInstalled(id);
  }

  installedIds(): string[] {
    const ids: string[] = [];
    for (const def of this.opts.definitions()) {
      if (!isPromptPlugin(def) && this.opts.store.isInstalled(def.id)) ids.push(def.id);
    }
    return ids;
  }

  /** 本机观察器连接前按需安装；prompt 插件只启动接收端，由 Agent 侧自行安装。 */
  connect(pluginId: string): Promise<AgentCommandResult> {
    return this.serialize(() => this.connectUnlocked(pluginId));
  }

  private async connectUnlocked(pluginId: string): Promise<AgentCommandResult> {
    if (!this.opts.enabled()) {
      return { ok: false, message: "请先开启 Agent 接入开关" };
    }
    const definition = this.opts.definitions().find((item) => item.id === pluginId);
    if (!definition) return { ok: false, message: `未找到插件 ${pluginId}` };

    const promptMode = isPromptPlugin(definition);
    const alreadyInstalled = promptMode ? false : this.opts.store.isInstalled(pluginId);
    if (!promptMode && definition.plugin.prepare) {
      let prepared: AgentCommandResult;
      try {
        prepared = await definition.plugin.prepare();
      } catch (error) {
        return { ok: false, message: `安装插件失败：${errorText(error)}` };
      }
      if (!prepared.ok) return prepared;
    }
    if (!promptMode && !alreadyInstalled) {
      try {
        await this.opts.store.install(pluginId);
      } catch (error) {
        return { ok: false, message: `保存插件安装状态失败：${errorText(error)}` };
      }
    }

    const previousLink = this.opts.linkedId() ?? null;
    try {
      this.opts.setLink(pluginId);
      await this.opts.apply();
    } catch (error) {
      this.opts.setLink(previousLink);
      await this.opts.apply().catch(() => {});
      if (!promptMode && !alreadyInstalled) {
        await definition.plugin.uninstall?.().catch(() => {});
        await this.opts.store.uninstall(pluginId).catch(() => {});
      }
      return { ok: false, message: `启动连接插件失败：${errorText(error)}` };
    }

    return {
      ok: true,
      message: promptMode
        ? `已启用 ${definition.name} 接入，等待 Agent 侧插件连接`
        : alreadyInstalled
          ? `已启用 ${definition.name} 接入`
          : `已安装并启用 ${definition.name} 接入`,
    };
  }

  /** 卸载前先断开并停止适配器，再让插件清理自己的本机资源。 */
  uninstall(pluginId: string): Promise<AgentCommandResult> {
    return this.serialize(() => this.uninstallUnlocked(pluginId));
  }

  private async uninstallUnlocked(pluginId: string): Promise<AgentCommandResult> {
    const definition = this.opts.definitions().find((item) => item.id === pluginId);
    if (!definition) return { ok: false, message: `未找到插件 ${pluginId}` };
    if (isPromptPlugin(definition)) {
      if (this.opts.linkedId() !== pluginId) {
        return {
          ok: false,
          message: `${definition.name} 由对应 Agent 维护，请在对应 Agent 中卸载`,
        };
      }
      this.opts.setLink(null);
      try {
        await this.opts.apply();
      } catch (error) {
        return { ok: false, message: `断开连接失败：${errorText(error)}` };
      }
      return {
        ok: true,
        message: `已断开 ${definition.name}；Agent 侧插件请在对应 Agent 中卸载`,
      };
    }
    if (!this.opts.store.isInstalled(pluginId)) {
      return { ok: false, message: `${definition.name} 尚未安装` };
    }

    if (this.opts.linkedId() === pluginId) {
      this.opts.setLink(null);
      try {
        await this.opts.apply();
      } catch (error) {
        return { ok: false, message: `断开连接失败：${errorText(error)}` };
      }
    }

    if (definition.plugin.uninstall) {
      let cleaned: AgentCommandResult;
      try {
        cleaned = await definition.plugin.uninstall();
      } catch (error) {
        return { ok: false, message: `卸载插件失败：${errorText(error)}` };
      }
      if (!cleaned.ok) return cleaned;
    }

    try {
      await this.opts.store.uninstall(pluginId);
    } catch (error) {
      return { ok: false, message: `保存插件卸载状态失败：${errorText(error)}` };
    }
    return { ok: true, message: `已卸载 ${definition.name} 插件` };
  }
}
