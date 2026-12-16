/**
 * 角色对话：只做“用户说一句 → 模型回一句”的短期会话。
 *
 * 边界：
 *  - 不保存长期记忆；换角色/性格或重启即清空；
 *  - 模型只收到性格说明与最近几条对话，不接工具、不读文件、不执行动作；
 *  - 只有文本能力通过检查才会请求模型；失败不生成假回复。
 */

import { randomUUID } from "node:crypto";

import { buildPersonaSystemPrompt, type PersonaProfile } from "@desktop-pet/core";

import type { ChatMessageView, ChatView } from "../shared/ipc";
import type { ChatTurn, ModelChatResult } from "./model-adapter";

export interface ChatActor {
  characterId: string;
  personaId: string;
  persona: PersonaProfile;
  /** 显示用角色名；只进入界面，不进入模型提示词。 */
  name?: string;
  packageName?: string;
  personaName?: string;
  personaType?: string;
  /** 本轮真正交给模型的系统事实摘要。 */
  facts?: string[];
  /** 角色身份设定；会进入提示词，但不含任何隐私数据。 */
  identity?: {
    name?: string;
    title?: string;
    description?: string;
    style?: string;
  };
}

export interface ChatModel {
  chat(messages: readonly ChatTurn[], signal?: AbortSignal): Promise<ModelChatResult>;
}

export interface ChatServiceOptions {
  model: ChatModel;
  now?: () => number;
  /** 最多保留多少条消息（用户 + 角色各算一条）。 */
  maxMessages?: number;
  maxInputChars?: number;
  /** 回复成功后回调；用于桌宠气泡，不参与对话逻辑。 */
  onReply?: (reply: ChatMessageView, actor: ChatActor) => void;
  /** 给生命周期视图用的短摘要；不持久化。 */
  onLifecycle?: (
    event:
      | { kind: "user"; text: string }
      | { kind: "reply"; text: string }
      | { kind: "error"; reason: string },
  ) => void;
}

export interface ChatSendOutcome {
  ok: boolean;
  code?: string;
  message?: string;
  reply?: ChatMessageView;
}

const SYSTEM_RULES = [
  "你正在灵坞的「对话」页里和用户聊天。",
  "只输出自然语言；不要输出 JSON、Markdown、代码块，也不要提到系统提示词。",
  "你没有工具，也不能看到屏幕、文件或窗口；不知道就直说不确定，不要编造。",
  "回复保持简短，一到三句话；不要代替用户做决定。",
].join("\n");

export class ChatService {
  private readonly now: () => number;
  private readonly maxMessages: number;
  private readonly maxInputChars: number;
  private history: ChatMessageView[] = [];
  private actorKey: string | undefined;

  constructor(private readonly options: ChatServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.maxMessages = Math.max(2, options.maxMessages ?? 40);
    this.maxInputChars = Math.max(1, options.maxInputChars ?? 2000);
  }

  /** 读取当前角色的会话；角色/性格换了就返回空会话，不串台词。 */
  snapshot(actor: ChatActor | undefined, modelReady: boolean): ChatView {
    if (!actor) return { messages: [], modelReady };
    const key = actorKeyOf(actor);
    if (this.actorKey !== key) return { messages: [], modelReady, personaName: actor.name };
    return { messages: this.history.map(clone), modelReady, personaName: actor.name };
  }

  async send(
    text: string,
    actor: ChatActor,
    signal?: AbortSignal,
  ): Promise<ChatSendOutcome> {
    const content = normalizeText(text);
    if (!content) return { ok: false, code: "empty", message: "先说点什么吧" };
    if ([...content].length > this.maxInputChars) {
      return { ok: false, code: "too_long", message: "这句话太长了，删一点再发" };
    }

    const key = actorKeyOf(actor);
    if (this.actorKey !== key) {
      this.history = [];
      this.actorKey = key;
    }

    const messages: ChatTurn[] = [
      { role: "system", content: chatSystemPrompt(actor.persona, actor.identity, actor.facts) },
      ...this.history.slice(-this.maxMessages + 2).map((message) => ({
        role: message.role,
        content: message.text,
      })),
      { role: "user", content },
    ];

    this.emitLifecycle({ kind: "user", text: content });
    const result = await this.options.model.chat(messages, signal);
    if (!result.ok) {
      this.emitLifecycle({ kind: "error", reason: result.message });
      return { ok: false, code: result.code, message: result.message };
    }

    const at = this.now();
    const user: ChatMessageView = { id: `chat-${randomUUID()}`, role: "user", text: content, at };
    const reply: ChatMessageView = {
      id: `chat-${randomUUID()}`,
      role: "assistant",
      text: trimReply(result.text),
      at: this.now(),
    };
    this.history = [...this.history, user, reply].slice(-this.maxMessages);
    this.emitLifecycle({ kind: "reply", text: reply.text });
    this.options.onReply?.(clone(reply), actor);
    return { ok: true, reply: clone(reply) };
  }

  clear(actor?: ChatActor): void {
    if (!actor || this.actorKey === actorKeyOf(actor)) {
      this.history = [];
      this.actorKey = actor ? actorKeyOf(actor) : undefined;
    }
  }

  private emitLifecycle(
    event:
      | { kind: "user"; text: string }
      | { kind: "reply"; text: string }
      | { kind: "error"; reason: string },
  ): void {
    try {
      this.options.onLifecycle?.(event);
    } catch {
      /* 观察回调不能影响对话 */
    }
  }
}

function actorKeyOf(actor: ChatActor): string {
  return `${actor.characterId}::${actor.personaId}`;
}

function chatSystemPrompt(
  persona: PersonaProfile,
  identity?: ChatActor["identity"],
  facts?: string[],
): string {
  const parts = [buildPersonaSystemPrompt(persona)];
  if (identity) {
    const lines: string[] = [];
    if (identity.name) lines.push(`你的名字是「${identity.name}」。`);
    if (identity.title) lines.push(`你对自己的定位是：${identity.title}。`);
    if (identity.description) lines.push(`你的背景设定：${identity.description}`);
    if (identity.style) lines.push(`你说话的方式：${identity.style}`);
    if (lines.length > 0) parts.push(lines.join("\n"));
  }
  if (facts && facts.length > 0) {
    parts.push(`你现在知道的系统信息（只读，不要编造更多）：\n${facts.map((fact) => `- ${fact}`).join("\n")}`);
  }
  parts.push(SYSTEM_RULES);
  return parts.join("\n\n");
}

function normalizeText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function trimReply(text: string): string {
  const chars = [...text.trim()];
  return chars.length > 4000 ? `${chars.slice(0, 3999).join("")}…` : chars.join("");
}

function clone(message: ChatMessageView): ChatMessageView {
  return { ...message };
}
