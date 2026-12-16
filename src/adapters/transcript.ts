import { closeSync, fstatSync, openSync, readSync, type Stats } from "node:fs";
import type { EntryView } from "../core/types.ts";
import { estimateTokens } from "../util/text.ts";
import type { InjectedMessage } from "./claude-code/state.ts";

export function makeEntry(e: Partial<EntryView> & Pick<EntryView, "id" | "kind" | "role" | "rawText" | "timestamp">): EntryView {
  const tokens = estimateTokens(e.rawText) + (e.toolCalls ? estimateTokens(JSON.stringify(e.toolCalls.map((c) => [c.name, c.args]))) : 0);
  return { text: e.rawText, omitted: false, edited: false, tokens, rawTokens: tokens, rawToolCalls: e.toolCalls, ...e };
}

/** Place hook guidance in log order in one pass, adjusting the summary index.
 * Messages whose anchor disappeared in a rewrite follow the last entry. */
export function mergeInjected(entries: EntryView[], messages: InjectedMessage[], compactedAt = -1) {
  if (!messages.length) return { entries, compactedAt };
  const index = new Map(entries.map((e, i) => [e.id, i]));
  const groups = new Map<number, EntryView[]>();
  for (const m of messages) {
    const at = m.after === "" ? -1 : (index.get(m.after) ?? entries.length);
    // The previous hook may itself be an injected message. Keep the whole
    // chain at its original boundary, even when a summary follows it.
    index.set(m.id, at);
    const group = groups.get(at) ?? [];
    group.push(makeEntry({ id: m.id, kind: "custom_message", role: "user", rawText: m.content, timestamp: m.timestamp, customType: m.customType, details: m.details }));
    groups.set(at, group);
  }
  const out = groups.get(-1) ?? [];
  let summary = -1;
  entries.forEach((e, i) => {
    if (i === compactedAt) summary = out.length;
    out.push(e);
    const group = groups.get(i);
    if (group) for (const message of group) out.push(message);
  });
  for (const message of groups.get(entries.length) ?? []) out.push(message);
  return { entries: out, compactedAt: summary };
}

/** Last occurrence wins, at its new position. A snapshot must not change when
 * the next hook appends records or extends Claude's open assistant message. */
export class TranscriptEntries {
  private readonly byId = new Map<string, EntryView>();
  length = 0; // before deduplication, for synthetic ids

  push(e: EntryView): void {
    this.length++;
    this.byId.delete(e.id);
    this.byId.set(e.id, e);
  }

  snapshot(last?: EntryView): EntryView[] {
    const entries = Array.from(this.byId.values());
    if (last) {
      if (this.byId.has(last.id)) entries.splice(entries.findIndex((e) => e.id === last.id), 1);
      entries.push(last);
    }
    return entries;
  }
}

interface Parser<T> {
  append(text: string): void;
  snapshot(): T;
}

interface Cached<T> {
  stat: Stats;
  parser: Parser<T>;
  parsed: T;
  offset: number;
  unterminated: boolean;
  head: Buffer;
  tail: Buffer;
}

function bytes(fd: number, start: number, size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let n = 0; n < size;) {
    const got = readSync(fd, buf, n, size - n, start + n);
    if (!got) throw new Error("transcript truncated during read");
    n += got;
  }
  return buf;
}

// Files are append-only in normal operation. Check both ends of the previous
// contents too: a truncate + rewrite can grow the file without changing its inode.
function stillPrefix<T>(fd: number, old: Cached<T>): boolean {
  return bytes(fd, 0, old.head.length).equals(old.head)
    && bytes(fd, old.stat.size - old.tail.length, old.tail.length).equals(old.tail);
}

/** Small per-reader LRU. Budget by input bytes, retaining at least the active file. */
export class TranscriptCache<T> {
  private readonly files = new Map<string, Cached<T>>();
  private readonly create: () => Parser<T>;

  constructor(create: () => Parser<T>) {
    this.create = create;
  }

  read(path: string | undefined): T {
    if (!path) return this.create().snapshot();
    const old = this.files.get(path);
    this.files.delete(path);
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const stat = fstatSync(fd);
      const same = old && stat.ino === old.stat.ino && stat.dev === old.stat.dev;
      if (same && stat.size === old.stat.size && stat.mtimeMs === old.stat.mtimeMs && stat.ctimeMs === old.stat.ctimeMs) {
        this.files.set(path, old);
        return old.parsed;
      }

      let reuse = same && stat.size > old.stat.size && stillPrefix(fd, old) ? old : undefined;
      let start = reuse?.offset ?? 0;
      let data = bytes(fd, start, stat.size - start);
      // A complete JSON record is visible even before its newline. If the
      // writer extends that very record instead, its old parse is no longer valid.
      if (reuse?.unterminated && !/^[ \t\r]*\n/.test(data.toString("utf8"))) {
        reuse = undefined;
        start = 0;
        data = bytes(fd, 0, stat.size);
      }
      const parser = reuse?.parser ?? this.create();
      const end = data.lastIndexOf(10) + 1;
      parser.append(data.toString("utf8", 0, end));
      let offset = start + end;
      let unterminated = false;
      if (end < data.length) {
        const last = data.toString("utf8", end);
        try {
          JSON.parse(last);
          unterminated = true;
        } catch {
          // Re-read from the last LF, including any split UTF-8 character.
        }
        if (unterminated) {
          parser.append(last);
          offset = stat.size;
        }
      }
      const parsed = parser.snapshot();
      const head = bytes(fd, 0, Math.min(4096, stat.size));
      const tailSize = Math.min(4096, stat.size - head.length);
      const tail = bytes(fd, stat.size - tailSize, tailSize);
      this.files.set(path, { stat, parser, parsed, offset, unterminated, head, tail });
      let total = 0;
      for (const file of this.files.values()) total += file.stat.size;
      for (const [key, file] of this.files) {
        if (this.files.size === 1 || (this.files.size <= 8 && total <= 64 * 1024 * 1024)) break;
        this.files.delete(key);
        total -= file.stat.size;
      }
      return parsed;
    } catch {
      return this.create().snapshot();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}
