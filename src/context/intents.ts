import type { Intent, IntentOutcome } from "../core/types.ts";
import type { Similarity } from "../memory/similarity.ts";
import { randomId8 } from "../util/ids.ts";
import { clipWords, sanitize } from "../util/text.ts";
import type { SessionState } from "./state.ts";

export interface IntentSpec {
  label: string;
  reason?: string;
  done: string;
  giveUp?: string;
}

export type IntentActionInput =
  | ({ action: "open" } & IntentSpec)
  | { action: "open"; intents: IntentSpec[] }
  | { action: "close"; outcome?: IntentOutcome; count?: number; all?: boolean }
  | ({ action: "shift"; outcome?: IntentOutcome; count?: number; all?: boolean } & IntentSpec)
  | ({ action: "update" } & Partial<IntentSpec>);

type Transition = { error: string } | { updated: Intent } | { opening: Intent[]; closing: Intent[] };

/** Plan without side effects. The engine checks the branch/version after the last await
 * and publishes the whole transition synchronously before starting retrieval. */
export class IntentManager {
  private readonly sim?: Similarity;

  constructor(sim?: Similarity) {
    this.sim = sim;
  }

  private async findDuplicateOpen(label: string, open: Intent[], signal?: AbortSignal): Promise<Intent | null> {
    const lower = label.toLowerCase();
    for (const i of open) {
      if (signal?.aborted) break;
      if (i.label.toLowerCase() === lower) return i;
      if (this.sim) {
        const pair = await this.sim.textPair(label, i.label, signal);
        if (pair.sim >= this.sim.threshold("intentDuplicate", pair.mode)) return i;
      }
    }
    return null;
  }

  private cleanLabel(raw: string): string {
    return clipWords(sanitize(raw).replace(/\s+/g, " ").trim(), 12).replace(/[."]+$/, "");
  }

  async plan(input: IntentActionInput, state: SessionState, round: number, maxDepth: number, signal?: AbortSignal): Promise<Transition> {
    const err = (error: string) => ({ error });
    if (input.action === "update") {
      const cur = state.innermost();
      if (!cur) return err("There is no open intent to update. Use action \"open\" first.");
      const nextLabel = input.label !== undefined ? this.cleanLabel(input.label) : cur.label;
      const nextReason = input.reason !== undefined ? sanitize(input.reason).trim() : cur.reason;
      const nextDone = input.done !== undefined ? sanitize(input.done).trim() : cur.success;
      const nextGiveUp = input.giveUp !== undefined ? sanitize(input.giveUp).trim() : cur.failure;
      if (input.label === undefined && input.reason === undefined && input.done === undefined && input.giveUp === undefined) {
        return err("update requires at least one of label, reason, done, or give_up.");
      }
      if (!nextLabel) return err("label must be non-empty.");
      if (!nextDone) return err("done must be non-empty.");
      if (nextLabel.toLowerCase() !== cur.label.toLowerCase()) {
        const dup = await this.findDuplicateOpen(nextLabel, state.stack.slice(0, -1), signal);
        if (dup) return err(`"${nextLabel}" duplicates the open intent "${dup.label}".`);
      }
      const updated: Intent = { ...cur, label: nextLabel, reason: nextReason, success: nextDone, failure: nextGiveUp };
      return { updated };
    }

    if (input.action === "close" && !state.stack.length) {
      return err("There is no open intent to close.");
    }

    // Pre-validate open / shift fields before mutating the stack so failures are atomic.
    let popCount = 0;
    if (input.action === "close" || input.action === "shift") {
      if (state.stack.length) {
        popCount = input.all ? state.stack.length : Math.min(state.stack.length, Math.max(1, Math.floor(input.count ?? 1)));
      }
    }
    const remainingAfterPop = state.stack.slice(0, state.stack.length - popCount);

    const next = remainingAfterPop.at(-1);
    const opening: Intent[] = [];
    if (input.action === "open" || input.action === "shift") {
      const items = "intents" in input ? input.intents : [input];
      if (!items.length) return err("open requires at least one intent.");
      if (remainingAfterPop.length + items.length > maxDepth) {
        const free = Math.max(0, maxDepth - remainingAfterPop.length);
        return err(`Opening ${items.length} intent(s) would exceed maxDepth (${maxDepth}). Available slots: ${free}.`);
      }
      // A shift replaces the current item, not its waiting siblings.
      const parentId = next?.queued ? next.parentId : next?.id ?? null;
      for (const item of items) {
        if (signal?.aborted) return err("Intent action cancelled.");
        const label = this.cleanLabel(item.label ?? "");
        const success = sanitize(item.done ?? "").trim();
        const where = "intents" in input ? `intents[${opening.length}]` : input.action;
        if (!label) return err(`${where} requires a non-empty label (≤12 words).`);
        if (!success) return err(`${where} requires a non-empty done condition.`);
        const dup = await this.findDuplicateOpen(label, [...remainingAfterPop, ...opening], signal);
        if (dup) {
          const earlier = opening.indexOf(dup);
          if (earlier >= 0) return err(`${where} ("${label}") duplicates intents[${earlier}] ("${dup.label}").`);
          return err(`"${label}" duplicates the open intent "${dup.label}".`);
        }
        opening.push({
          id: randomId8(), parentId, label, success,
          reason: sanitize(item.reason ?? "").trim(),
          failure: sanitize(item.giveUp ?? "").trim(),
          guidanceEntryId: "", openedRound: round, status: "open",
          ...(opening.length ? { queued: true } : {}),
        });
      }
    } else if (next?.queued) {
      // Closing a to-do activates its successor at this round, not at the original batch.
      const advancing = { ...next, openedRound: round };
      delete advancing.queued;
      opening.push(advancing);
    }

    return { opening, closing: state.stack.slice(state.stack.length - popCount).reverse() };
  }
}
