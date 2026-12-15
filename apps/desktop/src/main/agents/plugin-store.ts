/**
 * Agent 接入插件的本机安装账本。
 *
 * 插件默认不安装；只有用户发起连接时才写入记录。账本放在 userData 下，
 * 不进入多设备同步，避免一台机器的安装状态被带到另一台机器。
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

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
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async load(): Promise<void> {
    this.records.clear();
    try {
      const raw: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (!raw || typeof raw !== "object") return;
      const plugins = (raw as { plugins?: unknown }).plugins;
      if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return;
      for (const [id, value] of Object.entries(plugins as Record<string, unknown>)) {
        const record = cleanRecord(id, value);
        if (record) this.records.set(id, record);
      }
    } catch {
      // 首次启动、文件损坏或读取失败都按未安装处理，不阻塞启动。
    }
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

  async uninstall(id: string): Promise<void> {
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
    const run = this.writeChain.then(async () => {
      const doc: StoreDoc = { schema: 1, plugins: {} };
      for (const [id, record] of this.records) {
        doc.plugins[id] = {
          installedAt: record.installedAt,
          ...(record.version ? { version: record.version } : {}),
        };
      }
      const dir = path.dirname(this.file);
      const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
      await mkdir(dir, { recursive: true });
      await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
      try {
        await rename(tmp, this.file);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    });
    this.writeChain = run.catch(() => {});
    return run;
  }
}
