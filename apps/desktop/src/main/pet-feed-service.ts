import {
  FEED_MAX_DROP_BYTES,
  FEED_MAX_DROP_ITEMS,
  FEED_MAX_URL_CHARS,
  type FeedAddInput,
  type FeedReadClipboardResult,
} from "../shared/feed";
import type { PetFeedResult, RoleStamp } from "../shared/ipc";
import type { FeedService } from "./feed-service";

interface PetFeedOptions {
  feed: Pick<FeedService, "addLocal">;
  isCurrent: (stamp: unknown) => stamp is RoleStamp;
  readClipboard: (stamp: RoleStamp) => Promise<FeedReadClipboardResult>;
  onStart: () => void;
  onSaved: () => void;
}

const cancelled = "当前数字人已切换，请重新投喂";
const destinations = { notebook: "小记事本", treasure: "藏宝箱" };

function clipboardInput(result: FeedReadClipboardResult): FeedAddInput | undefined {
  if (result.ok && result.kind === "image" && result.dataBase64 && result.mime) {
    return { kind: "image", name: result.name, mime: result.mime, dataBase64: result.dataBase64 };
  }
  const text = result.ok && result.kind === "text" ? result.text?.trim() : undefined;
  if (!text) return undefined;
  if (text.length <= FEED_MAX_URL_CHARS && /^https?:\/\/\S+$/i.test(text)) {
    try {
      return { kind: "link", url: new URL(text).toString() };
    } catch {
      return { kind: "text", text };
    }
  }
  return { kind: "text", text };
}

export class PetFeedService {
  private pending = false;

  constructor(private readonly options: PetFeedOptions) {}

  isBusy(): boolean {
    return this.pending;
  }

  drop(rawInputs: unknown, expected: unknown): Promise<PetFeedResult> {
    return this.submit(expected, async (stamp) => {
      if (!Array.isArray(rawInputs) || !rawInputs.length || rawInputs.length > FEED_MAX_DROP_ITEMS) {
        return { ok: false, message: `一次请投喂 1 到 ${FEED_MAX_DROP_ITEMS} 项` };
      }
      let bytes = 0;
      for (const input of rawInputs) {
        const data = input && typeof input === "object" ? (input as { dataBase64?: unknown }).dataBase64 : undefined;
        if (typeof data !== "string") continue;
        bytes += Buffer.byteLength(data, "base64");
        if (bytes > FEED_MAX_DROP_BYTES) return { ok: false, message: "本批附件太大，请分开投喂" };
      }
      return this.save(stamp, rawInputs);
    });
  }

  paste(expected: unknown): Promise<PetFeedResult> {
    return this.submit(expected, async (stamp) => {
      const clipboard = await this.options.readClipboard(stamp);
      if (!this.options.isCurrent(stamp)) return { ok: false, message: cancelled };
      const input = clipboardInput(clipboard);
      if (!input) return { ok: false, message: clipboard.message ?? "剪贴板里没有文字或图片" };
      return this.save(stamp, [input]);
    });
  }

  private async submit(expected: unknown, operation: (stamp: RoleStamp) => Promise<PetFeedResult>): Promise<PetFeedResult> {
    if (!this.options.isCurrent(expected)) return { ok: false, message: cancelled };
    if (this.pending) return { ok: false, message: "正在保存上一批，请稍后重试" };
    this.pending = true;
    try {
      this.options.onStart();
      return await operation(expected);
    } catch {
      return { ok: false, message: this.options.isCurrent(expected) ? "未能完成投喂，请重试" : cancelled };
    } finally {
      this.pending = false;
    }
  }

  private async save(stamp: RoleStamp, inputs: readonly unknown[]): Promise<PetFeedResult> {
    let saved = 0;
    let failure = "未能保存，请检查内容后重试";
    const folders = new Set<string>();
    const isCurrent = () => this.options.isCurrent(stamp);
    try {
      for (const input of inputs) {
        if (!isCurrent()) break;
        const result = await this.options.feed.addLocal(stamp.roleId, input, isCurrent);
        if (result.ok && result.item) {
          saved += 1;
          folders.add(destinations[result.item.destination]);
        } else {
          failure = result.message;
        }
      }
      if (!isCurrent()) return { ok: false, saved, message: cancelled };
      if (!saved) return { ok: false, saved, message: failure };
      const destination = [...folders].join("和");
      if (saved < inputs.length) {
        return { ok: false, saved, message: `已存到${destination} ${saved} 项，${inputs.length - saved} 项未保存` };
      }
      return { ok: true, saved, message: `收好了，已放进${destination}` };
    } finally {
      if (saved) this.options.onSaved();
    }
  }
}
