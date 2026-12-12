import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { agyEffortFor, AgyAuxRunner } from "../src/adapters/agy/aux.ts";
import { type AgyHookInput, AgyServer } from "../src/adapters/agy/server.ts";
import { AgyTranscriptReader, parseAgyTranscript, unwrapUserRequest } from "../src/adapters/agy/transcript.ts";
import type { SpawnFn } from "../src/adapters/claude-code/aux.ts";
import { request } from "../src/adapters/claude-code/socket.ts";
import { pathEventOf } from "../src/adapters/pathevents.ts";
import { loadAnySession } from "../src/adapters/sessions.ts";
import { Layout } from "../src/core/config.ts";
import { Host } from "../src/core/host.ts";
import type { AuxTask } from "../src/core/types.ts";
import { Instructions, parseInstructionFile } from "../src/memory/instructions.ts";
import { MemoryWriter } from "../src/memory/write.ts";
import { FakeAux, FakeDecision, world } from "./helpers/fakes.ts";
import { cleanupTmp, commitAll, initRepo, testConfig, tmp, write } from "./helpers/fixtures.ts";
import { FakeHarness } from "./helpers/harness.ts";

const exec = promisify(execFile);
afterAll(cleanupTmp);

const AGY_HOOK = join(process.cwd(), "realctx2-agy", "bin", "realctx2-agy-hook.cjs");

class AgyTranscript {
  readonly file: string;
  private step = 0;
  private t = Date.parse("2026-12-08T18:00:00.000Z");

  constructor(dir: string, id: string) {
    this.file = join(dir, `${id}.jsonl`);
    writeFileSync(this.file, "");
  }

  private line(o: Record<string, unknown>): void {
    this.t += 1000;
    appendFileSync(this.file, `${JSON.stringify({ step_index: this.step++, status: "DONE", created_at: new Date(this.t).toISOString(), ...o })}\n`);
  }

  user(text: string): void {
    this.line({ source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>` });
  }

  assistant(
    text: string,
    calls: Array<{ id?: string; name: string; args: Record<string, unknown> }> = [],
    tokens = { input_tokens: 1200, cache_read_tokens: 4000, output_tokens: 180 },
  ): void {
    this.line({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      ...tokens,
      ...(text ? { response: text } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    });
  }

  toolResult(text: string, error?: string): void {
    this.line({ source: "MODEL", type: "GENERIC", content: text, ...(error ? { error, status: "ERROR" } : {}) });
  }
}

interface AgyRig {
  server: AgyServer;
  input: PassThrough;
  output: PassThrough;
  decision: FakeDecision;
  aux: FakeAux;
  repo: string;
  home: string;
  layout: Layout;
  transcript: AgyTranscript;
  conversationId: string;
  now: { t: number };
  hook(event: string, extra?: AgyHookInput): Promise<Record<string, any> | null>;
  mcp(method: string, params?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

let seq = 0;

async function rig(o: { home?: string; repo?: string; conversationId?: string; env?: Record<string, string>; cfg?: unknown; spawn?: SpawnFn } = {}): Promise<AgyRig> {
  const repo = o.repo ?? initRepo();
  if (!o.repo) {
    write(repo, "src/db/schema.ts", "export const users = { deletedAt: null };\n");
    write(repo, "src/db/generated/client.ts", "// generated\n");
    commitAll(repo);
  }
  const home = o.home ?? join(tmp("realctx2-agy-home-"), "realctx2");
  process.env.REALCTX2_NO_WORKER = "1";
  const layout = new Layout(home);
  const decision = new FakeDecision();
  const aux = new FakeAux();
  const now = { t: Date.now() };
  const input = new PassThrough();
  const output = new PassThrough();
  const conversationId = o.conversationId ?? `agy-conv-${++seq}`;
  const transcript = new AgyTranscript(tmp("agy-transcripts-"), conversationId);
  const cfg = testConfig({ storage: { gitLfs: "off" }, ...((o.cfg as object) ?? {}) });
  const server = new AgyServer({
    input,
    output,
    layout,
    cwd: repo,
    env: { ...process.env, PLUGIN_DATA: tmp("agy-data-"), ...o.env },
    now: () => new Date(now.t),
    host: { decision, late: null, dense: null, cfg, random: () => 0.99 },
    auxRunner: o.spawn ? undefined : aux,
    spawn: o.spawn,
    agyVersion: () => "1.5.26",
  });
  await server.start();

  let rpcId = 0;
  let buf = "";
  const pending = new Map<number, (msg: any) => void>();
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (typeof msg.id === "number") {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    }
  });

  const mcp = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++rpcId;
      pending.set(id, (msg) => (msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)));
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const hook = (event: string, extra: AgyHookInput = {}) =>
    server.hook({
      hookEventName: event,
      conversationId,
      cwd: repo,
      workspacePaths: [repo],
      transcriptPath: transcript.file,
      modelName: "gemini-4-neon-high",
      ...extra,
    });

  return {
    server,
    input,
    output,
    decision,
    aux,
    repo,
    home,
    layout,
    transcript,
    conversationId,
    now,
    hook,
    mcp,
    async close() {
      input.end();
      await server.close();
    },
  };
}

describe("Antigravity (agy) transcript & path events", () => {
  it("parses agy transcript.jsonl with USER_REQUEST unwrapping, JSON-quoted tool args, and tool results", () => {
    expect(unwrapUserRequest("<USER_REQUEST>\nFix auth bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>")).toBe("Fix auth bug");
    const tr = new AgyTranscript(tmp("agy-tr-"), "c1");
    tr.user("Inspect src/db/schema.ts");
    tr.assistant("", [{ name: "read_file", args: { Path: '"src/db/schema.ts"' } }], { input_tokens: 900, cache_read_tokens: 3100, output_tokens: 100 });
    tr.toolResult("export const users = {};");
    tr.assistant("Done inspecting.");

    const parsed = parseAgyTranscript(readFileSync(tr.file, "utf8"));
    expect(parsed.lastModel).toBe("gemini-4-neon-high");
    expect(parsed.lastRequestTokens).toBe(5380);
    expect(parsed.entries.map((e) => e.kind)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(parsed.entries[0]!.rawText).toBe("Inspect src/db/schema.ts");
    expect(parsed.entries[1]!.toolCalls?.[0]).toMatchObject({ name: "read_file", args: { Path: "src/db/schema.ts" } });
    expect(parsed.entries[2]!.toolName).toBe("read_file");
    expect(parsed.entries[2]!.toolCallId).toBe(parsed.entries[1]!.toolCalls?.[0]!.id);
    expect(parsed.entries[3]!.rawText).toBe("Done inspecting.");

    const reader = new AgyTranscriptReader();
    expect(reader.read(tr.file).entries.length).toBe(4);
    expect(reader.read(tr.file).entries.length).toBe(4); // cached
  });

  it("consumes explicit tool calls once, even out of order and mixed with unnamed results", () => {
    const rows = [
      { type: "PLANNER_RESPONSE", tool_calls: [{ id: "a", name: "read" }, { id: "b", name: "read" }, { id: "c", name: "list" }] },
      { type: "TOOL_RESULT", tool_call_id: "b", content: "second" },
      { type: "GENERIC", tool_call_id: "unknown", content: "unrelated" },
      { type: "GENERIC", content: "first" },
      { type: "TOOL_RESULT", content: "third" },
    ];
    const { entries } = parseAgyTranscript(rows.map((r) => JSON.stringify(r)).join("\n"));
    expect(entries.slice(1).map((e) => [e.toolCallId, e.toolName, e.rawText])).toEqual([
      ["b", "read", "second"], ["unknown", undefined, "unrelated"], ["a", "read", "first"], ["c", "list", "third"],
    ]);
  });
  it("extracts path events for Antigravity built-in tools and PascalCase arguments", () => {
    const rel = (p: string) => (p.startsWith("/") ? p.replace(/^\/repo\//, "") : p);
    const r = { cwd: "/repo", rel };
    expect(pathEventOf("read_file", { Path: "/repo/src/a.ts" }, r)).toEqual({ action: "read", paths: ["src/a.ts"] });
    expect(pathEventOf("view_file", { AbsolutePath: "/repo/src/b.ts" }, r)).toEqual({ action: "read", paths: ["src/b.ts"] });
    expect(pathEventOf("edit_file", { Path: "/repo/src/a.ts" }, r)).toEqual({ action: "edit", paths: ["src/a.ts"] });
    expect(pathEventOf("replace_file_content", { TargetFile: "/repo/src/a.ts" }, r)).toEqual({ action: "edit", paths: ["src/a.ts"] });
    expect(pathEventOf("write_to_file", { TargetFile: "/repo/src/new.ts" }, r)).toEqual({ action: "edit", paths: ["src/new.ts"] });
    expect(pathEventOf("grep_search", { SearchPath: "/repo/src" }, r)).toEqual({ action: "list", paths: ["src"] });
    expect(pathEventOf("list_dir", { DirectoryPath: "/repo/src" }, r)).toEqual({ action: "list", paths: ["src"] });
    const cmd = pathEventOf("run_command", { CommandLine: "mv src/a.ts src/b.ts" }, r);
    expect(cmd?.action).toBe("command");
    expect(cmd?.command).toBe("mv src/a.ts src/b.ts");
    expect(cmd?.paths).toContain("src/a.ts");
  });

  it("discovers GEMINI.md, .agents/rules/*.md, and @[label](path) Antigravity rule includes", () => {
    const repo = initRepo();
    write(repo, "GEMINI.md", "# Rules\n- Always run tests.\n- See @[Database rules](./docs/db.md) and ignore @[web](https://example.com/a.md).\n");
    write(repo, "docs/db.md", "# DB\n- Use migrations.\n");
    write(repo, ".agents/rules/db.md", "---\npaths:\n  - src/db/**\n---\n- Never drop tables.\n");
    commitAll(repo, "agy instructions");
    const w = world({ cwd: repo });
    const ins = new Instructions(w, new MemoryWriter(w));
    const discovered = ins.discover();
    const found = discovered.map((f) => ({ display: f.display, type: f.type, scope: f.scope }));
    expect(found).toContainEqual({ display: "GEMINI.md", type: "agents", scope: "shared" });
    expect(found).toContainEqual({ display: ".agents/rules/db.md", type: "rules", scope: "shared" });
    const parsed = parseInstructionFile(readFileSync(join(repo, "GEMINI.md"), "utf8"));
    expect(parsed.imports.map((i) => i.target)).toEqual(["./docs/db.md"]);
    w.close();
  });
});

describe("Antigravity (agy) memory-only MCP server & hooks", () => {
  it("exposes the 5 memory tools + command tool (no intent) and injects memory-only prompt section at SessionStart", async () => {
    const r = await rig();
    try {
      const init = await r.mcp("initialize", { protocolVersion: "2025-03-26" });
      expect(init.serverInfo.name).toBe("realctx2");
      const list = await r.mcp("tools/list");
      const names = list.tools.map((t: { name: string }) => t.name).sort();
      expect(names).toEqual(["command", "forget", "inspect", "recall", "remember", "search"]);
      expect(names).not.toContain("intent");

      const started = await r.hook("SessionStart");
      expect(started?.injectSteps?.length).toBe(1);
      const sys = started!.injectSteps[0].systemMessage.systemMessage as string;
      expect(sys).toContain("## Long-term memory (realctx2)");
      expect(sys).toContain("Memory cards [m:…]");
      expect(sys).not.toContain("Intent stack");
      expect(sys).not.toContain("[t:…]");

      // MCP `command` tool works in-process (outside terminal sandbox)
      const doc = await r.mcp("tools/call", { name: "command", arguments: { line: "doctor" } });
      expect(doc.isError).toBe(false);
      expect(doc.content[0].text).toContain("realctx2 doctor:");
      expect(doc.content[0].text).toContain("Antigravity (agy) memory-only mode active");

      // Context engine is disabled in memory-only mode
      expect(r.server.session!.host.memoryOnly).toBe(true);
      expect(r.server.session!.host.engine.contextEnabled()).toBe(false);
      expect(r.server.session!.host.engine.window()).toBe(0);
    } finally {
      await r.close();
    }
  });

  it("delivers path memories at PreInvocation, gates edits at PreToolUse, queues [paths] at PostToolUse for PostInvocation, and shares store with pi", async () => {
    const r = await rig();
    try {
      await r.hook("SessionStart");
      // Store an immediate rule and a hint memory via MCP remember
      const rem1 = await r.mcp("tools/call", {
        name: "remember",
        arguments: {
          text: "Never edit files in src/db/generated.",
          kind: "rule",
          severity: "must",
          scope: "shared",
          urgency: "immediate",
          paths: ["src/db/generated"],
        },
      });
      expect(rem1.isError).toBe(false);
      const gateId = /\[m:([0-9a-z]{8})\]/.exec(rem1.content[0].text)![1]!;

      const rem2 = await r.mcp("tools/call", {
        name: "remember",
        arguments: {
          text: "users table uses soft deletes via deletedAt.",
          kind: "fact",
          scope: "shared",
          urgency: "hint",
          paths: ["src/db/schema.ts"],
        },
      });
      expect(rem2.isError).toBe(false);
      const hintId = /\[m:([0-9a-z]{8})\]/.exec(rem2.content[0].text)![1]!;

      // PreInvocation (invocationNum: 0) delivers path-mention memory
      const preInv = await r.hook("PreInvocation", { invocationNum: 0, lastUserInput: "Check src/db/schema.ts please" });
      expect(preInv?.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(`[m:${hintId}]`);

      // PreToolUse gates edit_file on src/db/generated/client.ts with Antigravity deny schema
      const denied = await r.hook("PreToolUse", {
        stepIdx: 2,
        toolCall: { id: "tc_1", name: "edit_file", args: { Path: join(r.repo, "src/db/generated/client.ts") } },
      });
      expect(denied).toMatchObject({ decision: "deny" });
      expect(denied!.reason).toContain(`[m:${gateId}]`);
      expect(denied!.reason).toContain("Never edit files in src/db/generated.");

      // Repeating the edit on the same turn passes the gate (returns { decision: "allow" })
      const secondTry = await r.hook("PreToolUse", {
        stepIdx: 3,
        toolCall: { id: "tc_2", name: "edit_file", args: { Path: join(r.repo, "src/db/generated/client.ts") } },
      });
      expect(secondTry).toEqual({ decision: "allow" });

      // Reading a file queues its [paths] block on PostToolUse (returning null so tool output is untouched)
      // and injects it on PostInvocation!
      const rem3 = await r.mcp("tools/call", {
        name: "remember",
        arguments: {
          text: "Keep README.md short.",
          kind: "rule",
          severity: "should",
          scope: "shared",
          urgency: "hint",
          paths: ["README.md"],
        },
      });
      const readmeId = /\[m:([0-9a-z]{8})\]/.exec(rem3.content[0].text)![1]!;

      // PostToolUse computes pathEventOf lazily even when PreToolUse did not run (narrowed matcher for read_file)
      const postTool = await r.hook("PostToolUse", { stepIdx: 4, toolCall: { id: "tc_3", name: "read_file", args: { Path: join(r.repo, "README.md") } } });
      expect(postTool).toBeNull();

      const postInv = await r.hook("PostInvocation", { invocationNum: 0 });
      expect(postInv?.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(`[m:${readmeId}]`);

      // Stop explicitly returns { decision: "allow" } (never "continue")
      expect(await r.hook("Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true })).toEqual({ decision: "allow" });

      // Search via MCP queues deliveries, and Antigravity single-underscore MCP names (`mcp_realctx2_search` / `mcp_realctx2_realctx2_search`)
      // are recognized by isOwn so PostToolUse drains deliveries and updates toolPrefix.
      const found = await r.mcp("tools/call", { name: "search", arguments: { query: "soft deletes deletedAt" } });
      expect(found.content[0].text).toContain(`[m:${hintId}]`);
      expect(r.server.session!.deliveries.get("search")?.length).toBe(1);
      await r.hook("PostToolUse", { stepIdx: 5, toolCall: { id: "tc_4", name: "mcp_realctx2_realctx2_search", args: { query: "soft deletes deletedAt" } } });
      expect(r.server.session!.deliveries.get("search")?.length).toBe(0);
      expect(r.server.session!.host.toolPrefix).toBe("mcp_realctx2_realctx2_");

      // Close session (flushes shared store) and verify a pi/generic Host reads the same memory + archived agy session!
      r.transcript.user("Check src/db/schema.ts please");
      r.transcript.assistant("Checked schema.");
      await r.close();

      const piHost = new Host({
        adapter: new FakeHarness(new FakeAux(), 2),
        cwd: r.repo,
        sessionId: "pi-after-agy",
        trusted: true,
        layout: r.layout,
        decision: new FakeDecision(),
        late: null,
        dense: null,
        cfg: testConfig({ storage: { gitLfs: "off" } }),
        loadSession: (s) => loadAnySession(r.layout, s),
      });
      await piHost.start();
      expect(piHost.memory!.graph.get(hintId)?.node.text).toContain("soft deletes");
      const agySess = piHost.memory!.sessions().find((s) => s.id === r.conversationId);
      expect(agySess?.harness).toBe("agy");
      const loaded = await loadAnySession(r.layout, agySess!);
      expect(loaded?.entries.some((e) => e.rawText.includes("Check src/db/schema.ts"))).toBe(true);
      await piHost.shutdown({ spawnWorker: false });
    } finally {
      await r.close();
    }
  });

  it("talks to AgyServer over Unix socket via realctx2-agy-hook.cjs for hooks and commands", async () => {
    const r = await rig();
    try {
      const env = { ...process.env, REALCTX2_HOME: r.home };
      const callHook = async (event: string, payload: Record<string, unknown>) => {
        const child = exec(process.execPath, [AGY_HOOK, event], { env, cwd: r.repo });
        child.child.stdin!.end(JSON.stringify({ conversationId: r.conversationId, cwd: r.repo, workspacePaths: [r.repo], transcriptPath: r.transcript.file, ...payload }));
        return JSON.parse((await child).stdout);
      };

      const started = await callHook("SessionStart", {});
      expect(started.injectSteps[0].systemMessage.systemMessage).toContain("## Long-term memory (realctx2)");

      // Allowed PreToolUse must explicitly return { decision: "allow" } (not {}) per Antigravity's schema
      const preAllowed = await callHook("PreToolUse", { stepIdx: 1, toolCall: { id: "tc_ok", name: "read_file", args: { Path: join(r.repo, "src/db/schema.ts") } } });
      expect(preAllowed).toEqual({ decision: "allow" });

      // Fail-open PreToolUse and Stop when no MCP server is registered must return { decision: "allow" }
      const emptyEnv = { ...process.env, REALCTX2_HOME: tmp("realctx2-empty-home-") };
      const noServerChild = exec(process.execPath, [AGY_HOOK, "PreToolUse"], { env: emptyEnv, cwd: r.repo });
      noServerChild.child.stdin!.end(JSON.stringify({ conversationId: "missing", cwd: r.repo, toolCall: { id: "tc_miss", name: "read_file", args: { Path: join(r.repo, "README.md") } } }));
      expect(JSON.parse((await noServerChild).stdout)).toEqual({ decision: "allow" });

      const noServerStop = exec(process.execPath, [AGY_HOOK, "Stop"], { env: emptyEnv, cwd: r.repo });
      noServerStop.child.stdin!.end(JSON.stringify({ conversationId: "missing", cwd: r.repo, terminationReason: "NO_TOOL_CALL" }));
      expect(JSON.parse((await noServerStop).stdout)).toEqual({ decision: "allow" });

      const cmd = await exec(process.execPath, [AGY_HOOK, "command", "--session", r.conversationId, "doctor"], { env, cwd: r.repo });
      expect(cmd.stdout).toContain("realctx2 doctor:");
      expect(cmd.stdout).toContain("Antigravity (agy) memory-only mode active");
    } finally {
      await r.close();
    }
  });

  it("rejects unknown or evicted explicit conversations instead of falling back or reopening", async () => {
    const r = await rig();
    try {
      await r.hook("SessionStart");
      const id = r.conversationId;
      for (let i = 1; i <= 16; i++) {
        r.now.t++;
        await r.hook("SessionStart", { conversationId: `other-${i}` });
      }
      for (const session of [id, "unknown"]) {
        expect(await request(r.server.socket, { kind: "tool", name: "search", params: { query: "abc" }, session }, 1000)).toMatchObject({ isError: true, text: expect.stringContaining("not open") });
        expect(await request(r.server.socket, { kind: "aux-bash", command: "git status", session }, 1000)).toMatchObject({ decision: "deny" });
        expect(await r.server.command("status", session)).toContain("not open");
        expect(await r.server.longCommand("maintain", session)).toContain("not open");
      }
      expect(r.server.session!.id).toBe("other-16");
      expect(await r.server.command("status", "other-1")).toContain("realctx2");
    } finally {
      await r.close();
    }
  });

  it("delivers a background notice to its still-open conversation after focus switches", async () => {
    const r = await rig();
    let release!: () => void;
    const held = new Promise<null>((resolve) => { release = () => resolve(null); });
    try {
      await r.hook("SessionStart");
      const a = r.server.session!;
      a.host.memory!.enqueue({ kind: "idle-harvest", sessionId: "previous", harness: "agy", data: { records: [{ id: "t:aaaa1111", text: "The database has a users table." }] } });
      r.aux.on("palim", () => held);
      expect(await r.server.longCommand("maintain", a.id, 50)).toContain("in the background");
      await r.hook("SessionStart", { conversationId: "other" });
      release();
      const finished = (msg: string) => msg.includes("maintain finished:");
      for (let i = 0; i < 200 && !a.adapter.notices.some(finished); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(a.adapter.notices.some(finished)).toBe(true);
      expect(r.server.session!.adapter.notices.some(finished)).toBe(false);
    } finally {
      release();
      await r.close();
    }
  });
  it("keeps multiple concurrent conversations open in one AgyServer and evicts overlay entries when transcript omits tool_calls[].id", async () => {
    const r = await rig();
    try {
      const convA = r.conversationId;
      const convB = `${convA}-subagent`;
      await r.hook("SessionStart", { conversationId: convA });
      await r.hook("PreInvocation", { conversationId: convA, invocationNum: 0, lastUserInput: "Read schema" });
      await r.hook("PostToolUse", {
        conversationId: convA,
        stepIdx: 1,
        toolCall: { id: "toolu_real_1", name: "read_file", args: { Path: join(r.repo, "src/db/schema.ts") } },
      });

      // Interleaved subagent conversation must not tear down convA's session
      await r.hook("SessionStart", { conversationId: convB });
      await r.hook("PreInvocation", { conversationId: convB, invocationNum: 0, lastUserInput: "Subagent work" });
      expect(r.server.session!.id).toBe(convB);

      // Returning to convA preserves its prompt count and overlay without reopening
      await r.hook("PostInvocation", { conversationId: convA, invocationNum: 0 });
      expect(r.server.session!.id).toBe(convA);
      expect(r.server.session!.prompts).toBe(1);

      // Before transcript flush, overlay holds the 3 live entries
      const beforeFlush = await r.server.session!.adapter.listEntries();
      expect(beforeFlush.filter((e) => e.kind === "assistant").length).toBe(1);
      expect(beforeFlush.filter((e) => e.kind === "toolResult").length).toBe(1);

      // Antigravity writes transcript.jsonl WITHOUT tool_calls[].id
      r.transcript.user("Read schema");
      r.transcript.assistant("", [{ name: "read_file", args: { Path: JSON.stringify(join(r.repo, "src/db/schema.ts")) } }]);
      r.transcript.toolResult("export const users = { deletedAt: null };");

      // Overlay entries must evict cleanly with zero duplication and real tool output visible
      const afterFlush = await r.server.session!.adapter.listEntries();
      expect(afterFlush.filter((e) => e.kind === "user").length).toBe(1);
      expect(afterFlush.filter((e) => e.kind === "assistant").length).toBe(1);
      expect(afterFlush.filter((e) => e.kind === "toolResult").length).toBe(1);
      expect(afterFlush.find((e) => e.kind === "toolResult")!.rawText).toContain("deletedAt");
    } finally {
      await r.close();
    }
  });
});

describe("Antigravity (agy) aux runner & aux guard", () => {
  it("builds agy -p command line per role, parses structured_output, and repairs once", async () => {
    expect(agyEffortFor("off")).toBeUndefined();
    expect(agyEffortFor("minimal")).toBe("low");
    expect(agyEffortFor("high")).toBe("high");
    expect(agyEffortFor("max")).toBe("max");

    const seen: Array<{ args: string[]; input: string; env: Record<string, string | undefined> }> = [];
    let attempt = 0;
    const spawn: SpawnFn = async (_cmd, args, opts) => {
      seen.push({ args, input: opts.input, env: opts.env });
      attempt++;
      if (attempt === 1) {
        return { code: 0, stdout: JSON.stringify({ structured_output: { wrong: true }, usage: { input_tokens: 100, output_tokens: 20 } }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: JSON.stringify({ structured_output: { ok: true, label: "done" }, usage: { input_tokens: 120, output_tokens: 30 }, num_turns: 1 }), stderr: "", timedOut: false };
    };

    const cfg = testConfig({ providers: { aux: { agy: { model: "gemini-2.5-flash", thinking: "medium" } } } });
    const runner = new AgyAuxRunner(cfg, { cwd: () => process.cwd(), root: () => null, memory: () => null, parentSocket: () => "/tmp/p.sock", parentSession: () => "conv-parent", spawn, version: () => "1.5.26" });
    expect(runner.available()).toBe(true);

    const task: AuxTask<{ ok: boolean; label: string }> = {
      role: "write.merge",
      instructions: "Merge memory.",
      data: [{ label: "a", text: "fact" }],
      schema: { type: "object", required: ["ok", "label"], additionalProperties: false, properties: { ok: { type: "boolean" }, label: { type: "string" } } },
    };
    const res = await runner.run(task);
    expect(res.output).toEqual({ ok: true, label: "done" });
    expect(res.tokens.input).toBe(220);
    expect(res.tokens.output).toBe(50);
    expect(seen.length).toBe(2);
    expect(seen[0]!.args).toContain("--output-format");
    expect(seen[0]!.args).toContain("json");
    expect(seen[0]!.args).toContain("--json-schema");
    expect(seen[0]!.args).toContain("--disable-slash-commands");
    expect(seen[0]!.args).toContain("--model");
    expect(seen[0]!.args).toContain("gemini-2.5-flash");
    // All CLI flags precede `-p`, and the task data travels via stdin (not argv)
    expect(seen[0]!.args.at(-2)).toBe("-p");
    expect(seen[0]!.args.indexOf("--output-format")).toBeLessThan(seen[0]!.args.indexOf("-p"));
    expect(seen[0]!.args.indexOf("--model")).toBeLessThan(seen[0]!.args.indexOf("-p"));
    expect(seen[0]!.input).toContain("fact");
    expect(seen[0]!.env.REALCTX2_CHILD).toBe("1");
    expect(seen[0]!.env.REALCTX2_PARENT_SOCKET).toBe("/tmp/p.sock");
    expect(seen[0]!.env.REALCTX2_PARENT_SESSION).toBe("conv-parent");
    expect(seen[0]!.env.REALCTX2_AUX_TOOLS).toBe("none");
  });

  it("offers only read-only tools in aux mode and enforces aux bash guard on run_command", async () => {
    const parent = await rig();
    let child: AgyRig | null = null;
    try {
      await parent.hook("SessionStart");
      const rem = await parent.mcp("tools/call", {
        name: "remember",
        arguments: { text: "Generated client must stay untouched.", kind: "rule", severity: "must", scope: "shared", urgency: "immediate", paths: ["src/db/generated"] },
      });
      const id = /\[m:([0-9a-z]{8})\]/.exec(rem.content[0].text)![1]!;

      child = await rig({ home: parent.home, repo: parent.repo, env: { REALCTX2_CHILD: "1", REALCTX2_PARENT_SOCKET: parent.server.socket } });
      const list = await child.mcp("tools/list");
      expect(list.tools.map((t: { name: string }) => t.name).sort()).toEqual(["inspect", "recall", "search"]);
      const found = await child.mcp("tools/call", { name: "search", arguments: { query: "Generated client" } });
      expect(found.content[0].text).toContain(`[m:${id}]`);

      const runAuxHook = async (cmd: string, socket?: string) => {
        const env: Record<string, string | undefined> = { ...process.env, REALCTX2_CHILD: "1", REALCTX2_AUX_ROLE: "reverify" };
        if (socket) env.REALCTX2_PARENT_SOCKET = socket;
        else delete env.REALCTX2_PARENT_SOCKET;
        const p = exec(process.execPath, [AGY_HOOK, "PreToolUse"], { env: env as NodeJS.ProcessEnv, cwd: parent.repo });
        p.child.stdin!.end(JSON.stringify({ cwd: parent.repo, toolCall: { id: "t1", name: "run_command", args: { CommandLine: cmd } } }));
        return JSON.parse((await p).stdout);
      };

      const denied = await runAuxHook("rm -rf src", parent.server.socket);
      expect(denied).toMatchObject({ decision: "deny" });
      expect(denied.reason).toContain("aux.guard.deny");

      const gated = await runAuxHook("echo x > src/db/generated/client.ts", parent.server.socket);
      expect(gated).toMatchObject({ decision: "deny" });
      expect(gated.reason).toContain("Generated client must stay untouched.");

      const allowed = await runAuxHook("git status", parent.server.socket);
      expect(allowed).toEqual({ decision: "allow" });

      const nonBashAux = exec(process.execPath, [AGY_HOOK, "PreToolUse"], {
        env: { ...process.env, REALCTX2_CHILD: "1", REALCTX2_PARENT_SOCKET: parent.server.socket } as NodeJS.ProcessEnv,
        cwd: parent.repo,
      });
      nonBashAux.child.stdin!.end(JSON.stringify({ cwd: parent.repo, toolCall: { id: "t2", name: "read_file", args: { Path: join(parent.repo, "README.md") } } }));
      expect(JSON.parse((await nonBashAux).stdout)).toEqual({ decision: "allow" });

      // Aux mode enforces REALCTX2_AUX_TOOLS=none, read-only, and blocks edits
      const editAux = exec(process.execPath, [AGY_HOOK, "PreToolUse"], {
        env: { ...process.env, REALCTX2_CHILD: "1", REALCTX2_PARENT_SOCKET: parent.server.socket } as NodeJS.ProcessEnv,
        cwd: parent.repo,
      });
      editAux.child.stdin!.end(JSON.stringify({ cwd: parent.repo, toolCall: { id: "t3", name: "edit_file", args: { Path: join(parent.repo, "README.md") } } }));
      expect(JSON.parse((await editAux).stdout)).toMatchObject({ decision: "deny" });

      const readOnlyBash = exec(process.execPath, [AGY_HOOK, "PreToolUse"], {
        env: { ...process.env, REALCTX2_CHILD: "1", REALCTX2_AUX_TOOLS: "read-only", REALCTX2_PARENT_SOCKET: parent.server.socket } as NodeJS.ProcessEnv,
        cwd: parent.repo,
      });
      readOnlyBash.child.stdin!.end(JSON.stringify({ cwd: parent.repo, toolCall: { id: "t4", name: "run_command", args: { CommandLine: "git status" } } }));
      expect(JSON.parse((await readOnlyBash).stdout)).toMatchObject({ decision: "deny" });

      const noToolsAux = exec(process.execPath, [AGY_HOOK, "PreToolUse"], {
        env: { ...process.env, REALCTX2_CHILD: "1", REALCTX2_AUX_TOOLS: "none", REALCTX2_PARENT_SOCKET: parent.server.socket } as NodeJS.ProcessEnv,
        cwd: parent.repo,
      });
      noToolsAux.child.stdin!.end(JSON.stringify({ cwd: parent.repo, toolCall: { id: "t5", name: "read_file", args: { Path: join(parent.repo, "README.md") } } }));
      expect(JSON.parse((await noToolsAux).stdout)).toMatchObject({ decision: "deny" });

      // Aux MCP server exposes zero tools when REALCTX2_AUX_TOOLS=none
      const noToolChild = await rig({ home: parent.home, repo: parent.repo, env: { REALCTX2_CHILD: "1", REALCTX2_AUX_TOOLS: "none", REALCTX2_PARENT_SOCKET: parent.server.socket } });
      try {
        const emptyList = await noToolChild.mcp("tools/list");
        expect(emptyList.tools).toEqual([]);
      } finally {
        await noToolChild.close();
      }

      const unreachable = await runAuxHook("git status", join(tmp("dead-sock-"), "missing.sock"));
      expect(unreachable).toMatchObject({ decision: "deny" });
      expect(unreachable.reason).toContain("parent session guard is unreachable");
    } finally {
      await child?.close();
      await parent.close();
    }
  });

  it("loads without pi packages on its value import graph", () => {
    const visited = new Set<string>();
    const walk = (file: string) => {
      if (visited.has(file)) return;
      visited.add(file);
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/^import\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm)) {
        const spec = m[1]!;
        expect(spec).not.toMatch(/^@earendil-works\/pi-/);
        if (spec.startsWith(".")) walk(join(file, "..", spec));
      }
    };
    walk(join(process.cwd(), "src", "adapters", "agy", "server.ts"));
    expect(visited.size).toBeGreaterThan(5);
  });

  it("requires runtime dependencies in findRoot and stages local GitHub-installed checkouts into PLUGIN_DATA", async () => {
    const req = createRequire(import.meta.url);
    const launcher = req(join(process.cwd(), "realctx2-agy", "bin", "realctx2-agy-mcp.cjs")) as {
      hasCode(dir: string): boolean;
      hasDeps(dir: string): boolean;
    };
    const installer = req(join(process.cwd(), "realctx2-agy", "bin", "realctx2-install.cjs")) as {
      install(dataDir: string, version: string, opts?: { sourceDir?: string }): Promise<void>;
      installedRoot(dataDir: string, version: string): string | null;
    };

    // A fresh GitHub clone has src/ and bin/, but no node_modules yet
    const clone = tmp("agy-gh-clone-");
    mkdirSync(join(clone, "bin"), { recursive: true });
    mkdirSync(join(clone, "src", "adapters", "agy"), { recursive: true });
    writeFileSync(join(clone, "bin", "run-entry.cjs"), "module.exports = {};\n");
    writeFileSync(join(clone, "src", "adapters", "agy", "server.ts"), "export async function main() { return 0; }\n");
    writeFileSync(join(clone, "package.json"), JSON.stringify({ name: "realctx2", version: "0.7.0", dependencies: {} }));

    expect(launcher.hasCode(clone)).toBe(true);
    expect(launcher.hasDeps(clone)).toBe(false);

    // Staging from sourceDir works offline without needing a GitHub release tag
    const dataDir = tmp("agy-plugin-data-");
    await installer.install(dataDir, "0.7.0", { sourceDir: clone });
    const staged = installer.installedRoot(dataDir, "0.7.0");
    expect(staged).not.toBeNull();
    expect(existsSync(join(staged!, "src", "adapters", "agy", "server.ts"))).toBe(true);

    // Once sibling node_modules has runtime deps, hasDeps returns true
    mkdirSync(join(staged!, "..", "node_modules", "loro-crdt"), { recursive: true });
    mkdirSync(join(staged!, "..", "node_modules", "picomatch"), { recursive: true });
    writeFileSync(join(staged!, "..", "node_modules", "loro-crdt", "package.json"), '{"name":"loro-crdt"}');
    writeFileSync(join(staged!, "..", "node_modules", "picomatch", "package.json"), '{"name":"picomatch"}');
    expect(launcher.hasDeps(staged!)).toBe(true);
  });
});
