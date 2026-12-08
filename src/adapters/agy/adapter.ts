/**
 * The Antigravity (`agy`) harness adapter: level L0, memory-only mode.
 *
 * Antigravity manages its own context window; realctx2 provides long-term memory (global,
 * project-personal, project-shared Loro stores), path-anchored rules, pre-edit gates,
 * memory attribution, turn indexing, and memory tools (`search`, `recall`, `inspect`,
 * `remember`, `forget`) over MCP.
 */
import { catalogContextWindow } from "../../core/catalog.ts";
import type { Config } from "../../core/config.ts";
import type { Telemetry } from "../../core/telemetry.ts";
import type { AuxSessionRunner, CommandDef, CommitBatch, EntryView, GuidanceMessage, HarnessAdapter, ModelPricing, SessionRecord, ToolCallView, ToolDef } from "../../core/types.ts";
import { randomId8 } from "../../util/ids.ts";
import { estimateTokens } from "../../util/text.ts";
import type { SessionLog } from "../claude-code/state.ts";
import { agyAssistantId, agyResultId, type AgyTranscriptReader, agyUserId } from "./transcript.ts";

function makeEntry(e: Partial<EntryView> & Pick<EntryView, "id" | "kind" | "role" | "rawText" | "timestamp">): EntryView {
  const tokens = estimateTokens(e.rawText) + (e.toolCalls ? estimateTokens(JSON.stringify(e.toolCalls.map((c) => [c.name, c.args]))) : 0);
  return { text: e.rawText, omitted: false, edited: false, tokens, rawTokens: tokens, rawToolCalls: e.toolCalls, ...e };
}

function stableValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stableValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = stableValue((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const userSig = (text: string) => `user:${text.trim()}`;
const callSig = (name: string, args: Record<string, unknown>) => `call:${name}:${JSON.stringify(stableValue(args))}`;
const resultSig = (name: string) => `res:${name}`;

function transcriptCounts(entries: EntryView[]): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  for (const e of entries) {
    if (e.kind === "user") bump(userSig(e.rawText));
    else if (e.kind === "assistant" && e.toolCalls) {
      for (const c of e.toolCalls) bump(callSig(c.name, c.args));
    } else if (e.kind === "toolResult" && e.toolName) {
      bump(resultSig(e.toolName));
    }
  }
  return counts;
}

interface OverlayItem {
  entry: EntryView;
  matchKey?: string;
  minCount?: number;
  callMarks?: Array<{ id: string; key: string; minCount: number }>;
}

export interface AgyAdapterOptions {
  reader: AgyTranscriptReader;
  aux: (env: { cfg: Config; telemetry: Telemetry }) => AuxSessionRunner;
  now: () => Date;
}

export class AgyAdapter implements HarnessAdapter {
  readonly harness = "agy" as const;
  capabilities = { level: 0 as const };
  transcriptPath: string | undefined;
  model = "auto";
  log: SessionLog;
  /** Memory blocks / guidance waiting for the next `PreInvocation` or `PostInvocation` hook. */
  outbox: string[] = [];
  /** User-facing notices (rendered inline via `metadata.user_markdown`). */
  notices: string[] = [];
  private overlay: OverlayItem[] = [];
  private batch: OverlayItem | null = null;
  private promptSeq = 0;
  private readonly o: AgyAdapterOptions;
  private cfg: Config | null = null;
  private telemetry: Telemetry | undefined;
  private runner: AuxSessionRunner | null = null;

  constructor(log: SessionLog, o: AgyAdapterOptions) {
    this.log = log;
    this.o = o;
  }

  attach(env: { cfg: Config; telemetry: Telemetry }): void {
    this.cfg = env.cfg;
    this.telemetry = env.telemetry;
    this.runner = this.o.aux(env);
  }

  private stamp(): string {
    return this.o.now().toISOString();
  }

  private currentCounts(): Map<string, number> {
    return transcriptCounts(this.o.reader.read(this.transcriptPath).entries);
  }

  private overlayCount(key: string): number {
    let n = 0;
    for (const o of this.overlay) {
      if (o.matchKey === key) n++;
      if (o.callMarks) for (const cm of o.callMarks) if (cm.key === key) n++;
    }
    return n;
  }

  noteUser(text: string): void {
    this.batch = null;
    this.promptSeq++;
    const key = userSig(text);
    const minCount = (this.currentCounts().get(key) ?? 0) + this.overlayCount(key) + 1;
    this.overlay.push({
      entry: makeEntry({ id: agyUserId(`live_${this.promptSeq}_${randomId8()}`), kind: "user", role: "user", rawText: text, timestamp: this.stamp() }),
      matchKey: key,
      minCount,
    });
  }

  noteToolCall(toolCallId: string, name: string, args: Record<string, unknown>): void {
    const id = toolCallId || `call_${randomId8()}`;
    const call: ToolCallView = { id, name, args };
    const key = callSig(name, args);
    const minCount = (this.currentCounts().get(key) ?? 0) + this.overlayCount(key) + 1;
    if (this.batch) {
      if (!this.batch.entry.toolCalls!.some((c) => c.id === id)) {
        const calls = [...this.batch.entry.toolCalls!, call];
        Object.assign(this.batch.entry, makeEntry({ ...this.batch.entry, toolCalls: calls }));
        this.batch.callMarks!.push({ id, key, minCount });
      }
      return;
    }
    this.batch = {
      entry: makeEntry({ id: agyAssistantId(`live_${id}`), kind: "assistant", role: "assistant", rawText: "", timestamp: this.stamp(), toolCalls: [call] }),
      callMarks: [{ id, key, minCount }],
    };
    this.overlay.push(this.batch);
  }

  noteToolResult(toolCallId: string, name: string, text: string, isError: boolean): void {
    const callId = toolCallId || `call_${randomId8()}`;
    const id = agyResultId(callId);
    const fresh = makeEntry({ id, kind: "toolResult", role: "tool", rawText: text, timestamp: this.stamp(), toolCallId: callId, toolName: name, isError });
    const at = this.overlay.findIndex((o) => o.entry.id === id);
    if (at >= 0) {
      this.overlay[at]!.entry = fresh;
      return;
    }
    const key = name ? resultSig(name) : undefined;
    const minCount = key ? (this.currentCounts().get(key) ?? 0) + this.overlayCount(key) + 1 : undefined;
    this.overlay.push({ entry: fresh, matchKey: key, minCount });
  }

  endRound(): void {
    this.batch = null;
  }

  noteStop(): void {
    this.batch = null;
  }

  private merged(): { entries: EntryView[]; requestTokens: number | null } {
    const t = this.o.reader.read(this.transcriptPath);
    if (t.lastModel && this.model === "auto") this.model = t.lastModel;
    const ids = new Set(t.entries.map((e) => e.id));
    const calls = new Set(t.entries.flatMap((e) => (e.toolCalls ?? []).map((c) => c.id)));
    const counts = transcriptCounts(t.entries);
    this.overlay = this.overlay.filter((o) => {
      if (ids.has(o.entry.id)) {
        if (this.batch === o) this.batch = null;
        return false;
      }
      if (o.callMarks) {
        const remaining = o.callMarks.filter((cm) => !calls.has(cm.id) && (counts.get(cm.key) ?? 0) < cm.minCount);
        if (!remaining.length) {
          if (this.batch === o) this.batch = null;
          return false;
        }
        if (remaining.length !== o.callMarks.length) {
          const keepIds = new Set(remaining.map((r) => r.id));
          o.callMarks = remaining;
          Object.assign(o.entry, makeEntry({ ...o.entry, toolCalls: o.entry.toolCalls?.filter((c) => keepIds.has(c.id)) }));
        }
        return true;
      }
      if (o.matchKey && o.minCount !== undefined && (counts.get(o.matchKey) ?? 0) >= o.minCount) return false;
      return true;
    });
    const entries = [...t.entries, ...this.overlay.map((o) => o.entry)];
    const index = new Map(entries.map((e, i) => [e.id, i]));
    const placed: Array<{ at: number; seq: number; e: EntryView }> = [];
    this.log.messages.forEach((m, seq) => {
      const at = m.after === "" ? -1 : (index.get(m.after) ?? entries.length);
      placed.push({ at, seq, e: makeEntry({ id: m.id, kind: "custom_message", role: "user", rawText: m.content, timestamp: m.timestamp, customType: m.customType, details: m.details }) });
    });
    const out: EntryView[] = [];
    const before = placed.filter((p) => p.at === -1).sort((a, b) => a.seq - b.seq);
    for (const p of before) out.push(p.e);
    entries.forEach((e, i) => {
      out.push(e);
      for (const p of placed) if (p.at === i) out.push(p.e);
    });
    for (const p of placed) if (p.at >= entries.length) out.push(p.e);
    return { entries: out, requestTokens: t.lastRequestTokens };
  }

  async listEntries(): Promise<EntryView[]> {
    return this.merged().entries;
  }

  async archiveEntries(): Promise<EntryView[]> {
    return this.merged().entries;
  }

  async listRecords(): Promise<SessionRecord[]> {
    return [...this.log.records];
  }

  async requestTokens(): Promise<number | null> {
    return this.o.reader.read(this.transcriptPath).lastRequestTokens;
  }

  maxContextTokens(): number {
    const fromCatalog = catalogContextWindow(this.model, "google");
    return fromCatalog > 0 ? fromCatalog : 200_000;
  }

  pricing(): ModelPricing | null {
    return null;
  }

  modelName(): string {
    return this.model;
  }

  async commit(batch: CommitBatch): Promise<void> {
    for (const r of batch.records) this.log.append(r);
    for (const m of batch.messages) this.injectMessage(m);
  }

  injectMessage(m: GuidanceMessage): void {
    const last = this.merged().entries.at(-1);
    this.log.inject({ type: "realctx2.message", id: `gd_${randomId8()}`, after: last?.id ?? "", customType: m.customType, content: m.content, details: m.details, timestamp: this.stamp() });
    this.outbox.push(m.content);
  }

  takeOutbox(): string | undefined {
    if (!this.outbox.length) return undefined;
    return this.outbox.splice(0).join("\n\n");
  }

  takeNotices(): string | undefined {
    if (!this.notices.length) return undefined;
    return this.notices.splice(0).join("\n");
  }

  registerTool(_def: ToolDef): void {
    // exposed over MCP
  }

  registerCommand(_def: CommandDef): void {
    // exposed via the realctx2 skill and hook command CLI
  }

  aux(): AuxSessionRunner {
    if (!this.runner) throw new Error("the aux runner is created when the host attaches");
    return this.runner;
  }

  notify(text: string, level: "info" | "warning" | "error" = "info"): void {
    if (level !== "info") this.notices.push(text);
    this.telemetry?.event("agy.notice", { level });
  }

  setStatus(): void {
    // no status line API for Antigravity plugins
  }

  get config(): Config | null {
    return this.cfg;
  }
}
