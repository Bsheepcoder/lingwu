/**
 * 面板对话里的逐字输出与"打字中"状态。
 *
 * 只负责把一段文本按 `shared/typing` 的节奏铺到某个元素上，并给宿主一个
 * 可取消句柄；会话结构（历史、发送）仍由视图自己管。
 */

import { DEFAULT_TYPING, typingSchedule } from "../../shared/typing";

export interface Typewriter {
  /**
   * 在目标元素上逐字输出。
   *
   * 返回的 Promise 在「铺完 / 被 finish / 被 cancel / 被下一次 type 打断」
   * 时都会 resolve，宿主不必自己判竞态。
   */
  type(el: HTMLElement, text: string): Promise<void>;
  /** 立刻落定全文。 */
  finish(): void;
  /** 停在中途，保留已显示的片段。 */
  cancel(): void;
  /** 是否正在输出。 */
  busy(): boolean;
}

interface Session {
  stop: (jumpToFull: boolean) => void;
}

export function createTypewriter(): Typewriter {
  let current: Session | undefined;

  return {
    type(el: HTMLElement, text: string): Promise<void> {
      // 打断上一条：保留它已经铺出来的片段，避免整屏突然变成全文。
      current?.stop(false);
      const chars = Array.from(text);
      if (chars.length === 0) {
        el.textContent = "";
        return Promise.resolve();
      }
      const schedule = typingSchedule(text, DEFAULT_TYPING);
      el.textContent = "";
      const started = performance.now();
      let cursor = 0;

      return new Promise((resolve) => {
        let raf = 0;
        let settled = false;
        const settle = (jumpToFull: boolean): void => {
          if (settled) return;
          settled = true;
          cancelAnimationFrame(raf);
          if (jumpToFull) el.textContent = text;
          if (current === session) current = undefined;
          resolve();
        };
        const session: Session = { stop: settle };
        current = session;

        const step = (): void => {
          const elapsed = performance.now() - started;
          // 时间只增不减，游标单向前进即可，长回复也不用每帧从头扫。
          while (cursor < schedule.length && (schedule[cursor] ?? Infinity) <= elapsed) cursor += 1;
          el.textContent = chars.slice(0, cursor).join("");
          if (cursor >= chars.length) {
            settle(true);
            return;
          }
          raf = requestAnimationFrame(step);
        };
        raf = requestAnimationFrame(step);
      });
    },
    finish(): void {
      current?.stop(true);
    },
    cancel(): void {
      current?.stop(false);
    },
    busy(): boolean {
      return current !== undefined;
    },
  };
}
