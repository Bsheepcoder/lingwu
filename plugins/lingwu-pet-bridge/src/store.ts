import type { Snapshot } from "./reducer";

export interface BridgeState {
  code: string;
  ports: number[];
  boundPort: number | undefined;
  connected: boolean;
  lastError: string | undefined;
  lastSnapshot: Snapshot | undefined;
  lastSentAt: number | undefined;
}

const state: BridgeState = {
  code: "",
  ports: [18731, 18732, 18733, 18734, 18735, 18736, 18737, 18738, 18739, 18740],
  boundPort: undefined,
  connected: false,
  lastError: undefined,
  lastSnapshot: undefined,
  lastSentAt: undefined,
};

const listeners = new Set<() => void>();

export const bridgeStore = {
  get(): BridgeState {
    return { ...state };
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  patch(next: Partial<BridgeState>): void {
    Object.assign(state, next);
    for (const listener of listeners) listener();
  },
};
