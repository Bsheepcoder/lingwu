/**
 * JSON 快照目录观察者（L2 传输层）。
 *
 * 与具体 Agent 无关：盯一个目录里匹配的文件，内容（mtime）变化时解析并回调。
 * 适配器只关心"拿到了一份新快照"，不关心 watch/poll 的实现。
 *
 * 为什么同时用 fs.watch 和轮询：`fs.watch` 在网络盘、编辑器改名、监听建立前
 * 的写入等情况下会静默漏事件；本地目录轮询一次 stat 代价可忽略，两者互补。
 */

import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export interface SnapshotWatcherOptions<T> {
  dir: string;
  /** 只处理文件名匹配的条目。 */
  match: (name: string) => boolean;
  /** 解析文本；返回 undefined 表示跳过（坏文件不崩）。 */
  parse: (text: string) => T | undefined;
  onSnapshot: (value: T, name: string, mtimeMs: number) => void;
  /** fs.watch 事件防抖（默认 300ms）。 */
  debounceMs?: number;
  /** 轮询补查周期（默认 1500ms）。 */
  pollMs?: number;
  onError?: (e: unknown) => void;
}

export class JsonSnapshotWatcher<T> {
  private watcher: FSWatcher | undefined;
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private readonly known = new Map<string, number>();
  private stopped = false;

  constructor(private readonly opts: SnapshotWatcherOptions<T>) {}

  async start(): Promise<void> {
    await this.scan();
    try {
      this.watcher = watch(this.opts.dir, { persistent: false }, () => this.schedule());
      this.watcher.on("error", () => this.closeWatch());
    } catch {
      // 目录不支持 watch：退化为纯轮询
      this.closeWatch();
    }
    this.poll = setInterval(() => void this.scan(), this.opts.pollMs ?? 1500);
    this.poll.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.debounce) clearTimeout(this.debounce);
    if (this.poll) clearInterval(this.poll);
    this.closeWatch();
  }

  private closeWatch(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  private schedule(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.scan(), this.opts.debounceMs ?? 300);
    this.debounce.unref?.();
  }

  private async scan(): Promise<void> {
    if (this.stopped) return;
    let names: string[];
    try {
      names = await readdir(this.opts.dir);
    } catch {
      return; // 目录还不存在（Agent 未安装/未启动）：静默
    }
    for (const name of names) {
      if (!this.opts.match(name)) continue;
      const full = path.join(this.opts.dir, name);
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(full)).mtimeMs;
      } catch {
        continue;
      }
      if (this.known.get(name) === mtimeMs) continue;
      this.known.set(name, mtimeMs);
      let text: string;
      try {
        text = await readFile(full, "utf8");
      } catch (e) {
        this.opts.onError?.(e);
        continue;
      }
      const value = this.opts.parse(text);
      if (value === undefined) continue;
      this.opts.onSnapshot(value, name, mtimeMs);
    }
  }
}
