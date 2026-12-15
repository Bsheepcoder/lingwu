/**
 * JSONL 增量读取（L2 传输层）。
 *
 * 与具体 Agent 无关：盯一个目录里匹配的 `.jsonl`，从上次读到的字节偏移继续读，
 * 每读到一行完整记录就回调。适用于 Codex / Claude Code 这类"每行一个 JSON 事件"的
 * 会话日志——它们本来就要靠这份文件做会话恢复，所以我们不需要对方配合。
 *
 * 三条必须遵守的规则（不做就会丢事件或读半行）：
 *  1. **按偏移读，不整文件重读**。日志可能有几十 MB，重读会卡住主进程。
 *  2. **半行要缓存**。写入方可能只 flush 了一半，JSON.parse 失败不能当坏文件丢掉，
 *     下次从缓存拼起来继续。
 *  3. **文件变小视为轮转/重写**，偏移归零重读，避免读到旧内容的尾巴。
 */

import { watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

export interface JsonlTailOptions<T> {
  dir: string;
  /** 只跟匹配的文件；返回 true 才读。 */
  match: (name: string) => boolean;
  /** 解析一行；返回 undefined 表示这行不是我们需要的事件（跳过，不算错误）。 */
  parse: (line: string) => T | undefined;
  onEvent: (value: T, file: string) => void;
  /** 轮询补查周期；`fs.watch` 会漏事件，轮询兜底。 */
  pollMs?: number;
  /** 只读最近 N 个文件，避免首次启动把历史会话全读一遍。 */
  maxFiles?: number;
  /** 单次读取上限，防止首次读超大历史文件时把内存打满。 */
  maxBytesPerRead?: number;
  onError?: (e: unknown, file?: string) => void;
}

interface FileState {
  offset: number;
  /** 上一次读剩下、没构成完整一行的尾巴。 */
  pending: string;
  /** 首次遇到时就跳过往后读：历史内容不该重新灌进状态。 */
  primed: boolean;
}

const DEFAULT_POLL_MS = 1200;
const DEFAULT_MAX_FILES = 12;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

export class JsonlTail<T> {
  private readonly files = new Map<string, FileState>();
  private watcher: FSWatcher | undefined;
  private poll: NodeJS.Timeout | undefined;
  private stopped = false;
  private scanning = false;
  private rescanRequested = false;

  constructor(private readonly opts: JsonlTailOptions<T>) {}

  async start(): Promise<void> {
    await this.scan(true);
    try {
      this.watcher = watch(this.opts.dir, { persistent: false }, () => void this.scan(false));
      this.watcher.on("error", () => this.closeWatch());
    } catch {
      this.closeWatch();
    }
    this.poll = setInterval(() => void this.scan(false), this.opts.pollMs ?? DEFAULT_POLL_MS);
    this.poll.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = undefined;
    this.closeWatch();
  }

  private closeWatch(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /**
   * @param initial 首次扫描：把已有文件记为"已读到末尾"，只跟新写入。
   *
   * 为什么跳过历史：灵坞启动时最旧的那份会话可能已经结束几小时了，
   * 把它当成"正在工作"会让宠物一开机就跳错状态。
   */
  private async scan(initial: boolean): Promise<void> {
    if (this.stopped) return;
    if (this.scanning) {
      this.rescanRequested = true;
      return;
    }
    this.scanning = true;
    try {
      await this.scanOnce(initial);
    } finally {
      this.scanning = false;
      if (this.rescanRequested && !this.stopped) {
        this.rescanRequested = false;
        void this.scan(false);
      }
    }
  }

  private async scanOnce(initial: boolean): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.opts.dir, { recursive: true }) as string[];
    } catch {
      return;
    }
    const matched = entries
      .filter((name) => this.opts.match(path.basename(name)))
      .map((name) => path.join(this.opts.dir, name));
    const dated = (
      await Promise.all(
        matched.map(async (full) => {
          try {
            return { full, mtime: (await stat(full)).mtimeMs };
          } catch {
            return undefined;
          }
        }),
      )
    ).filter((item): item is { full: string; mtime: number } => item !== undefined);
    const names = dated
      .sort((a, b) => b.mtime - a.mtime || a.full.localeCompare(b.full))
      .slice(0, this.opts.maxFiles ?? DEFAULT_MAX_FILES)
      .map((item) => item.full);

    for (const full of names) {
      try {
        await this.readFile(full, initial);
      } catch (e) {
        this.opts.onError?.(e, full);
      }
    }
  }

  private async readFile(full: string, initial: boolean): Promise<void> {
    let size: number;
    try {
      size = (await stat(full)).size;
    } catch {
      this.files.delete(full);
      return;
    }

    let state = this.files.get(full);
    if (!state) {
      state = { offset: initial ? size : 0, pending: "", primed: initial };
      this.files.set(full, state);
      if (initial) return;
    }
    // 文件被截断/重写：偏移失效，从头读。
    if (size < state.offset) {
      state.offset = 0;
      state.pending = "";
    }
    if (size === state.offset) return;

    const limit = this.opts.maxBytesPerRead ?? DEFAULT_MAX_BYTES;
    const start = Math.max(state.offset, size - limit);
    const length = size - start;
    if (length <= 0) return;

    const handle = await open(full, "r");
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      state.offset = size;
      this.consume(full, state, buffer.toString("utf8"));
    } finally {
      await handle.close();
    }
  }

  /** 按行切分；最后一段没有换行就先留着，等下次写入补齐。 */
  private consume(full: string, state: FileState, chunk: string): void {
    const text = state.pending + chunk;
    const lines = text.split("\n");
    state.pending = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let value: T | undefined;
      try {
        value = this.opts.parse(trimmed);
      } catch (e) {
        this.opts.onError?.(e, full);
        continue;
      }
      if (value !== undefined) this.opts.onEvent(value, full);
    }
    // 半行太长（超过单次读取上限）说明不是我们认识的格式，丢掉避免无限增长。
    const cap = this.opts.maxBytesPerRead ?? DEFAULT_MAX_BYTES;
    if (state.pending.length > cap) state.pending = "";
  }

  /** 只读使用：当前跟踪了哪些文件，给诊断面板用。 */
  tracked(): { file: string; offset: number }[] {
    return [...this.files.entries()].map(([file, state]) => ({ file, offset: state.offset }));
  }
}
