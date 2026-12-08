/**
 * Aux sessions in Antigravity (`agy`): an `agy -p` child process using the user's own
 * Antigravity authentication.
 *
 * The child carries `REALCTX2_CHILD=1`: realctx2's hooks stay silent (except enforcing the
 * aux bash guard on `run_command`), and its MCP server runs in aux mode, exposing only
 * `search` (quick), `recall` and `inspect`, forwarded to the parent session's engine host.
 */
import { spawn } from "node:child_process";
import { extractJson, insideAux, Limiter, pruneToSchema, renderAuxPrompt, roleSettings, type RoleSettings, validateSchema } from "../../core/aux.ts";
import type { Config } from "../../core/config.ts";
import { budgetReached, type Telemetry } from "../../core/telemetry.ts";
import type { AuxResult, AuxSessionRunner, AuxTask, ThinkingLevel } from "../../core/types.ts";
import type { MemoryRuntime } from "../../memory/runtime.ts";
import { errMsg } from "../../util/errors.ts";
import { diffGitStatusFiles, gitStatusSnapshot, runSync } from "../../util/git.ts";
import type { SpawnFn } from "../claude-code/aux.ts";

const spawnAgy: SpawnFn = (cmd, args, opts) => {
  if (opts.signal?.aborted) return Promise.resolve({ code: null, stdout: "", stderr: "aborted", timedOut: false });
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut });
    };
    const kill = () => {
      try {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
        }, 2000);
        killTimer.unref();
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      stderr += String(e.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input);
  });
};

/** `--effort` value for `agy` (`low | medium | high | xhigh | max`). */
export function agyEffortFor(level: ThinkingLevel): string | undefined {
  if (level === "off") return undefined;
  if (level === "minimal") return "low";
  return level;
}

export interface AgyAuxEnv {
  cwd(): string;
  root(): string | null;
  memory(): MemoryRuntime | null;
  parentSocket(): string | null;
  parentSession?(): string | null;
  spawn?: SpawnFn;
  version?(): string | null;
  binary?: string;
}

/** Extract the structured answer from `agy -p --output-format json` stdout. */
function parseStructuredValue(json: Record<string, unknown>): unknown {
  if (json.structured_output !== undefined && json.structured_output !== null) return json.structured_output;
  if (json.structuredOutput !== undefined && json.structuredOutput !== null) return json.structuredOutput;
  for (const key of ["result", "response", "text", "output"]) {
    const v = json[key];
    if (typeof v === "string" && v.trim()) return extractJson(v);
    if (v && typeof v === "object") return v;
  }
  return undefined;
}

export class AgyAuxRunner implements AuxSessionRunner {
  private readonly cfg: Config;
  private readonly env: AgyAuxEnv;
  private readonly telemetry?: Telemetry;
  private readonly limiter: Limiter;
  private versionCache: string | null | undefined;

  constructor(cfg: Config, env: AgyAuxEnv, telemetry?: Telemetry) {
    this.cfg = cfg;
    this.env = env;
    this.telemetry = telemetry;
    this.limiter = new Limiter(cfg.providers.aux.maxConcurrent);
  }

  version(): string | null {
    if (this.versionCache === undefined) {
      if (this.env.version) this.versionCache = this.env.version();
      else {
        const res = runSync(this.env.binary ?? "agy", ["--version"], this.env.cwd(), 5000);
        this.versionCache = res.code === 0 ? (/(\d+\.\d+\.\d+)/.exec(res.stdout)?.[1] ?? null) : null;
      }
    }
    return this.versionCache;
  }

  available(): boolean {
    return !insideAux() && this.version() !== null;
  }

  /** Command line for one `agy -p` aux session. Exposed for tests. */
  args(task: AuxTask, settings: RoleSettings, prompt: string, timeoutMs: number): { args: string[]; env: Record<string, string> } {
    const env: Record<string, string> = { REALCTX2_CHILD: "1", REALCTX2_AUX_ROLE: task.role, REALCTX2_AUX_TOOLS: settings.tools };
    const socket = this.env.parentSocket();
    if (socket) env.REALCTX2_PARENT_SOCKET = socket;
    const parentSession = this.env.parentSession?.();
    if (parentSession) env.REALCTX2_PARENT_SESSION = parentSession;
    const secs = Math.max(5, Math.ceil(timeoutMs / 1000));
    // All CLI flags precede `-p` so Go flag parsing never stops early at the prompt argument.
    const args = ["--output-format", "json", "--json-schema", JSON.stringify(task.schema), "--disable-slash-commands", "--mode", "plan", "--print-timeout", `${secs}s`];
    if (settings.model) args.push("--model", settings.model);
    const effort = agyEffortFor(settings.thinking);
    if (effort) args.push("--effort", effort);
    if (settings.tools !== "none") args.push("--sandbox");
    args.push("-p", prompt);
    return { args, env };
  }

  async run<T>(task: AuxTask<T>): Promise<AuxResult<T>> {
    const empty: AuxResult<T> = { output: null, turns: 0, toolCalls: 0, tokens: { input: 0, output: 0 }, blocked: [], changedFiles: [] };
    if (insideAux()) return { ...empty, error: "aux sessions cannot start aux sessions" };
    if (!this.available()) return { ...empty, error: "the agy CLI is not available" };
    const settings = roleSettings(this.cfg, "agy", task as AuxTask);
    const budgetKind = task.role === "reverify" && !this.cfg.reverify.countsTowardBudget ? "reverify" : "aux";
    if (budgetKind === "aux" && this.telemetry && budgetReached(this.telemetry.spentToday().aux, this.cfg.budgets.dailyAuxTokens)) {
      this.telemetry.call({ callSite: task.role, kind: "aux", latencyMs: 0, outcome: "skipped", detail: "daily budget", budget: "none" });
      return { ...empty, error: "daily aux budget exhausted" };
    }
    const started = Date.now();
    let result: AuxResult<T>;
    try {
      result = await this.limiter.run(() => this.session(task, settings), task.signal);
    } catch (e) {
      result = { ...empty, error: errMsg(e) };
    }
    this.telemetry?.call({
      callSite: task.role,
      kind: "aux",
      latencyMs: Date.now() - started,
      inputTokens: result.tokens.input,
      outputTokens: result.tokens.output,
      outcome: result.output !== null ? "ok" : task.signal?.aborted ? "aborted" : result.error === "timeout" ? "timeout" : "error",
      detail: result.error,
      budget: budgetKind,
    });
    return result;
  }

  private async session<T>(task: AuxTask<T>, settings: RoleSettings): Promise<AuxResult<T>> {
    const out: AuxResult<T> = { output: null, turns: 0, toolCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0 }, blocked: [], changedFiles: [] };
    const withTools = settings.tools !== "none";
    const prompt = renderAuxPrompt(task as AuxTask, settings, { schemaInPrompt: false });
    const system = prompt.system.replace("Answer with a single JSON object that matches the schema. No prose, no code fence.", "Return the result as structured output.");
    const cwd = this.env.root() ?? this.env.cwd();
    const before = withTools ? gitStatusSnapshot(this.env.root()) : null;
    const deadline = Date.now() + settings.timeoutMs;
    // Keep `-p` concise and stream the potentially large task data over stdin to avoid OS ARG_MAX limits.
    let instruction = system;

    for (let attempt = 0; attempt < 2 && out.output === null; attempt++) {
      const left = deadline - Date.now();
      if (left < 1000) {
        out.error = "timeout";
        break;
      }
      const { args, env } = this.args(task as AuxTask, settings, instruction, left);
      const res = await (this.env.spawn ?? spawnAgy)(this.env.binary ?? "agy", args, { input: prompt.user, env: { ...process.env, ...env }, cwd, timeoutMs: left, signal: task.signal });
      if (res.timedOut) {
        out.error = "timeout";
        break;
      }
      if (task.signal?.aborted) {
        out.error = "aborted";
        break;
      }
      let json: Record<string, unknown> | null = null;
      try {
        const lines = res.stdout.trim().split("\n").filter(Boolean);
        json = JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;
      } catch {
        out.error = `agy exited with ${res.code}: ${(res.stderr || res.stdout).trim().slice(0, 300)}`;
        break;
      }
      const usage = (json.usage ?? {}) as Record<string, number>;
      out.turns += typeof json.num_turns === "number" ? json.num_turns : typeof json.turns === "number" ? json.turns : 1;
      const inTok = (usage.input_tokens ?? usage.inputTokens ?? 0) + (usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      const outTok = usage.output_tokens ?? usage.outputTokens ?? 0;
      const cacheTok = usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0;
      out.tokens.input += inTok;
      out.tokens.output += outTok;
      out.tokens.cacheRead = (out.tokens.cacheRead ?? 0) + cacheTok;

      const value = parseStructuredValue(json);
      const problems = value === undefined || value === null ? [`no structured output (${String(json.subtype ?? json.status ?? "unknown")})`] : validateSchema(value, task.schema);
      if (!problems.length) {
        out.output = pruneToSchema(value, task.schema) as T;
        out.error = undefined;
        break;
      }
      out.error = `invalid output: ${problems.join("; ")}`;
      if (json.is_error === true) break;
      instruction = `${system}\n\nYour previous answer did not match the required schema (${problems.join("; ")}). Return a corrected result.`;
    }
    if (before) {
      const after = gitStatusSnapshot(this.env.root());
      if (after) {
        out.changedFiles = diffGitStatusFiles(before, after);
        if (out.changedFiles.length) this.env.memory()?.noteAuxChanges(task.role, out.changedFiles);
      }
    }
    if (out.output === null && !out.error) out.error = "no valid result";
    return out;
  }
}
