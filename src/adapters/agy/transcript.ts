/**
 * Antigravity (`agy`) transcript file (`transcript.jsonl`) as session entries: the archive that
 * `search` / `recall` and memory attribution read.
 *
 * Antigravity writes one JSON object per trajectory step (`USER_INPUT`, `PLANNER_RESPONSE`,
 * `GENERIC`, `SYSTEM_MESSAGE`, …). Tool calls appear on `PLANNER_RESPONSE.tool_calls` and their
 * outputs follow as subsequent `GENERIC` steps in order.
 */
import { TranscriptCache, TranscriptEntries } from "../transcript.ts";
import type { EntryView, ToolCallView } from "../../core/types.ts";
import { estimateTokens } from "../../util/text.ts";

interface AgyToolCallRaw {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface AgyStepLine {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  content?: string;
  response?: string;
  text?: string;
  tool_calls?: AgyToolCallRaw[];
  tool_call_id?: string;
  tool_name?: string;
  error?: string;
}

export const agyUserId = (key: string | number) => `agu_${key}`;
export const agyAssistantId = (key: string | number) => `aga_${key}`;
export const agyResultId = (toolCallId: string) => `agr_${toolCallId}`;

function entry(e: Partial<EntryView> & Pick<EntryView, "id" | "kind" | "role" | "rawText" | "timestamp">, extraTokens = 0): EntryView {
  const tokens = estimateTokens(e.rawText) + extraTokens;
  return { text: e.rawText, omitted: false, edited: false, tokens, rawTokens: tokens, rawToolCalls: e.toolCalls, ...e };
}

/** Unwrap `<USER_REQUEST>…</USER_REQUEST>` envelopes emitted by Antigravity CLI transcripts. */
export function unwrapUserRequest(raw: string): string {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  return m ? m[1]!.trim() : raw.trim();
}

/** Antigravity transcripts sometimes store individual tool argument values as JSON-encoded strings. */
function normalizeArgs(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("{") && v.endsWith("}")) || (v.startsWith("[") && v.endsWith("]")))) {
      try {
        out[k] = JSON.parse(v);
        continue;
      } catch {
        // keep original string
      }
    }
    out[k] = v;
  }
  return out;
}

export interface ParsedAgyTranscript {
  entries: EntryView[];
  lastRequestTokens: number | null;
  lastModel: string | null;
}

function createParser() {
  const out = new TranscriptEntries();
  let lastRequestTokens: number | null = null;
  let lastModel: string | null = null;
  const pendingCalls: Array<{ id: string; name: string }> = [];
  let seq = 0;

  function append(text: string): void {
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      let line: AgyStepLine;
      try {
        line = JSON.parse(raw) as AgyStepLine;
      } catch {
        continue; // partial line being flushed
      }
      const idx = typeof line.step_index === "number" ? line.step_index : seq++;
      const ts = line.created_at ?? "";
      const type = line.type ?? "";

      if (type === "USER_INPUT") {
        const body = unwrapUserRequest(line.content ?? line.text ?? "");
        if (!body) continue;
        pendingCalls.length = 0;
        out.push(entry({ id: agyUserId(idx), kind: "user", role: "user", rawText: body, timestamp: ts }));
        continue;
      }

      if (type === "PLANNER_RESPONSE") {
        if (typeof line.model === "string" && line.model) lastModel = line.model;
        const inTok = typeof line.input_tokens === "number" ? line.input_tokens : 0;
        const cacheTok = typeof line.cache_read_tokens === "number" ? line.cache_read_tokens : 0;
        const outTok = typeof line.output_tokens === "number" ? line.output_tokens : 0;
        if (inTok || cacheTok || outTok) lastRequestTokens = inTok + cacheTok + outTok;

        const body = (line.response ?? line.content ?? line.text ?? "").trim();
        const thinking = typeof line.thinking === "string" ? estimateTokens(line.thinking) : 0;
        const calls: ToolCallView[] = [];
        if (Array.isArray(line.tool_calls)) {
          line.tool_calls.forEach((tc, i) => {
            const id = tc.id || `agy_tc_${idx}_${i}`;
            const name = String(tc.name ?? "");
            calls.push({ id, name, args: normalizeArgs(tc.args) });
            pendingCalls.push({ id, name });
          });
        }
        if (!body && !calls.length) continue;
        const extra = thinking + (calls.length ? estimateTokens(JSON.stringify(calls.map((c) => [c.name, c.args]))) : 0);
        out.push(entry({ id: agyAssistantId(idx), kind: "assistant", role: "assistant", rawText: body, timestamp: ts, toolCalls: calls.length ? calls : undefined }, extra));
        continue;
      }

      if (type === "GENERIC" || type === "TOOL_RESULT") {
        if (line.source === "SYSTEM") continue;
        const body = (line.content ?? line.text ?? "").trim();
        const index = line.tool_call_id ? pendingCalls.findIndex((c) => c.id === line.tool_call_id) : 0;
        const matched = index < 0 ? undefined : pendingCalls.splice(index, 1)[0];
        if (!matched && !line.tool_call_id && !body) continue;
        const callId = line.tool_call_id || matched?.id || `step_${idx}`;
        out.push(
          entry({
            id: agyResultId(callId),
            kind: "toolResult",
            role: "tool",
            rawText: body,
            timestamp: ts,
            toolCallId: callId,
            toolName: line.tool_name || matched?.name,
            isError: Boolean(line.error) || line.status === "ERROR",
          }),
        );
      }
    }
  }

  function snapshot(): ParsedAgyTranscript {
    return { entries: out.snapshot(), lastRequestTokens, lastModel };
  }
  return { append, snapshot };
}

export function parseAgyTranscript(text: string): ParsedAgyTranscript {
  const parser = createParser();
  parser.append(text);
  return parser.snapshot();
}

export class AgyTranscriptReader extends TranscriptCache<ParsedAgyTranscript> {
  constructor() {
    super(createParser);
  }
}
