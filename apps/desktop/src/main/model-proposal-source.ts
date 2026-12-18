/**
 * 把 ModelService 适配成 ProposalSource。
 *
 * 只用结构化类型，不 import ModelService 本身：这样单测可以用一个假对象，
 * 也避免把 electron / 凭据存储拖进提案层。
 */

import type { ModelPromptContext } from "@desktop-pet/core";

import type { ModelProposalResult } from "./model-adapter";
import type { ProposalSource } from "./proposal-source";

export interface ModelProposer {
  propose(context: ModelPromptContext, signal?: AbortSignal, isCurrent?: () => boolean): Promise<ModelProposalResult>;
}

export function modelProposalSource(model: ModelProposer): ProposalSource {
  return {
    propose: (context, signal, isCurrent) => model.propose(context, signal, isCurrent),
  };
}
