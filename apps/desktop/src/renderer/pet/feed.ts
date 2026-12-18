import {
  FEED_IMAGE_MIME_TYPES,
  FEED_MAX_DROP_BYTES,
  FEED_MAX_DROP_ITEMS,
  FEED_MAX_FILE_BYTES,
  FEED_MAX_IMAGE_BYTES,
  FEED_MAX_TEXT_CHARS,
  FEED_MAX_URL_CHARS,
  type FeedAddInput,
  type FeedImageMime,
} from "../../shared/feed";
import type { PetBridge, PetFeedResult, RoleStamp } from "../../shared/ipc";

const DRAG_TYPES = ["Files", "text/uri-list", "text/x-moz-url", "text/plain"];
const FEEDBACK_MS = 2600;

class DropInputError extends Error {}

function sameRole(first: RoleStamp | undefined, second: RoleStamp | undefined): boolean {
  return first?.roleId === second?.roleId &&
    first?.activationEpoch === second?.activationEpoch &&
    first?.profileRevision === second?.profileRevision &&
    first?.runtimeNonce === second?.runtimeNonce;
}

function imageMime(file: File): FeedImageMime | undefined {
  const declared = file.type as FeedImageMime;
  if (FEED_IMAGE_MIME_TYPES.includes(declared)) return declared;
  const extension = file.name.toLowerCase().split(".").pop();
  const inferred = `image/${extension === "jpg" ? "jpeg" : extension}` as FeedImageMime;
  return FEED_IMAGE_MIME_TYPES.includes(inferred) ? inferred : undefined;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = (): void => reject(new DropInputError("没有读到文件，请重新拖放"));
    reader.addEventListener("error", fail, { once: true });
    reader.addEventListener("abort", fail, { once: true });
    reader.addEventListener("load", () => {
      const data = reader.result;
      const separator = typeof data === "string" ? data.indexOf(";base64,") : -1;
      if (typeof data !== "string" || separator < 0) fail();
      else resolve(data.slice(separator + ";base64,".length));
    }, { once: true });
    reader.readAsDataURL(file);
  });
}

function httpLink(value: string): string | undefined {
  const url = value.trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return undefined;
  if (url.length > FEED_MAX_URL_CHARS) throw new DropInputError("链接太长了");
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

async function prepareDrop(transfer: DataTransfer, stillCurrent: () => boolean): Promise<FeedAddInput[]> {
  const files = Array.from(transfer.files);
  if (files.length === 0) {
    const url = transfer.getData("text/uri-list").split(/\r?\n/).map(line => line.trim())
      .filter(line => line && !line.startsWith("#"))[0] ?? transfer.getData("text/x-moz-url").split(/\r?\n/)[0];
    const plain = transfer.getData("text/plain").trim();
    const link = httpLink(url ?? "") ?? httpLink(plain);
    if (link) return [{ kind: "link", url: link }];
    if (!plain || /^file:\/\//i.test(plain)) throw new DropInputError("请拖放文件、图片、文字或网页链接");
    if (plain.length > FEED_MAX_TEXT_CHARS * 2 || [...plain].length > FEED_MAX_TEXT_CHARS) {
      throw new DropInputError("文字太长了，请分几次投喂");
    }
    return [{ kind: "text", text: plain }];
  }

  if (files.length > FEED_MAX_DROP_ITEMS || files.reduce((total, file) => total + file.size, 0) > FEED_MAX_DROP_BYTES) {
    throw new DropInputError("这一批文件太多或太大，请分几次投喂");
  }
  const entries = files.map(file => {
    const mime = imageMime(file);
    if (file.size === 0) throw new DropInputError("请拖放有内容的文件");
    if (file.size > (mime ? FEED_MAX_IMAGE_BYTES : FEED_MAX_FILE_BYTES)) {
      throw new DropInputError(mime ? "图片太大了" : "文件太大了");
    }
    return { file, mime, name: file.name.split(/[\\/]/).pop() || "附件" };
  });

  const inputs: FeedAddInput[] = [];
  for (const { file, mime, name } of entries) {
    if (!stillCurrent()) break;
    const dataBase64 = await readBase64(file);
    inputs.push(mime
      ? { kind: "image", name, mime, dataBase64 }
      : { kind: "file", name, mime: file.type || undefined, dataBase64 });
  }
  return inputs;
}

interface PetFeedOptions {
  stage: HTMLElement;
  body: HTMLElement;
  feedback: HTMLElement;
  pasteButton: HTMLButtonElement;
  bridge: Pick<PetBridge, "getFeedRole" | "feedDrop" | "feedPaste">;
  hitBody: (event: DragEvent) => boolean;
  onEnter: () => void;
}

export function attachPetFeed(options: PetFeedOptions) {
  const { stage, body, feedback, pasteButton, bridge, hitBody, onEnter } = options;
  let role: RoleStamp | undefined;
  let roleVersion = 0;
  let dragRole: RoleStamp | undefined;
  let pending: symbol | undefined;
  let feedbackTimer: number | undefined;

  function setFeedback(text: string, tone?: "success" | "error"): void {
    if (feedbackTimer !== undefined) window.clearTimeout(feedbackTimer);
    feedbackTimer = undefined;
    feedback.textContent = text;
    feedback.dataset.tone = tone ?? "";
    feedback.dataset.show = text ? "1" : "0";
    if (text && tone) feedbackTimer = window.setTimeout(() => setFeedback(""), FEEDBACK_MS);
  }

  function showResult(result: PetFeedResult, stamp: RoleStamp): void {
    if (sameRole(role, stamp)) setFeedback(result.message, result.ok ? "success" : "error");
  }

  function syncPaste(): void {
    pasteButton.disabled = !role || !!pending || !bridge.feedPaste;
  }

  function setRole(stamp: RoleStamp | undefined): void {
    roleVersion += 1;
    if (sameRole(role, stamp)) return;
    role = stamp;
    pending = undefined;
    body.dataset.feedOver = "0";
    setFeedback("");
    syncPaste();
  }

  function endDrag(): void {
    dragRole = undefined;
    body.dataset.feedOver = "0";
  }

  async function submit(
    stamp: RoleStamp,
    perform: (stillCurrent: () => boolean) => Promise<PetFeedResult | undefined>,
  ): Promise<void> {
    if (pending || !sameRole(role, stamp)) return;
    const request = Symbol();
    pending = request;
    syncPaste();
    setFeedback("正在收下…");
    const stillCurrent = () => pending === request && sameRole(role, stamp);
    try {
      const result = await perform(stillCurrent);
      if (result && stillCurrent()) showResult(result, stamp);
    } catch (error) {
      if (stillCurrent()) {
        setFeedback(error instanceof DropInputError ? error.message : "未能收下，请重试", "error");
      }
    } finally {
      if (pending === request) {
        pending = undefined;
        syncPaste();
      }
    }
  }

  function pointToBody(event: DragEvent): void {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const insideBody = hitBody(event);
    if (insideBody && transfer.types.length > 0) event.preventDefault();
    const overBody = transfer.types.some(type => DRAG_TYPES.includes(type)) && insideBody;
    if (overBody && role && !dragRole) {
      dragRole = role;
      onEnter();
    }
    const allowed = overBody && !!dragRole && sameRole(role, dragRole) && !pending && !!bridge.feedDrop;
    transfer.dropEffect = allowed ? "copy" : "none";
    body.dataset.feedOver = allowed ? "1" : "0";
  }

  stage.addEventListener("dragenter", pointToBody);
  stage.addEventListener("dragover", pointToBody);
  stage.addEventListener("dragleave", event => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !stage.contains(next)) endDrag();
  });
  stage.addEventListener("dragend", endDrag);
  stage.addEventListener("drop", event => {
    const transfer = event.dataTransfer;
    const stamp = dragRole;
    if (transfer && hitBody(event) && transfer.types.length > 0) event.preventDefault();
    endDrag();
    if (!transfer || !stamp || !hitBody(event) || !bridge.feedDrop) return;
    void submit(stamp, async stillCurrent => {
      const inputs = await prepareDrop(transfer, stillCurrent);
      if (stillCurrent()) return bridge.feedDrop(inputs, stamp);
      return undefined;
    });
  });

  return {
    async loadRole(): Promise<void> {
      const before = roleVersion;
      const stamp = await bridge.getFeedRole?.().catch(() => undefined);
      if (before === roleVersion) setRole(stamp);
    },
    setRole,
    showResult,
    receiving: () => !!dragRole,
    paste(): void {
      const stamp = role;
      if (stamp && bridge.feedPaste) void submit(stamp, () => bridge.feedPaste(stamp));
    },
    reset(): void {
      endDrag();
      pending = undefined;
      setFeedback("");
      syncPaste();
    },
  };
}
