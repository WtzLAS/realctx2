/**
 * Settling conflicts and flagged memories (§6.7.1): the aux model decides and the decision is applied
 * at once, during idle maintenance. Nobody confirms it, so every change can be undone: retired
 * memories are archived, and rewrites and merges are new memories that supersede the old ones, which
 * stay as they were. `/realctx2 restore` brings them back.
 */
import { budgetReached } from "../core/telemetry.ts";
import { COUNTER_NAMES, type MemoryNode, type PathAnchor, type ScopedNode, type ScopeName, URGENCY_ORDER, type UseCounters, zeroCounters } from "../core/types.ts";
import { anchorKey, evidenceKey } from "../storage/schema.ts";
import { errMsg } from "../util/errors.ts";
import { tryLock } from "../util/fs.ts";
import { globCompiles } from "../util/glob.ts";
import { scanSecrets } from "../util/secrets.ts";
import { contentHash, extractSignature, makeTitle, sanitize } from "../util/text.ts";
import { day, mid } from "./cards.ts";
import type { DecisionKind, DecisionLog, DecisionRecord } from "./decisions.ts";
import { scopeLabel } from "./graph.ts";
import type { Lifecycle } from "./lifecycle.ts";
import { isGlob } from "./paths.ts";
import type { MemoryServices } from "./services.ts";
import { memoryWorth, sinceReview, strengthAt } from "./strength.ts";
import { capUrgency, hasTrigger, violationCounter } from "./urgency.ts";

/** "current" is the memory listed first (the learned or newer one), "other" the one it conflicts with. */
export const CONFLICT_DECISIONS = ["remove-current", "remove-other", "rewrite-current", "rewrite-other", "merge", "keep-both", "unclear"] as const;
export type ConflictDecision = (typeof CONFLICT_DECISIONS)[number];

export const FLAGGED_DECISIONS = ["keep", "retire", "rewrite", "unclear"] as const;
export type FlaggedDecision = (typeof FLAGGED_DECISIONS)[number];

export type PendingItem =
  | { kind: "conflict"; key: string; current: ScopedNode; other: ScopedNode }
  | { kind: "flagged"; key: string; ref: ScopedNode; flags: string[] };

interface Answer {
  decision: string;
  reason?: string;
  text?: string;
  paths?: unknown;
}

/** What a decision did, before it is logged. */
type Settled = Pick<DecisionRecord, "decision" | "gone" | "result">;

/** Weakest first. */
const SEVERITY_RANK = ["info", "may", "should", "must"] as const;

const CONFLICT_HELP: Record<ConflictDecision, string> = {
  "remove-current": "CURRENT is wrong, obsolete or redundant: retire it and keep OTHER as it is.",
  "remove-other": "OTHER is wrong, obsolete or redundant: retire it and keep CURRENT as it is.",
  "rewrite-current": "Both hold some truth: rewrite CURRENT so it no longer contradicts OTHER (correct the wrong part, or narrow it to where it applies); OTHER stays as it is.",
  "rewrite-other": "Both hold some truth: rewrite OTHER so it no longer contradicts CURRENT (correct the wrong part, or narrow it to where it applies); CURRENT stays as it is.",
  merge: "They are about the same thing: combine them into ONE consistent memory that replaces both and applies wherever either did (keep what is still true in either, settle the contradiction, drop what is wrong).",
  "keep-both": "They do not really contradict each other (for example, they apply to different places or cases): both stay as they are.",
  unclear: "The evidence does not show which one holds: nothing changes, and they stay marked as conflicting.",
};

const FLAGGED_HELP: Record<FlaggedDecision, string> = {
  keep: "It is correct and worth keeping as it is: its flags are cleared and it counts as verified.",
  retire: "It is wrong, obsolete, harmful or not worth keeping: it is retired.",
  rewrite: "What it says is worth keeping, but its wording or where it applies is the problem: it gets new text, new paths, or both.",
  unclear: "The evidence is not enough to decide: nothing changes.",
};

/** The flags the model settles, and what each means for the decision. `escalated` is not one: raising the urgency was the response. */
const FLAG_HELP: Record<string, string> = {
  "low-value": "Agents got it often but it rarely helped. Retire it if it adds nothing an agent would not know or find at once; rewrite it if the useful part is vague or buried; keep it if it is rarely needed but matters when it is.",
  "rewrite-candidate": "Agents got it where it was relevant but ignored it, or broke it even at the highest urgency. Usually the wording is the problem: rewrite it as a short, direct statement of what to do (and where). Retire it if it no longer holds.",
  harm: "Agents who acted on it ended up worse off. Check whether it is wrong or out of date: correct it with a rewrite, or retire it. Keep it only if the evidence shows it holds and the harm came from elsewhere.",
  violated: "Agents keep breaking it although the user set its urgency. Check that it still holds: if it does, rewrite it to be clearer and more actionable, or keep it; if it does not, retire it.",
  "stale-rule": "The paths it applied to were deleted or moved (its stale paths are listed). Look for where that code is now: if it moved, rewrite with `paths` set to the new locations (the text may stay as it is); if the code is gone, retire it.",
  "conflicts-instruction": "It contradicts an instruction the user wrote, and the instruction wins until this is settled. Retire it, or rewrite it so it agrees with the instruction; keep it only if the evidence shows the instruction is out of date (say so in the reason).",
  review: "Re-verification against the code flagged it. Check it against the repository: keep, correct or retire it.",
};

const GROUNDS = [
  "Your decision is applied at once; no person checks it first. Judge by the evidence, and choose unclear rather than guess.",
  "Origin `instructions` means it was ingested from an instruction file the user wrote (AGENTS.md, CLAUDE.md, rule files); origin `explicit` means the user stated it; other origins were inferred by the agent. A rule the user wrote says what they want: code that breaks it does not make it wrong. It is out of date when what it governs is gone, or when the user has since said otherwise. A newer memory may record a change that made an older one obsolete.",
];
const IN_REPO = "When a memory is about this repository's code, configuration or tooling, check the repository with your tools to see what holds now.";
const NO_REPO = "These memories apply across all of the user's projects. You have no repository to look at, and what one project does is no evidence against them: decide from their contents and signals.";
const NEW_TEXT = "put the complete new text in `text`: self-contained, in the style and about the length of the original, stating the facts and rules directly. Do not mention this decision, other memories or memory ids.";

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const isCurrent = (n: MemoryNode) => n.status === "active" && !n.validTo;

/** The learned memory first, then the newer: the instruction or the older memory is what it conflicts with. */
function currentFirst(x: ScopedNode, y: ScopedNode): [ScopedNode, ScopedNode] {
  const learned = (r: ScopedNode) => (r.node.flags?.includes("conflicts-instruction") ? 2 : 0) + (r.node.origin !== "instructions" ? 1 : 0);
  if (learned(x) !== learned(y)) return learned(x) > learned(y) ? [x, y] : [y, x];
  return x.node.createdAt >= y.node.createdAt ? [x, y] : [y, x];
}

export class Resolver {
  private readonly s: MemoryServices;
  private readonly lifecycle: Lifecycle;
  private readonly log: DecisionLog;
  /** Questions that got no usable answer: left for the next session instead of asked at every idle period. */
  private readonly failed = new Set<string>();

  constructor(s: MemoryServices, deps: { lifecycle: Lifecycle; log: DecisionLog }) {
    this.s = s;
    this.lifecycle = deps.lifecycle;
    this.log = deps.log;
  }

  // ───────────── what waits for a decision
  /** Conflicts between current memories, then flagged ones; without the questions already answered. */
  pending(scopes?: readonly ScopeName[]): PendingItem[] {
    const g = this.s.graph;
    const asked = this.log.keys();
    const inScope = (r: ScopedNode) => !scopes || scopes.includes(r.scope);
    const all = g.active();
    const out: PendingItem[] = [];
    const seen = new Set<string>();
    const paired = new Set<string>();
    for (const r of all) {
      for (const peer of g.contradictions(r)) {
        const pair = [r.node.id, peer.node.id].sort().join("|");
        if (seen.has(pair)) continue;
        seen.add(pair);
        paired.add(r.node.id).add(peer.node.id);
        const [current, other] = currentFirst(r, peer);
        if ((!inScope(current) && !inScope(other)) || this.conflictChoices(current, other).length < 2) continue;
        out.push({ kind: "conflict", key: contentHash(["conflict", pair, ...[r, peer].map((x) => `${x.node.id} ${x.node.text}`).sort()].join("\n")), current, other });
      }
    }
    for (const r of all) {
      if (!inScope(r) || !g.writable(r.scope)) continue;
      // a conflict with an instruction is settled as the pair it is
      const flags = (r.node.flags ?? []).filter((f) => FLAG_HELP[f] && !(f === "conflicts-instruction" && paired.has(r.node.id))).sort();
      if (flags.length) out.push({ kind: "flagged", key: contentHash(["flagged", r.node.id, flags.join(","), r.node.reviewBaseline?.at ?? "", r.node.text].join("\n")), ref: r, flags });
    }
    return out.filter((p) => !asked.has(p.key));
  }

  /** Decide what is pending, at most `max` questions. One process at a time; the rest waits for the next idle period. */
  async run(opts: { signal?: AbortSignal; max?: number; scopes?: readonly ScopeName[] } = {}): Promise<DecisionRecord[]> {
    const done: DecisionRecord[] = [];
    if (!this.s.aux?.available() || !this.pending(opts.scopes).length) return done;
    const lock = this.s.layout ? tryLock(this.s.layout.lockFile("resolve"), 30 * 60_000) : null;
    if (this.s.layout && !lock) return done;
    try {
      this.s.graph.refresh(); // another process may have settled some of it
      const asked = new Set<string>();
      while (asked.size < (opts.max ?? 5) && !opts.signal?.aborted && this.s.aux?.available() && !this.overBudget()) {
        // collected anew each time: one decision can settle or change the next item
        const item = this.pending(opts.scopes).find((p) => !asked.has(p.key) && !this.failed.has(p.key));
        if (!item) break;
        asked.add(item.key);
        const rec = item.kind === "conflict" ? await this.settleConflict(item, opts.signal) : await this.settleFlagged(item, opts.signal);
        if (rec) done.push(rec);
      }
    } finally {
      if (done.length) this.finish(done);
      lock?.release();
    }
    return done;
  }

  private finish(done: readonly DecisionRecord[]): void {
    this.s.paths.invalidate();
    try {
      this.s.graph.flush({ wait: false, keepPurges: true });
    } catch (e) {
      this.s.telemetry?.event("flush.failed", { error: errMsg(e) }); // the changes stay pending and are written at the next flush
    }
    // logged last: after a crash before this point, the questions are asked again
    for (const rec of done) {
      this.log.append(rec);
      this.s.telemetry?.event("resolve.decided", { decision: rec.decision, cause: rec.cause });
    }
  }

  private overBudget(): boolean {
    const spent = this.s.telemetry?.spentToday();
    return !!spent && budgetReached(spent.aux, this.s.cfg.budgets.dailyAuxTokens);
  }

  // ───────────── asking
  /** One `review.resolve` call. Null: no usable answer, and nothing changes. */
  private async ask(item: PendingItem, task: { instructions: string[]; data: Array<{ label: string; text: string }>; choices: readonly string[]; paths?: boolean; repo: boolean }, signal?: AbortSignal): Promise<Answer | null> {
    const fail = (error: string) => {
      this.failed.add(item.key);
      this.s.telemetry?.event("resolve.no_answer", { kind: item.kind, error: oneLine(error, 200) });
      return null;
    };
    try {
      const res = await this.s.aux!.run<Answer>({
        role: "review.resolve",
        instructions: task.instructions.join("\n"),
        data: task.data,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["decision", "reason"],
          properties: { decision: { type: "string", enum: [...task.choices] }, reason: { type: "string" }, text: { type: "string" }, ...(task.paths ? { paths: { type: "array", items: { type: "string" } } } : {}) },
        },
        ...(task.repo ? {} : { tools: "none" as const }),
        signal,
      });
      if (signal?.aborted) return null;
      if (!res.output) return fail(res.error ?? "no answer");
      if (!task.choices.includes(res.output.decision)) return fail(`not a choice: ${String(res.output.decision)}`);
      return res.output;
    } catch (e) {
      return signal?.aborted ? null : fail(errMsg(e));
    }
  }

  private record(item: PendingItem, cause: string, about: ScopedNode[], reason: string, settled: Settled): DecisionRecord {
    return { at: this.s.clock().toISOString(), cause, about: about.map((r) => r.node.id), reason, key: item.key, ...settled };
  }

  /** The memory as it is now, if it still reads as it did when the model was asked. */
  private unchanged(r: ScopedNode): ScopedNode | null {
    const node = this.s.graph.getIn(r.scope, r.node.id);
    return node && isCurrent(node) && node.text === r.node.text ? { scope: r.scope, node } : null;
  }

  private newText(answer: Answer): string {
    return scanSecrets(sanitize(answer.text ?? "").trim()).redacted;
  }

  // ───────────── conflicts
  /**
   * What may change: a memory in a writable store, and never a global one because of a project's
   * (automatic changes do not cross scopes, §6.3.2 step 9).
   */
  private conflictChoices(a: ScopedNode, b: ScopedNode): ConflictDecision[] {
    const g = this.s.graph;
    const same = a.scope === b.scope;
    const can = (r: ScopedNode) => g.writable(r.scope) && (same || r.scope === "project");
    return CONFLICT_DECISIONS.filter((d) => {
      if (d === "unclear") return true;
      if (d === "merge") return same && can(a);
      if (d === "keep-both") return can(a) || can(b);
      return can(d.endsWith("current") ? a : b);
    });
  }

  private async settleConflict(item: Extract<PendingItem, { kind: "conflict" }>, signal?: AbortSignal): Promise<DecisionRecord | null> {
    const choices = this.conflictChoices(item.current, item.other);
    const repo = item.current.scope === "project" || item.other.scope === "project";
    const answer = await this.ask(
      item,
      {
        instructions: [
          "Two memories in a coding agent's long-term memory contradict each other: CURRENT and OTHER. Decide how to settle the conflict. Choose exactly one decision:",
          ...choices.map((d) => `- ${d}: ${CONFLICT_HELP[d]}`),
          ...GROUNDS,
          repo ? IN_REPO : NO_REPO,
          `For rewrite-current, rewrite-other and merge, ${NEW_TEXT} For the other decisions, leave \`text\` out.`,
          "`reason`: one or two sentences for the user on why this settles the conflict.",
        ],
        data: [
          { label: "CURRENT", text: this.card(item.current) },
          { label: "OTHER", text: this.card(item.other) },
        ],
        choices,
        repo,
      },
      signal,
    );
    const a = this.unchanged(item.current);
    const b = this.unchanged(item.other);
    if (!answer || !a || !b) return null; // no answer, or it is about texts that changed meanwhile: those are a new question
    const reason = this.reason(answer);
    const settled = this.applyConflict(a, b, answer, reason);
    if (!settled) {
      this.failed.add(item.key);
      return null;
    }
    return this.record(item, "conflict", [a, b], reason, settled);
  }

  private applyConflict(a: ScopedNode, b: ScopedNode, answer: Answer, reason: string): Settled | null {
    const decision = answer.decision as ConflictDecision;
    switch (decision) {
      case "unclear":
        return { decision: "unclear", gone: [] };
      case "keep-both":
        this.unlink(a, b);
        return { decision: "keep-both", gone: [] };
      case "remove-current":
      case "remove-other": {
        const [drop, keep] = decision === "remove-current" ? [a, b] : [b, a];
        if (!this.retire(drop, `conflicts with m:${keep.node.id}: ${reason}`)) return null;
        this.release(keep);
        return { decision: "retire", gone: [drop.node.id] };
      }
      case "rewrite-current":
      case "rewrite-other": {
        const [target, peer] = decision === "rewrite-current" ? [a, b] : [b, a];
        const text = this.newText(answer);
        if (!text || contentHash(text) === contentHash(target.node.text)) return null;
        const next = this.replace([target], text, { settledWith: peer });
        this.release(peer);
        return { decision: "rewrite", gone: [target.node.id], result: next.node.id };
      }
      case "merge": {
        const text = this.newText(answer);
        if (!text) return null;
        const next = this.replace([a, b], text);
        return { decision: "merge", gone: [a.node.id, b.node.id], result: next.node.id };
      }
    }
  }

  // ───────────── flagged memories
  private async settleFlagged(item: Extract<PendingItem, { kind: "flagged" }>, signal?: AbortSignal): Promise<DecisionRecord | null> {
    const repo = item.ref.scope === "project";
    const answer = await this.ask(
      item,
      {
        instructions: [
          "A memory in a coding agent's long-term memory was flagged: MEMORY is the memory, WHY FLAGGED the signals behind its flags. Decide what to do with it. Choose exactly one decision:",
          ...FLAGGED_DECISIONS.map((d) => `- ${d}: ${FLAGGED_HELP[d]}`),
          "What its flags mean:",
          ...item.flags.map((f) => `- ${f}: ${FLAG_HELP[f]}`),
          ...GROUNDS,
          repo ? IN_REPO : NO_REPO,
          `For rewrite, ${NEW_TEXT} Leave \`text\` out to keep the text as it is (when only its paths change).`,
          "`paths`, for rewrite only, and only to change where the memory applies: the complete list of repository paths or globs, relative to the repository root (a trailing / covers a directory). It replaces the current paths; every plain path must exist. Leave it out to keep the paths as they are.",
          "For the other decisions, leave `text` and `paths` out. `reason`: one or two sentences for the user on why.",
        ],
        data: [
          { label: "MEMORY", text: this.card(item.ref) },
          { label: "WHY FLAGGED", text: this.flagCard(item.ref, item.flags) },
        ],
        choices: FLAGGED_DECISIONS,
        paths: true,
        repo,
      },
      signal,
    );
    const r = this.unchanged(item.ref);
    if (!answer || !r) return null;
    const reason = this.reason(answer);
    const settled = this.applyFlagged(r, answer, reason);
    if (!settled) {
      this.failed.add(item.key);
      return null;
    }
    return this.record(item, item.flags.join(", "), [r], reason, settled);
  }

  private applyFlagged(r: ScopedNode, answer: Answer, reason: string): Settled | null {
    switch (answer.decision as FlaggedDecision) {
      case "unclear":
        return { decision: "unclear", gone: [] };
      case "keep":
        this.accept(r);
        return { decision: "keep", gone: [] };
      case "retire":
        return this.retire(r, reason) ? { decision: "retire", gone: [r.node.id] } : null;
      case "rewrite": {
        const text = this.newText(answer) || r.node.text;
        const specs = Array.isArray(answer.paths) ? [...new Set(answer.paths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean))] : [];
        const now = this.s.paths.liveSpecs(r).map((x) => x.spec);
        // an empty list means "the paths stay"; it does not strip them all
        const moved = specs.length > 0 && (specs.length !== now.length || specs.some((p) => !now.includes(p)));
        if (moved && specs.some((p) => !now.includes(p) && !this.resolves(r, p))) return null;
        if (!moved && contentHash(text) === contentHash(r.node.text)) return null;
        const next = this.replace([r], text, { paths: moved ? specs : undefined });
        return { decision: "rewrite", gone: [r.node.id], result: next.node.id };
      }
    }
  }

  /** Whether a path the model gave would anchor here; checked without writing anything. */
  private resolves(r: ScopedNode, spec: string): boolean {
    if (isGlob(spec)) return globCompiles(spec.replace(/^\.\//, ""));
    if (r.scope === "global") return true; // kept as a suffix pattern
    const hash = spec.indexOf("#");
    const rel = this.s.paths.rel(hash > 0 ? spec.slice(0, hash) : spec);
    return rel !== null && (rel === "" || this.s.paths.exists(rel));
  }

  // ───────────── applying
  private commit(scope: ScopeName): void {
    this.s.graph.commit(scope, "resolve");
    this.s.graph.syncIndex(scope);
  }

  private retire(r: ScopedNode, reason: string): boolean {
    return this.lifecycle.forget(r, reason, { byAgent: true }).status === "retired";
  }

  /**
   * The memory stays as it is: its flags go, and its signals and violations count from now, so it is
   * flagged again only on new evidence. Also what `/realctx2 restore` does to what it brings back.
   */
  accept(r: ScopedNode): void {
    const g = this.s.graph;
    const n = g.getIn(r.scope, r.node.id);
    if (!n || !g.writable(r.scope)) return;
    const at = this.s.clock().toISOString();
    const counters: Partial<UseCounters> = {};
    for (const k of COUNTER_NAMES) counters[k] = n.counters[k] + this.s.accounting.pendingOf(r.scope, n.id, k);
    g.sd(r.scope).patchNode(n.id, {
      flags: (n.flags ?? []).filter((f) => !FLAG_HELP[f]),
      reviewBaseline: { at, counters },
      violationsBaseline: { ...(n.violationsBaseline ?? {}), [n.urgency]: counters[violationCounter(n.urgency)] },
      verifiedAt: at,
    });
    this.commit(r.scope);
  }

  /** The instruction no longer wins over this memory once nothing it contradicts is left. */
  private release(r: ScopedNode): void {
    const g = this.s.graph;
    const n = g.getIn(r.scope, r.node.id);
    if (!n?.flags?.includes("conflicts-instruction") || !g.writable(r.scope) || g.contradictions({ scope: r.scope, node: n }).length) return;
    g.sd(r.scope).patchNode(n.id, { flags: n.flags.filter((f) => f !== "conflicts-instruction") });
    this.commit(r.scope);
  }

  /** Not a conflict after all: the contradiction between the two goes. */
  private unlink(a: ScopedNode, b: ScopedNode): void {
    const g = this.s.graph;
    const scopes = new Set<ScopeName>();
    for (const nb of g.neighbors(a, { rels: ["contradicts"] })) {
      if (nb.other.scope !== b.scope || nb.other.node.id !== b.node.id || !g.writable(nb.edgeScope)) continue;
      if (g.sd(nb.edgeScope).deleteEdge(nb.edge.id)) scopes.add(nb.edgeScope);
    }
    for (const s of scopes) this.commit(s);
    this.release(a);
    this.release(b);
  }

  /**
   * Write the new version of one memory, or of several merged ones (all in one scope), as a memory
   * that supersedes them. The old ones only get `validTo`, so restoring them loses nothing.
   */
  private replace(old: ScopedNode[], text: string, opts: { paths?: string[]; settledWith?: ScopedNode } = {}): ScopedNode {
    const g = this.s.graph;
    const now = this.s.clock();
    const nowIso = now.toISOString();
    const authority = (n: MemoryNode) => (n.origin === "instructions" ? 2 : n.origin === "explicit" ? 1 : 0);
    // what the user wrote keeps its standing when something learned is merged into it
    const nodes = old.map((r) => r.node).sort((x, y) => authority(y) - authority(x));
    const base = nodes[0]!;
    const scope = old[0]!.scope;
    const sd = g.sd(scope);

    // a merged memory applies wherever either did; an instruction that applies everywhere stays that way
    const everywhere = base.origin === "instructions" && base.kind === "rule" && !base.anchors.length;
    const anchors = new Map<string, PathAnchor>();
    if (opts.paths) {
      const shown = new Map(this.s.paths.liveSpecs({ scope, node: base }).map((x) => [x.spec, x.anchor]));
      for (const spec of opts.paths) {
        const a = shown.get(spec) ?? this.s.paths.makeAnchor(scope, spec, base.anchors[0]?.role ?? (base.kind === "rule" || base.kind === "procedure" || base.kind === "preference" ? "applies" : "about"));
        if (a) anchors.set(anchorKey(a), a);
      }
    } else if (!everywhere) for (const n of nodes) for (const a of n.anchors) if (!anchors.has(anchorKey(a))) anchors.set(anchorKey(a), a);
    const evidence = [...new Map(nodes.flatMap((n) => n.evidence).map((e) => [evidenceKey(e), e])).values()].slice(0, 12);
    const on = [...new Set(nodes.flatMap((n) => n.triggers?.on ?? []))];
    const commands = [...new Set(nodes.flatMap((n) => n.triggers?.commands ?? []))];
    const urgent = nodes.reduce((x, y) => (URGENCY_ORDER.indexOf(y.urgency) > URGENCY_ORDER.indexOf(x.urgency) ? y : x));
    const severity = nodes.map((n) => n.severity).reduce((x, y) => (SEVERITY_RANK.indexOf(y ?? "info") > SEVERITY_RANK.indexOf(x ?? "info") ? y : (x ?? y)));
    // it inherits the use the old ones had earned; the signals that flag a memory start over
    const counters = zeroCounters();
    for (const k of ["used", "usedSuccess", "usedFailure", "useSessions"] as const) counters[k] = nodes.reduce((sum, n) => sum + n.counters[k], 0);

    const node: MemoryNode = {
      ...structuredClone(base),
      id: g.newId(),
      kind: nodes.some((n) => n.kind === "rule") ? "rule" : base.kind,
      layer: nodes.some((n) => n.layer === "long") ? "long" : base.layer,
      pinned: nodes.some((n) => n.pinned),
      sensitivity: nodes.some((n) => n.sensitivity === "personal") ? "personal" : base.sensitivity,
      severity,
      anchors: [...anchors.values()],
      triggers: on.length || commands.length ? { ...(on.length ? { on } : {}), ...(commands.length ? { commands } : {}) } : undefined,
      title: makeTitle(text),
      text,
      contentHash: contentHash(text),
      signature: extractSignature([text, ...evidence.map((e) => e.quote)].join("\n")),
      evidence,
      // a pending re-verification still applies to the new text
      flags: nodes.some((n) => n.flags?.includes("reverify")) ? ["reverify"] : undefined,
      counters,
      reviewBaseline: { at: nowIso, counters },
      violationsBaseline: undefined,
      strength: { base: { v: Math.max(...nodes.map((n) => strengthAt(n, now))), t: nowIso }, events: [] },
      createdAt: nowIso,
      createdTurn: sd.turns(),
      validFrom: nowIso,
      verifiedAt: nowIso,
      validTo: undefined,
      statusReason: undefined,
      statusAt: undefined,
      aliasOf: undefined,
      provenance: { actor: this.s.actorId, sessionId: this.s.sessionId },
    };
    node.urgency = capUrgency(urgent.urgency, hasTrigger(node));
    node.urgencyBy = urgent.urgencyBy;
    sd.insertNode(node);
    const next: ScopedNode = { scope, node: sd.getNode(node.id)! };

    const replaced = new Set(old.map((r) => r.node.id));
    for (const r of old) {
      // its relations carry over, except the contradiction this decision settled
      for (const nb of g.neighbors(r)) {
        const id = nb.other.node.id;
        if (nb.edge.rel === "supersedes" || replaced.has(id) || (nb.edge.rel === "contradicts" && id === opts.settledWith?.node.id)) continue;
        const edge = { w: nb.edge.w, evidenceAt: nb.edge.evidenceAt };
        if (nb.direction === "out") g.link(next, nb.edge.rel, nb.other, edge);
        else g.link(nb.other, nb.edge.rel, next, edge);
      }
      g.link(next, "supersedes", r, { w: 0.9 });
      sd.patchNode(r.node.id, { validTo: nowIso });
    }
    this.commit(scope);
    this.s.paths.invalidate();
    return next;
  }

  // ───────────── what the model reads
  private reason(answer: Answer): string {
    return oneLine(scanSecrets(sanitize(answer.reason ?? "")).redacted, 500) || "(no reason given)";
  }

  /** One memory with its provenance, use and paths, which help the model judge whether it holds. */
  private card(r: ScopedNode): string {
    const n = r.node;
    const { mw, evidence } = memoryWorth(sinceReview(n));
    const paths = this.s.paths.liveSpecs(r).map((x) => x.spec);
    const stale = this.s.paths.displayAnchors(r).flatMap((x) => (x.anchor.status !== "live" && x.at ? [x.at] : []));
    return [
      `id: m:${n.id}`,
      `scope: ${scopeLabel(r.scope)}${r.scope === "global" ? " (every project of the user)" : ""}`,
      `kind: ${n.kind}${n.severity ? ` (${n.severity.toUpperCase()})` : ""}; urgency ${n.urgency}${n.pinned ? "; pinned" : ""}`,
      `origin: ${n.origin}; written by ${n.provenance.actor}`,
      `created ${day(n.createdAt)}${n.verifiedAt ? `; last verified ${day(n.verifiedAt)}` : ""}; Memory Worth ${mw.toFixed(2)} on ${evidence.toFixed(1)} outcomes`,
      ...(paths.length ? [`paths: ${paths.join(", ")}`] : []),
      ...(stale.length ? [`stale paths (deleted or moved): ${stale.join(", ")}`] : []),
      ...(n.source ? [`source: ${n.source.file}${n.source.section ? ` § ${n.source.section}` : ""}, lines ${n.source.lines.join("-")}`] : []),
      ...n.evidence.slice(0, 3).map((ev) => `evidence${ev.verified ? " (verified)" : ""}: "${oneLine(ev.quote, 240)}"`),
      `title: ${n.title}`,
      "text:",
      n.text,
    ].join("\n");
  }

  /** Why a memory is flagged, with the signals since the last decision about it. */
  private flagCard(r: ScopedNode, flags: readonly string[]): string {
    const n = r.node;
    const c = sinceReview(n);
    const f = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
    return [
      `flags: ${flags.join(", ")}`,
      `signals since ${n.reviewBaseline ? `the last decision on ${day(n.reviewBaseline.at)}` : "it was written"}: delivered ${f(c.delivered)}, used ${f(c.used)} (succeeded ${f(c.usedSuccess)}, failed ${f(c.usedFailure)}), ignored while relevant ${f(c.ignoredRelevant)}, contradicted ${f(c.contradicted)}, harm ${f(c.harm)}, complied ${f(c.complied)}, violated ${f(c.violated)}`,
    ].join("\n");
  }
}

/** How a decision reads in one line: `merged [m:a] and [m:b] into [m:c]`. */
export function describeDecision(rec: DecisionRecord): string {
  const ids = (list: readonly string[]) => list.map((id) => mid({ id } as MemoryNode)).join(" and ");
  const rest = rec.about.filter((id) => !rec.gone.includes(id));
  const what: Record<DecisionKind, string> = {
    keep: `kept ${ids(rec.about)}`,
    "keep-both": `kept both ${ids(rec.about)}: not a conflict`,
    retire: `retired ${ids(rec.gone)}${rest.length ? `, kept ${ids(rest)}` : ""}`,
    rewrite: `rewrote ${ids(rec.gone)} as ${ids(rec.result ? [rec.result] : [])}${rest.length ? `, kept ${ids(rest)}` : ""}`,
    merge: `merged ${ids(rec.gone)} into ${ids(rec.result ? [rec.result] : [])}`,
    unclear: `left ${ids(rec.about)} as ${rec.about.length > 1 ? "they are" : "it is"}: the evidence was unclear`,
  };
  return what[rec.decision];
}
