import type { DebugBridge, PetBridge } from "../shared/ipc";

declare global {
  interface Window {
    pet: PetBridge;
    debug: DebugBridge;
  }
}

export {};
