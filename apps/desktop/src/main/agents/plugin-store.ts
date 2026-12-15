/**
 * Agent 接入插件的本机安装账本。
 *
 * 插件默认不安装；只有用户发起连接时才写入记录。账本放在 userData 下，
 * 不进入多设备同步，避免一台机器的安装状态被带到另一台机器。
 */

import { readFile } from "node:fs/promises";

import { writeFileAtomic } from "../atomic-file";

export interface AgentPluginInstallRecord {
  id: string;
  installedAt: number;
  version?: string;
}

interface StoreDoc {
  schema: 1;
  plugins: Record<string, { installedAt: number; version?: string }>;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanRecord(id: string, raw: unknown): AgentPluginInstallRecord | undefined {
  if (!ID_RE.test(id) || !raw || typeof raw !== "object") return undefined;
  const o = raw as { installedAt?: unknown; version?: unknown };
  const installedAt =
    typeof o.installedAt === "number" && Number.isFinite(o.installedAt) && o.installedAt > 0
      ? o.installedAt
      : Date.now();
  const version = typeof o.version === "string" && o.version.trim() ? o.version.trim() : undefined;
  return {
    id,
    installedAt,
    ...(version ? { version } : {}),
  };
}

export class AgentPluginStore {
  private records = new Map<string, AgentPluginInstallRecord>();
  private queueTail: Promise<void> = Promise.resolve();
  private loaded = false;
  private loadError: string | undefined;

  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task, task);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private failLoad(message: string): void {
    this.records.clear();
    this.loadError = message;
    console.error(`[agent-plugin-store] ${message}`);
  }

  load(): Promise<void> {
    return this.serialize(() => this.loadUnlocked());
  }

  private async loadUnlocked(): Promise<void> {
    this.loaded = true;
    this.loadError = undefined;
    this.records.clear();
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.failLoad(`读取插件安装账本失败：${errorText(error)}`);
      return;
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isObj(raw) || raw.schema !== 1 || !isObj(raw.plugins)) {
        throw new Error("账本结构不合法");
      }
      const next = new Map<string, AgentPluginInstallRecord>();
      for (const [id, value] of Object.entries(raw.plugins)) {
        const record = cleanRecord(id, value);
        if (!record) throw new Error(`账本包含非法记录：${id.slice(0, 80)}`);
        next.set(id, record);
      }
      this.records = next;
    } catch (error) {
      this.failLoad(`插件安装账本已损坏：${errorText(error)}`);
    }
  }

  getLoadError(): string | undefined {
    return this.loadError;
  }

  isInstalled(id: string): boolean {
    return this.records.has(id);
  }

  get(id: string): AgentPluginInstallRecord | undefined {
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  all(): AgentPluginInstallRecord[] {
    return [...this.records.values()]
      .map((record) => ({ ...record }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async install(id: string, meta: { version?: string } = {}): Promise<AgentPluginInstallRecord> {
    if (!ID_RE.test(id)) throw new Error(`非法的插件 id：${id}`);
    return this.serialize(() => this.installUnlocked(id, meta));
  }

  private ensureWritable(): void {
    if (!this.loaded) throw new Error("插件安装账本尚未加载");
    if (this.loadError) {
      throw new Error(`${this.loadError}；已保留原账本，请修复后再重试`);
    }
  }

  private async installUnlocked(
    id: string,
    meta: { version?: string },
  ): Promise<AgentPluginInstallRecord> {
    this.ensureWritable();
    const existing = this.records.get(id);
    const version = meta.version?.trim() || undefined;
    const record: AgentPluginInstallRecord = {
      id,
      installedAt: existing?.installedAt ?? this.now(),
      ...(version ? { version } : existing?.version ? { version: existing.version } : {}),
    };
    this.records.set(id, record);
    try {
      await this.persist();
    } catch (error) {
      if (existing) this.records.set(id, existing);
      else this.records.delete(id);
      throw error;
    }
    return { ...record };
  }

  uninstall(id: string): Promise<void> {
    return this.serialize(() => this.uninstallUnlocked(id));
  }

  private async uninstallUnlocked(id: string): Promise<void> {
    this.ensureWritable();
    const existing = this.records.get(id);
    if (!existing) return;
    this.records.delete(id);
    try {
      await this.persist();
    } catch (error) {
      this.records.set(id, existing);
      throw error;
    }
  }

  private persist(): Promise<void> {
    const doc: StoreDoc = { schema: 1, plugins: {} };
    for (const [id, record] of this.records) {
      doc.plugins[id] = {
        installedAt: record.installedAt,
        ...(record.version ? { version: record.version } : {}),
      };
    }
    return writeFileAtomic(this.file, `${JSON.stringify(doc, null, 2)}\n`);
  }
}
