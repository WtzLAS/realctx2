#!/usr/bin/env node
/*
 * realctx2 hook & command client for Antigravity (agy).
 * Forwards Antigravity lifecycle hook JSON payloads over a local Unix socket to the
 * session's AgyServer (the plugin's MCP server) and prints strict protojson output.
 * On any error or timeout it prints {"decision":"allow"} for PreToolUse/Stop (and {} for
 * other hooks) and exits 0 so Antigravity carries on.
 *
 *   realctx2-agy-hook <HookEvent>                   hook JSON on stdin
 *   realctx2-agy-hook command [--session <id>] ...  run a /realctx2 memory command
 *
 * Uses only Node built-ins for fast startup.
 */
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const TIMEOUT_MS = {
  SessionStart: 22000,
  PreInvocation: 22000,
  PreToolUse: 8000,
  PostToolUse: 12000,
  PostInvocation: 22000,
  Stop: 22000,
  command: 110000,
};

function runDir() {
  const home = process.env.REALCTX2_HOME || path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agents"), "realctx2");
  return path.join(home, "agy", "run");
}

function ancestors(pid, max) {
  const out = [];
  let cur = pid;
  for (let i = 0; i < (max || 8); i++) {
    let parent = 0;
    try {
      const stat = fs.readFileSync("/proc/" + cur + "/stat", "utf8");
      parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch (_) {
      try {
        parent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(cur)], { encoding: "utf8", timeout: 2000 }).trim());
      } catch (_e) {
        parent = 0;
      }
    }
    if (!parent || parent <= 1) break;
    out.push(parent);
    cur = parent;
  }
  return out;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function registrations() {
  const dir = runDir();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (_) {
    return [];
  }
  const out = [];
  for (const f of files) {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (reg && reg.pid && reg.socket && alive(reg.pid)) out.push(reg);
    } catch (_) {
      // file being written
    }
  }
  return out;
}

function findServer(sessionId, cwd) {
  const regs = registrations();
  if (!regs.length) return null;
  if (sessionId) {
    const exact = regs.find((r) => r.sessionId === sessionId || (Array.isArray(r.sessionIds) && r.sessionIds.includes(sessionId)));
    if (exact) return exact;
  }
  const mine = ancestors(process.pid);
  let best = null;
  for (const reg of regs) {
    for (let d = 0; d < mine.length; d++) {
      if ((reg.ancestors || []).includes(mine[d]) && (!best || d < best.depth)) {
        best = { reg, depth: d };
        break;
      }
    }
  }
  if (best) return best.reg;
  if (cwd) {
    const exactCwd = regs.filter((r) => r.cwd === cwd);
    if (exactCwd.length === 1) return exactCwd[0];
  }
  return regs.length === 1 ? regs[0] : null;
}

function ask(socket, payload, timeoutMs) {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const conn = net.createConnection(socket);
    const timer = setTimeout(() => {
      conn.destroy();
      finish(undefined);
    }, timeoutMs);
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(JSON.stringify(payload) + "\n"));
    conn.on("data", (c) => (buf += c));
    conn.on("end", () => {
      try {
        finish(JSON.parse(buf.trim() || "null"));
      } catch (_) {
        finish(undefined);
      }
    });
    conn.on("error", () => finish(undefined));
  });
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(buf));
    setTimeout(() => resolve(buf), 3000).unref();
  });
}

async function locate(sessionId, cwd, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const reg = findServer(sessionId, cwd);
    if (reg || Date.now() >= deadline) return reg;
    await new Promise((r) => setTimeout(r, 120));
  }
}

const EDIT_TOOLS = new Set(["edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file", "Edit", "MultiEdit", "Write", "NotebookEdit", "edit", "write"]);
const BASH_TOOLS = new Set(["run_command", "Bash", "bash"]);

function needsDecision(event) {
  return event === "PreToolUse" || event === "Stop";
}

function fallbackFor(event) {
  return needsDecision(event) ? '{"decision":"allow"}' : "{}";
}

function writeHookResponse(event, res) {
  if (res && typeof res === "object" && !res.error) {
    if (needsDecision(event) && (typeof res.decision !== "string" || !res.decision)) {
      process.stdout.write('{"decision":"allow"}');
      return;
    }
    process.stdout.write(JSON.stringify(res));
    return;
  }
  process.stdout.write(fallbackFor(event));
}

async function main() {
  const argv = process.argv.slice(2);
  // Aux child sessions: stay silent except enforcing aux tool/bash policy on PreToolUse
  if (process.env.REALCTX2_CHILD === "1") {
    const event = String(argv[0] || "");
    if (event !== "PreToolUse") {
      process.stdout.write(fallbackFor(event));
      return;
    }
    let input = {};
    try {
      input = JSON.parse((await readStdin()) || "{}");
    } catch (_) {
      input = {};
    }
    const tool = String((input.toolCall && input.toolCall.name) || "");
    const auxTools = process.env.REALCTX2_AUX_TOOLS || "";
    if (auxTools === "none") {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: "Blocked by realctx2 aux policy: tools are disabled for this helper role." }));
      return;
    }
    if (EDIT_TOOLS.has(tool)) {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: "Blocked by realctx2 aux policy: helper sessions cannot edit files." }));
      return;
    }
    if (!BASH_TOOLS.has(tool)) {
      process.stdout.write(fallbackFor(event));
      return;
    }
    if (auxTools === "read-only") {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: "Blocked by realctx2 aux policy: shell commands are disabled for this helper role." }));
      return;
    }
    if (!process.env.REALCTX2_PARENT_SOCKET) {
      process.stdout.write(fallbackFor(event));
      return;
    }
    const args = (input.toolCall && input.toolCall.args) || {};
    const command = typeof args.CommandLine === "string" ? args.CommandLine : typeof args.command === "string" ? args.command : "";
    const budget = Number(process.env.REALCTX2_HOOK_TIMEOUT_MS) || 0;
    const res = await ask(
      process.env.REALCTX2_PARENT_SOCKET,
      {
        kind: "aux-bash",
        command,
        cwd: input.cwd || (input.workspacePaths && input.workspacePaths[0]) || process.cwd(),
        role: process.env.REALCTX2_AUX_ROLE || "aux",
        session: process.env.REALCTX2_PARENT_SESSION || undefined,
      },
      budget || TIMEOUT_MS.PreToolUse,
    );
    if (res === undefined) {
      process.stdout.write(
        JSON.stringify({
          decision: "deny",
          reason: "Blocked by realctx2 aux policy: parent session guard is unreachable.",
        }),
      );
      return;
    }
    writeHookResponse(event, res);
    return;
  }

  const budget = Number(process.env.REALCTX2_HOOK_TIMEOUT_MS) || 0;
  if (argv[0] === "command") {
    let rest = argv.slice(1);
    let session;
    const at = rest.indexOf("--session");
    if (at >= 0) {
      session = rest[at + 1];
      rest = rest.slice(0, at).concat(rest.slice(at + 2));
    }
    const piped = (await readStdin()).trim();
    const line = rest.concat(piped ? [piped] : []).join(" ").trim();
    const reg = await locate(session, process.cwd(), 1500);
    if (!reg) {
      process.stdout.write("realctx2 is not running in this session (its MCP server was not found).\n");
      return;
    }
    const waitMs = budget || TIMEOUT_MS.command;
    const res = await ask(reg.socket, { kind: "command", line, session, waitMs }, waitMs);
    process.stdout.write((res && typeof res.text === "string" ? res.text : "realctx2 did not answer in time.") + "\n");
    return;
  }

  const event = String(argv[0] || "");
  let input = {};
  try {
    input = JSON.parse((await readStdin()) || "{}");
  } catch (_) {
    input = {};
  }
  if (!input.hookEventName && event) input.hookEventName = event;
  const cwd = input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || process.cwd();
  const reg = await locate(input.conversationId, cwd, event === "SessionStart" ? 6000 : 0);
  if (!reg) {
    process.stdout.write(fallbackFor(event));
    return;
  }
  const res = await ask(reg.socket, { kind: "hook", input }, budget || TIMEOUT_MS[event] || 5000);
  writeHookResponse(event, res);
}

main()
  .catch(() => {
    try {
      const event = String(process.argv[2] || "");
      if (event !== "command") process.stdout.write(fallbackFor(event));
    } catch (_) {
      // ignore
    }
  })
  .finally(() => process.exit(0));
