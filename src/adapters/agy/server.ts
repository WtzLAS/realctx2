/**
 * The memory engine host for an Antigravity (`agy`) session: the plugin's MCP server.
 * It holds the shared Loro memory stores and session state, exposes the memory tools
 * (`search`, `recall`, `inspect`, `remember`, `forget`) over MCP, and answers Antigravity
 * lifecycle hooks over a local socket.
 *
 * Runs strictly in memory-only mode (`memoryOnly: true`): no context engine, intent stack,
 * Janus drift checks, Precip, or Palim consolidation. Every hook fails open.
 * With `REALCTX2_CHILD=1` it runs in aux mode: only `search` (quick), `recall` and `inspect`,
 * forwarded to the parent session's engine host.
 */
import type { Server } from "node:net";
import type { Readable, Writable } from "node:stream";
import { longCommand, runCommand } from "../../commands/index.ts";
import type { PendingDelivery } from "../../context/engine.ts";
import { type Config, Layout, loadConfig } from "../../core/config.ts";
import { Host, type HostOptions } from "../../core/host.ts";
import type { AuxSessionRunner, CommandIO, ToolResultPayload } from "../../core/types.ts";
import type { PathEvent } from "../../memory/delivery.ts";
import { AUX_TOOL_KEYS, buildTools, type ToolKey, toolNames } from "../../tools/index.ts";
import { raceTimeout } from "../../util/async.ts";
import { errMsg } from "../../util/errors.ts";
import { existsSync, readJson, removeFile, writeJson } from "../../util/fs.ts";
import { checkAuxBash } from "../guard.ts";
import { pathEventOf } from "../pathevents.ts";
import { loadAnySession } from "../sessions.ts";
import type { SpawnFn } from "../claude-code/aux.ts";
import { McpServer, type McpTool } from "../claude-code/mcp.ts";
import { ancestorsOf, listen, register, request, runDir, socketPath } from "../claude-code/socket.ts";
import { SessionLog } from "../claude-code/state.ts";
import { AgyAdapter } from "./adapter.ts";
import { AgyAuxRunner } from "./aux.ts";
import { AgyTranscriptReader } from "./transcript.ts";

const COMMAND_WAIT_MS = 110_000;
const NOTICE_CAP = 4000;
const MAX_SESSIONS = 16;

function needsDecision(event: string | undefined): boolean {
  return event === "PreToolUse" || event === "Stop";
}

interface LongRun {
  name: string;
  startedAt: number;
  session: Session;
  abort: AbortController;
  done: Promise<string>;
}

/** Antigravity camelCase hook payload (see Antigravity `hooks.json` input contract). */
export interface AgyHookInput {
  hookEventName?: string;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  stepIdx?: number;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  error?: string;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export interface AgyServerOptions {
  input: Readable;
  output: Writable;
  layout?: Layout;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => Date;
  host?: Partial<HostOptions>;
  spawn?: SpawnFn;
  agyVersion?: () => string | null;
  auxRunner?: AuxSessionRunner;
}

interface Session {
  id: string;
  cwd: string;
  host: Host;
  adapter: AgyAdapter;
  log: SessionLog;
  events: Map<string, PathEvent | undefined>;
  deliveries: Map<string, PendingDelivery[][]>;
  prompts: number;
  lastActiveAt: number;
}

type InjectedStep =
  | { systemMessage: { systemMessage: string; metadata?: Record<string, unknown> } };

function makeInjectSteps(modelText: string | undefined, notice: string | undefined): Record<string, unknown> | null {
  const steps: InjectedStep[] = [];
  if (modelText) steps.push({ systemMessage: { systemMessage: modelText } });
  if (notice) steps.push({ systemMessage: { systemMessage: "", metadata: { user_markdown: notice } } });
  return steps.length ? { injectSteps: steps } : null;
}

export class AgyServer {
  readonly layout: Layout;
  readonly aux: boolean;
  socket = "";
  private readonly sessions = new Map<string, Session>();
  private activeSessionId: string | null = null;
  private syntheticSessionId: string | null = null;
  private readonly o: AgyServerOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly cfg: Config;
  private readonly reader = new AgyTranscriptReader();
  private mcp: McpServer | null = null;
  private net: Server | null = null;
  private registryFile = "";
  private queue: Promise<unknown> = Promise.resolve();
  private long: LongRun | null = null;
  private toolPrefix: string;
  private closing: Promise<void> | null = null;

  constructor(o: AgyServerOptions) {
    this.o = o;
    this.env = o.env ?? process.env;
    this.now = o.now ?? (() => new Date());
    this.layout = o.layout ?? new Layout();
    this.aux = this.env.REALCTX2_CHILD === "1";
    this.cfg = o.host?.cfg ?? loadConfig(this.layout, null, false).config;
    this.toolPrefix = this.env.REALCTX2_TOOL_PREFIX ?? "";
  }

  async start(): Promise<void> {
    this.mcp = new McpServer({
      input: this.o.input,
      output: this.o.output,
      tools: () => this.mcpTools(),
      instructions: () =>
        "realctx2 manages long-term memory (global, project-personal, and project-shared) and searchable earlier turns. Use search to look through memory and earlier turns; recall opens an ID; inspect shows evidence and provenance; remember stores durable knowledge; forget retires wrong or obsolete memories.",
    });
    if (this.aux) return;
    this.socket = socketPath(this.env.PLUGIN_DATA, process.pid);
    this.net = await listen(this.socket, (req) => this.dispatch(req));
    this.registryFile = register(runDir(this.layout.agyDir), {
      pid: process.pid,
      socket: this.socket,
      ancestors: ancestorsOf(process.pid),
      cwd: this.o.cwd ?? process.cwd(),
      startedAt: this.now().toISOString(),
    });
  }

  get session(): Session | null {
    return (this.activeSessionId ? this.sessions.get(this.activeSessionId) : undefined) ?? this.sessions.values().next().value ?? null;
  }

  get done(): Promise<void> {
    return this.mcp?.done ?? Promise.resolve();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.queue.catch(() => undefined);
      for (const s of [...this.sessions.values()]) await this.closeSession(s, true);
      await new Promise<void>((resolve) => (this.net ? this.net.close(() => resolve()) : resolve()));
      if (this.registryFile) removeFile(this.registryFile);
      if (this.socket && process.platform !== "win32" && existsSync(this.socket)) removeFile(this.socket);
    })();
    return this.closing;
  }

  private async closeSession(s: Session, spawnWorker: boolean): Promise<void> {
    if (!this.sessions.delete(s.id)) return;
    if (this.activeSessionId === s.id) this.activeSessionId = this.sessions.keys().next().value ?? null;
    if (this.syntheticSessionId === s.id) this.syntheticSessionId = null;
    const run = this.long;
    if (run?.session === s) {
      run.abort.abort();
      await run.done.catch(() => undefined);
    }
    try {
      const batch = await s.host.shutdown({ spawnWorker });
      for (const r of batch.records) s.log.append(r);
    } catch (e) {
      s.host.telemetry.event("agy.shutdown_failed", { error: errMsg(e) });
    }
  }

  private writeRegistry(latestId: string, cwd: string): void {
    if (!this.registryFile) return;
    const reg = readJson<Record<string, unknown>>(this.registryFile, {});
    writeJson(this.registryFile, { ...reg, sessionId: latestId, sessionIds: [...this.sessions.keys()], cwd }, 0o600);
  }

  private async open(input: AgyHookInput, opts: { synthetic?: boolean } = {}): Promise<Session | null> {
    const id = input.conversationId;
    if (!id) return this.session;
    const existing = this.sessions.get(id);
    if (existing) {
      if (input.transcriptPath) existing.adapter.transcriptPath = input.transcriptPath;
      if (input.modelName) existing.adapter.model = input.modelName;
      existing.lastActiveAt = this.now().getTime();
      this.activeSessionId = id;
      return existing;
    }
    // Replace a temporary MCP-only fallback session once a real conversation arrives.
    if (!opts.synthetic && this.syntheticSessionId) {
      const syn = this.sessions.get(this.syntheticSessionId);
      if (syn) await this.closeSession(syn, false);
    }
    if (this.sessions.size >= MAX_SESSIONS) {
      let oldest: Session | null = null;
      for (const s of this.sessions.values()) {
        if (this.long?.session === s) continue;
        if (!oldest || s.lastActiveAt < oldest.lastActiveAt) oldest = s;
      }
      if (oldest) await this.closeSession(oldest, true);
    }
    const cwd = input.cwd || input.workspacePaths?.[0] || this.o.cwd || process.cwd();
    const log = new SessionLog(this.layout, id);
    if (log.exists()) log.load();
    let host: Host | null = null;
    const adapter = new AgyAdapter(log, {
      reader: this.reader,
      now: this.now,
      aux: (env) =>
        this.o.auxRunner ??
        new AgyAuxRunner(
          env.cfg,
          {
            cwd: () => cwd,
            root: () => host?.project.root ?? null,
            memory: () => host?.memory ?? null,
            parentSocket: () => this.socket || null,
            parentSession: () => id,
            spawn: this.o.spawn,
            version: this.o.agyVersion,
          },
          env.telemetry,
        ),
    });
    adapter.transcriptPath = input.transcriptPath;
    if (input.modelName) adapter.model = input.modelName;
    host = new Host({
      adapter,
      cwd,
      sessionId: id,
      sessionFile: input.transcriptPath,
      trusted: this.env.REALCTX2_UNTRUSTED !== "1",
      memoryOnly: true,
      layout: this.layout,
      toolPrefix: this.toolPrefix,
      clock: this.now,
      loadSession: (s) => loadAnySession(this.layout, s),
      ...this.o.host,
    });
    const session: Session = { id, cwd, host, adapter, log, events: new Map(), deliveries: new Map(), prompts: 0, lastActiveAt: this.now().getTime() };
    this.sessions.set(id, session);
    this.activeSessionId = id;
    if (opts.synthetic) this.syntheticSessionId = id;
    await host.start();
    this.writeRegistry(id, cwd);
    return session;
  }

  // ───────────── tools over MCP (memory-only)
  private mcpTools(): McpTool[] {
    if (this.aux) {
      if (this.env.REALCTX2_AUX_TOOLS === "none") return [];
      const parent = this.env.REALCTX2_PARENT_SOCKET;
      const parentSession = this.env.REALCTX2_PARENT_SESSION;
      return buildTools(() => null, this.cfg, { aux: true, memoryOnly: true }).map((def) => ({
        name: def.name,
        title: def.label,
        description: def.description,
        inputSchema: def.parameters,
        readOnly: true,
        call: async (args) => {
          if (!parent) return { text: "The parent realctx2 session is not reachable.", isError: true };
          const res = (await request(parent, { kind: "tool", name: def.key, params: args, session: parentSession }, 60_000)) as { text?: string; isError?: boolean } | null;
          return { text: res?.text ?? "No answer from the parent session.", isError: res?.isError === true || !res };
        },
      }));
    }
    const memTools: McpTool[] = buildTools(() => this.session?.host.env ?? null, this.cfg, { memoryOnly: true, displayPrefix: this.toolPrefix }).map((def) => ({
      name: def.name,
      title: def.label,
      description: def.description,
      inputSchema: def.parameters,
      readOnly: def.readOnly,
      call: (args) => this.serial(() => this.callTool(def.key as ToolKey, args, false)),
    }));
    const commandTool: McpTool = {
      name: "command",
      title: "realctx2 command",
      description:
        "Run a /realctx2 memory management command (status, doctor, search, inspect, review, remember, forget, ingest, maintain, rules, paths, export, share, compact, reverify, calibrate, policy, pin, unpin, urgency, restore, git). Use when the user invokes /realctx2 or asks to inspect or manage realctx2 memory.",
      inputSchema: {
        type: "object",
        properties: {
          line: { type: "string", description: "Subcommand and arguments (e.g. 'status', 'doctor', 'rules src/db')." },
          session: { type: "string", description: "Optional conversation ID; defaults to the active session." },
        },
        required: ["line"],
        additionalProperties: false,
      },
      readOnly: false,
      call: async (args) => {
        const line = typeof args.line === "string" ? args.line.trim() : "";
        const session = typeof args.session === "string" && args.session ? args.session : undefined;
        if (longCommand(line)) return { text: await this.longCommand(line, session, COMMAND_WAIT_MS) };
        return { text: await this.serial(() => this.command(line, session)) };
      },
    };
    return [...memTools, commandTool];
  }

  private async callTool(key: ToolKey, params: Record<string, unknown>, aux: boolean, sessionId?: string): Promise<ToolResultPayload> {
    const s = this.sessionFor(sessionId) ?? (!sessionId && !aux
      ? await this.open({ conversationId: `agy-mcp-${process.pid}`, cwd: this.o.cwd ?? process.cwd() }, { synthetic: true })
      : null);
    if (!s) return { text: this.unavailable(sessionId), isError: true };
    const def = s.host.tools({ aux }).find((t) => t.key === key);
    if (!def) return { text: `${key} is not available here.`, isError: true };
    const res = await def.execute(params, { aux });
    if (!aux) {
      const list = s.deliveries.get(key) ?? [];
      list.push(((res.details as { deliveries?: PendingDelivery[] } | undefined)?.deliveries ?? []) as PendingDelivery[]);
      if (list.length > 20) list.shift();
      s.deliveries.set(key, list);
    }
    return res;
  }

  // ───────────── socket: hooks, commands, aux forwarding
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async dispatch(req: Record<string, unknown>): Promise<unknown> {
    if (req.kind === "hook") {
      const input = req.input as AgyHookInput;
      return this.serial(() => this.hook(input).catch((e) => this.failOpen("hook", e, input?.hookEventName)));
    }
    if (req.kind === "command") {
      const line = String(req.line ?? "");
      const session = typeof req.session === "string" ? req.session : undefined;
      if (longCommand(line)) return { text: await this.longCommand(line, session, typeof req.waitMs === "number" && req.waitMs > 0 ? req.waitMs : COMMAND_WAIT_MS) };
      return this.serial(async () => ({ text: await this.command(line, session) }));
    }
    if (req.kind === "tool") {
      const key = String(req.name) as ToolKey;
      if (!AUX_TOOL_KEYS.includes(key)) return { text: `${key} is not available to helper sessions.`, isError: true };
      const sessionId = typeof req.session === "string" && req.session ? req.session : undefined;
      const res = await this.callTool(key, (req.params ?? {}) as Record<string, unknown>, true, sessionId);
      return { text: res.text, isError: res.isError === true };
    }
    if (req.kind === "aux-bash") {
      const command = typeof req.command === "string" ? req.command : "";
      const sessionId = typeof req.session === "string" && req.session ? req.session : undefined;
      const s = this.sessionFor(sessionId);
      if (sessionId && !s) return { decision: "deny", reason: this.unavailable(sessionId) };
      const cwd = typeof req.cwd === "string" && req.cwd ? req.cwd : (s?.cwd ?? this.o.cwd ?? process.cwd());
      const role = typeof req.role === "string" && req.role ? req.role : "aux";
      const cfg = s?.host.cfg ?? this.cfg;
      const root = s?.host.project.root ?? null;
      const memory = s?.host.memory ?? null;
      const reason = checkAuxBash(command, { cfg, cwd, root, memory });
      if (!reason) return { decision: "allow" };
      memory?.noteAuxBlocked(role, command, reason);
      return { decision: "deny", reason: `Blocked by realctx2 aux policy: ${reason}` };
    }
    if (req.kind === "ping") return { ok: true, session: this.session?.id ?? null, sessions: [...this.sessions.keys()] };
    return null;
  }

  private failOpen(where: string, e: unknown, event?: string): Record<string, unknown> | null {
    try {
      this.session?.host.telemetry.event("agy.hook_failed", { where, error: errMsg(e) });
    } catch {
      // nothing left to do
    }
    return needsDecision(event) ? { decision: "allow" } : null;
  }

  async command(line: string, sessionId?: string): Promise<string> {
    const s = this.sessionFor(sessionId);
    if (!s) return this.unavailable(sessionId);
    return this.runIn(s, line);
  }

  /** Only hook events can establish real conversations. Explicit IDs never change focus. */
  private sessionFor(sessionId?: string): Session | null {
    return sessionId ? this.sessions.get(sessionId) ?? null : this.session;
  }

  private unavailable(sessionId?: string): string {
    return sessionId ? "The requested realctx2 conversation is not open." : "realctx2 has not started in this session yet.";
  }

  async longCommand(line: string, sessionId: string | undefined, waitMs = COMMAND_WAIT_MS): Promise<string> {
    const name = longCommand(line) ?? line.trim().split(/\s+/)[0] ?? "";
    const busy = () => {
      const r = this.long;
      return r ? `realctx2 is still running /realctx2 ${r.name} (started ${Math.max(0, Math.round((this.now().getTime() - r.startedAt) / 1000))} s ago). Run /realctx2 ${name} again when it has finished.` : null;
    };
    const s = await this.serial(async () => this.sessionFor(sessionId));
    if (!s) return this.unavailable(sessionId);
    const after = busy();
    if (after) return after;
    const abort = new AbortController();
    const done = this.runIn(s, line, abort.signal);
    const run: LongRun = { name, startedAt: this.now().getTime(), session: s, abort, done };
    this.long = run;
    void done
      .finally(() => {
        if (this.long === run) this.long = null;
      })
      .catch(() => undefined);
    const text = await raceTimeout(done, Math.max(0, waitMs - Math.min(5_000, waitMs / 4)));
    if (text !== undefined) return text;
    void done.then(
      (out) => {
        if (this.sessions.get(s.id) !== s || abort.signal.aborted) return;
        const body = out.trim() || "(no output)";
        s.adapter.notices.push(`/realctx2 ${name} finished:\n${body.length > NOTICE_CAP ? `${body.slice(0, NOTICE_CAP - 20)}\n[… cut]` : body}`);
      },
      () => undefined,
    );
    return `/realctx2 ${name} is still running in the background: it waits on the models. Hooks and tools carry on meanwhile, and its result is shown when it finishes.`;
  }

  private async runIn(s: Session, line: string, signal?: AbortSignal): Promise<string> {
    const out: string[] = [];
    const io: CommandIO = {
      hasUI: false,
      signal,
      print: (t) => void out.push(t),
      notify: (t, level) => void (level && level !== "info" ? out.push(`${level}: ${t}`) : undefined),
      confirm: async (title, message) => {
        out.push(`${title}: ${message}\nNothing was changed. Run the command again with --yes to confirm.`);
        return false;
      },
    };
    await runCommand(s.host, line, io);
    return out.join("\n\n");
  }

  // ───────────── Antigravity hooks
  private matchOwnName(toolName: string, base: string): string | null {
    if (toolName === base) return "";
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Match Antigravity (`mcp_realctx2_<tool>`, `mcp_realctx2_realctx2_<tool>`, `mcp_<plugin>_realctx2_<tool>`),
    // Claude (`mcp__...realctx2__<tool>`), and direct (`realctx2_<tool>`, `realctx2:<tool>`) prefixes.
    const m = new RegExp(`^(?:mcp_+)?(?:[A-Za-z0-9_-]*realctx2[_:./]+)+${escaped}$`).exec(toolName);
    return m ? toolName.slice(0, toolName.length - base.length) : null;
  }

  private updateToolPrefix(prefix: string): void {
    if (!prefix || prefix === this.toolPrefix) return;
    this.toolPrefix = prefix;
    for (const s of this.sessions.values()) s.host.toolPrefix = prefix;
  }

  private classifyOwn(toolName: string): { key: ToolKey | null; own: boolean } {
    const names = toolNames(this.cfg);
    for (const k of Object.keys(names) as ToolKey[]) {
      const prefix = this.matchOwnName(toolName, names[k]);
      if (prefix !== null) {
        this.updateToolPrefix(prefix);
        return { key: k, own: true };
      }
    }
    const cmdPrefix = this.matchOwnName(toolName, "command");
    if (cmdPrefix !== null) {
      this.updateToolPrefix(cmdPrefix);
      return { key: null, own: true };
    }
    return { key: null, own: false };
  }

  async hook(input: AgyHookInput): Promise<Record<string, unknown> | null> {
    const event = input.hookEventName ?? "";
    const s = await this.open(input);
    if (!s) return needsDecision(event) ? { decision: "allow" } : null;
    const { host, adapter } = s;
    const engine = host.engine;
    const mem = host.memory;
    const rel = (p: string, cwd?: string) => mem?.paths.rel(p, cwd) ?? null;

    switch (event) {
      case "SessionStart": {
        const pieces = [host.promptSection(), host.projectRules()].filter(Boolean);
        return makeInjectSteps(pieces.join("\n\n") || undefined, adapter.takeNotices());
      }

      case "PreInvocation": {
        const inv = input.invocationNum ?? 0;
        if (inv === 0) {
          const prompt = input.lastUserInput ?? "";
          host.noteInput();
          host.refreshConfig();
          s.prompts++;
          if (prompt && !prompt.trimStart().startsWith("/")) {
            const batch = await engine.onUserMessage(prompt);
            adapter.noteUser(prompt);
            await adapter.commit(batch);
          }
        }
        return makeInjectSteps(adapter.takeOutbox(), adapter.takeNotices());
      }

      case "PreToolUse": {
        const id = input.toolCall?.id ?? `step_${input.stepIdx ?? 0}`;
        const name = input.toolCall?.name ?? "";
        const args = input.toolCall?.args ?? {};
        const { own } = this.classifyOwn(name);
        const pathEvent = own || !mem ? undefined : pathEventOf(name, args, { cwd: input.cwd ?? s.cwd, rel });
        if (s.events.size > 500) s.events.clear();
        s.events.set(id, pathEvent);
        adapter.noteToolCall(id, name, args);
        const res = await engine.onToolCall({ toolCallId: id, event: pathEvent, own });
        if (!res) return { decision: "allow" };
        adapter.noteToolResult(id, name, res.block, true);
        s.events.delete(id);
        return { decision: "deny", reason: res.block };
      }

      case "PostToolUse": {
        const id = input.toolCall?.id ?? `step_${input.stepIdx ?? 0}`;
        const name = input.toolCall?.name ?? "";
        const args = input.toolCall?.args ?? {};
        const failed = Boolean(input.error);
        const { key, own } = this.classifyOwn(name);
        const deliveries = key && !failed ? s.deliveries.get(key)?.shift() : undefined;
        const hadPre = s.events.has(id);
        const pathEvent = hadPre ? s.events.get(id) : own || !mem ? undefined : pathEventOf(name, args, { cwd: input.cwd ?? s.cwd, rel });
        s.events.delete(id);
        if (!hadPre) adapter.noteToolCall(id, name, args);
        const text = failed ? (input.error ?? "") : "";
        const patch = await engine.onToolResult({ toolCallId: id, toolName: name, text, isError: failed, event: pathEvent, own, deliveries });
        adapter.noteToolResult(id, name, patch?.text ?? text, failed);
        // Antigravity's PostToolUse only supports overwriteResult (which replaces the entire tool output),
        // so path-memory blocks are queued into the outbox and injected via PostInvocation / next PreInvocation.
        if (patch?.block && !failed) adapter.outbox.push(patch.block);
        return null;
      }

      case "PostInvocation": {
        adapter.endRound();
        const batch = await engine.onTurnEnd();
        await adapter.commit(batch);
        host.telemetry.step({ session: s.id, requestTokens: await adapter.requestTokens(), consolidations: 0 });
        mem?.flushIfDue();
        return makeInjectSteps(adapter.takeOutbox(), adapter.takeNotices());
      }

      case "Stop": {
        adapter.noteStop();
        await adapter.commit(await engine.onTurnEnd());
        host.noteSettled();
        // Never emit decision: "continue" — explicitly allow the agent to finish cleanly.
        return { decision: "allow" };
      }

      default:
        return null;
    }
  }
}

/** Entry point of `bin/realctx2-agy-mcp.js`. */
export async function main(): Promise<number> {
  const server = new AgyServer({ input: process.stdin, output: process.stdout });
  await server.start();
  const stop = () => void server.close().finally(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await server.done;
  await server.close();
  return 0;
}
