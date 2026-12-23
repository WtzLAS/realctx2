/**
 * The log of what the aux model decided about memories on its own (§6.7.1): conflicts and flagged
 * memories it settled, and memories re-verification rewrote or retired. `/realctx2 decisions` shows it.
 *
 * Records name memories by ID and never copy their text, so a purge leaves nothing behind here.
 */
import { join } from "node:path";
import type { Layout } from "../core/config.ts";
import { appendJsonl, readJsonl, writeFileAtomic } from "../util/fs.ts";

export type DecisionKind = "keep" | "keep-both" | "retire" | "rewrite" | "merge" | "unclear";

export interface DecisionRecord {
  at: string;
  decision: DecisionKind;
  /** Why it was asked: `conflict`, the flags, or the file that changed. */
  cause: string;
  /** The memories it was about. */
  about: string[];
  /** Of those, the ones that were retired or replaced: what `/realctx2 restore` brings back. */
  gone: string[];
  /** The memory a rewrite or merge wrote. */
  result?: string;
  reason: string;
  /** The question: the memories' texts and flags when it was asked. The same question is not asked twice. */
  key?: string;
}

export class DecisionLog {
  private readonly file: string | null;

  constructor(layout: Layout | null) {
    this.file = layout ? join(layout.home, "decisions.jsonl") : null;
  }

  append(rec: DecisionRecord): void {
    if (this.file) appendJsonl(this.file, rec);
  }

  /** Oldest first, for every project on this machine. */
  list(): DecisionRecord[] {
    return this.file ? readJsonl<DecisionRecord>(this.file).filter((r) => r && Array.isArray(r.about) && Array.isArray(r.gone)) : [];
  }

  keys(): Set<string> {
    return new Set(this.list().flatMap((r) => (r.key ? [r.key] : [])));
  }

  /** Drop every record about a purged memory: a reason may quote it. */
  drop(ids: readonly string[]): void {
    if (!this.file) return;
    const all = this.list();
    const rest = all.filter((r) => !ids.some((id) => r.about.includes(id) || r.result === id));
    if (rest.length !== all.length) writeFileAtomic(this.file, rest.map((r) => JSON.stringify(r)).join("\n") + (rest.length ? "\n" : ""));
  }
}
