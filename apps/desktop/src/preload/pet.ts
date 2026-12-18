/**
 * 桌宠页的 preload：只暴露必要的方法。
 * contextIsolation 开着，渲染层拿不到 Node。
 */

import { contextBridge, ipcRenderer } from "electron";

import type {
  ChatSendInput,
  ContentAnchor,
  PetChatSendResult,
  PetChatView,
  PetCommand,
  PetBridge,
  PetFeedResult,
  RoleStamp,
} from "../shared/ipc";

const bridge: PetBridge = {
  reportContentSize: (size, anchor?: ContentAnchor) =>
    ipcRenderer.send("pet:content-size", size, anchor),
  reportVideoHitbox: (hitbox) => ipcRenderer.send("pet:video-hitbox", hitbox),
  beginWindowMove: () => ipcRenderer.send("pet:drag-begin"),
  moveWindow: () => ipcRenderer.send("pet:drag-move"),
  endWindowMove: () => ipcRenderer.send("pet:drag-end"),
  openMenu: () => ipcRenderer.send("pet:open-menu"),
  openPanel: (view) => ipcRenderer.send("pet:open-panel", view),
  hidePet: () => ipcRenderer.send("pet:hide"),
  setComposerOpen: (open) => ipcRenderer.send("pet:composer-open", open),
  getChat: () => ipcRenderer.invoke("pet:chat") as Promise<PetChatView>,
  sendChat: (input: string | ChatSendInput) =>
    ipcRenderer.invoke("pet:chat-send", input) as Promise<PetChatSendResult>,
  onCommand: (cb) => {
    const listener = (_e: unknown, cmd: PetCommand): void => cb(cmd);
    ipcRenderer.on("pet:command", listener);
    return () => {
      ipcRenderer.removeListener("pet:command", listener);
    };
  },
  getCharacter: () => ipcRenderer.invoke("pet:character"),
  getFeedRole: () => ipcRenderer.invoke("pet:feed-role") as Promise<RoleStamp | undefined>,
  feedDrop: (inputs, stamp) => ipcRenderer.invoke("pet:feed-drop", inputs, stamp) as Promise<PetFeedResult>,
  feedPaste: (stamp) => ipcRenderer.invoke("pet:feed-paste", stamp) as Promise<PetFeedResult>,
};

contextBridge.exposeInMainWorld("pet", bridge);
