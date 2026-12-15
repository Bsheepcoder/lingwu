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
  store: Pick<AgentPluginStore, "load" | "isInstalled" | "install" | "uninstall">;
  linkedId: () => string | null | undefined;
  enabled: () => boolean;
  setLink: (id: string | null) => void;
  apply: () => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AgentPluginLifecycle {
  constructor(private readonly opts: AgentPluginLifecycleOptions) {}

  /** 启动时读取账本；旧配置或手工删除留下的悬空链接会被清掉。 */
  async init(): Promise<void> {
    await this.opts.store.load();
    const linked = this.opts.linkedId();
    const known = linked
      ? this.opts.definitions().some((definition) => definition.id === linked)
      : false;
    if (typeof linked === "string" && linked && (!known || !this.opts.store.isInstalled(linked))) {
      this.opts.setLink(null);
      await this.opts.apply();
    }
  }

  isInstalled(id: string): boolean {
    return this.opts.store.isInstalled(id);
  }

  installedIds(): string[] {
    const ids: string[] = [];
    for (const def of this.opts.definitions()) {
      if (this.opts.store.isInstalled(def.id)) ids.push(def.id);
    }
    return ids;
  }

  /** 连接前按需安装；只有安装成功后才写入 linkedAdapterId 并启动适配器。 */
  async connect(pluginId: string): Promise<AgentCommandResult> {
    if (!this.opts.enabled()) {
      return { ok: false, message: "请先开启 Agent 接入开关" };
    }
    const definition = this.opts.definitions().find((item) => item.id === pluginId);
    if (!definition) return { ok: false, message: `未找到插件 ${pluginId}` };

    const alreadyInstalled = this.opts.store.isInstalled(pluginId);
    if (definition.plugin.prepare) {
      let prepared: AgentCommandResult;
      try {
        prepared = await definition.plugin.prepare();
      } catch (error) {
        return { ok: false, message: `安装插件失败：${errorText(error)}` };
      }
      if (!prepared.ok) return prepared;
    }
    if (!alreadyInstalled) {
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
      if (!alreadyInstalled) {
        await definition.plugin.uninstall?.().catch(() => {});
        await this.opts.store.uninstall(pluginId).catch(() => {});
      }
      return { ok: false, message: `启动连接插件失败：${errorText(error)}` };
    }

    return {
      ok: true,
      message: alreadyInstalled
        ? `已启用 ${definition.name} 接入`
        : `已安装并启用 ${definition.name} 接入`,
    };
  }

  /** 卸载前先断开并停止适配器，再让插件清理自己的本机资源。 */
  async uninstall(pluginId: string): Promise<AgentCommandResult> {
    const definition = this.opts.definitions().find((item) => item.id === pluginId);
    if (!definition) return { ok: false, message: `未找到插件 ${pluginId}` };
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
