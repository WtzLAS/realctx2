import { appendFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AgyTranscriptReader, parseAgyTranscript } from "../src/adapters/agy/transcript.ts";
import { parseTranscript, TranscriptReader } from "../src/adapters/claude-code/transcript.ts";
import { mergeInjected } from "../src/adapters/transcript.ts";
import { cleanupTmp, tmp } from "./helpers/fixtures.ts";

afterAll(cleanupTmp);

describe("incremental transcript snapshots", () => {
  it("places hook messages in log order and keeps the summary boundary after insertions", () => {
    const { entries } = parseTranscript([
      { type: "user", promptId: "p", message: { content: "hi" } },
      { type: "user", isCompactSummary: true, uuid: "s", message: { content: "summary" } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const message = (id: string, after: string) => ({ type: "realctx2.message" as const, id, after, content: id, timestamp: "", customType: "test" });
    const result = mergeInjected(entries, [message("a", "up_p"), message("gone", "missing"), message("b", "up_p"), message("first", ""), message("last", "cs_s")], 1);
    expect(result.entries.map((e) => e.id)).toEqual(["first", "up_p", "a", "b", "cs_s", "last", "gone"]);
    expect(result.compactedAt).toBe(4);
    expect(entries).toHaveLength(2);
  });

  it("extends Claude assistant groups across hooks without mutating earlier snapshots", () => {
    const path = join(tmp(), "claude.jsonl");
    const reader = new TranscriptReader();
    const add = (row: object) => {
      appendFileSync(path, JSON.stringify(row) + "\n");
      const result = reader.read(path);
      expect(result).toEqual(parseTranscript(readFileSync(path, "utf8")));
      return result;
    };
    const assistant = (block: object) => add({ type: "assistant", message: { id: "m", content: [block], usage: { input_tokens: 123 } } });
    add({ type: "user", promptId: "p", sessionId: "s", message: { content: "hello" } });
    const preview = assistant({ type: "text", text: "first" });
    const tool = assistant({ type: "tool_use", id: "a", name: "read" });
    assistant({ type: "tool_use", id: "b", name: "list" });
    assistant({ type: "text", text: "last" });
    const results = add({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] } });
    expect(results.entries[1]).toMatchObject({ id: "as_a", rawText: "first\nlast" });
    expect(results.entries[2].toolName).toBe("read");
    add({ type: "user", sessionId: "fork", isCompactSummary: true, message: { content: "summary" } });
    const final = add({ type: "user", promptId: "p", message: { content: "repeated" } });
    expect(final.compactedAt).toBe(2);
    expect(final.sessionIds).toEqual(["s", "fork"]);
    expect(preview.sessionIds).toEqual(["s"]);
    expect(preview.entries[1]).toMatchObject({ id: "at_p_0", rawText: "first" });
    expect(tool.entries[1].toolCalls).toHaveLength(1);
  });

  it("keeps independent agy parser state and retries a split UTF-8 record from its byte boundary", () => {
    const dir = tmp();
    const reader = new AgyTranscriptReader();
    const a = join(dir, "a");
    const b = join(dir, "b");
    const call = (id: string) => JSON.stringify({ type: "PLANNER_RESPONSE", model: id, tool_calls: [{ id, name: "read" }] }) + "\r\n";
    writeFileSync(a, call("a"));
    writeFileSync(b, call("b"));
    const original = reader.read(a);
    reader.read(b);
    expect(reader.read(a)).toBe(original);
    const data = Buffer.from(JSON.stringify({ type: "GENERIC", content: "🌊" }));
    const split = data.indexOf("🌊") + 2;
    appendFileSync(a, data.subarray(0, split));
    expect(reader.read(a)).toEqual(original);
    appendFileSync(b, data);
    expect(reader.read(b).entries[1].toolCallId).toBe("b");
    appendFileSync(a, data.subarray(split));
    expect(reader.read(a).entries[1]).toMatchObject({ toolCallId: "a", rawText: "🌊" });
    appendFileSync(a, "\r\nmalformed\n" + JSON.stringify({ type: "GENERIC", tool_call_id: "a", content: "replacement" }) + "\n");
    expect(reader.read(a)).toEqual(parseAgyTranscript(readFileSync(a, "utf8")));
    expect(reader.read(a).entries).toHaveLength(2);
  });

  it("invalidates on truncation, same-file rewrite, replacement, deletion and LRU eviction", () => {
    const dir = tmp();
    const path = join(dir, "0");
    const reader = new TranscriptReader();
    const line = (text: string) => JSON.stringify({ type: "user", promptId: text, message: { content: text } }) + "\n";
    writeFileSync(path, line("initial"));
    reader.read(path);
    for (const text of ["a", "rewritten to a longer prompt", "second rewrite of equal size"]) {
      writeFileSync(path, line(text));
      expect(reader.read(path).entries.map((e) => e.rawText)).toEqual([text]);
    }
    writeFileSync(path + ".new", line("replacement"));
    renameSync(path + ".new", path);
    const replacement = reader.read(path);
    expect(replacement.entries[0].rawText).toBe("replacement");
    for (let i = 1; i <= 8; i++) {
      const other = join(dir, String(i));
      writeFileSync(other, line("other"));
      reader.read(other);
    }
    expect(reader.read(path)).not.toBe(replacement);
    unlinkSync(path);
    expect(reader.read(path).entries).toEqual([]);
  });
});
