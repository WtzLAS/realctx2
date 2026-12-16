#!/usr/bin/env node
/*
 * Starts realctx2's MCP server for Antigravity (agy) in memory-only mode.
 * Resolves a runnable realctx2 package (with runtime dependencies installed) from
 * REALCTX2_PACKAGE, the enclosing checkout, PLUGIN_DATA/runtime/<version>/realctx2,
 * or global node_modules.
 *
 * When installed from GitHub (`agy plugin install https://github.com/WtzLAS/realctx2`)
 * or as a standalone plugin copy, runtime dependencies (`loro-crdt`, `picomatch`) are
 * not bundled yet: firstRun() stages the package and installs its production dependencies
 * into PLUGIN_DATA (read-only PLUGIN_ROOT is never modified).
 */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

function defaultDataDir() {
  const home = process.env.REALCTX2_HOME || path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agents"), "realctx2");
  return path.join(home, "agy", "plugin-data");
}

const dataDir = process.env.PLUGIN_DATA || defaultDataDir();
const version = (() => {
  for (const p of [path.join(__dirname, "..", "plugin.json"), path.join(__dirname, "..", "..", ".antigravity-plugin", "plugin.json"), path.join(__dirname, "..", "..", "package.json")]) {
    try {
      const v = JSON.parse(fs.readFileSync(p, "utf8")).version;
      if (typeof v === "string" && v) return v;
    } catch (_) {
      // try next manifest
    }
  }
  return null;
})();

function resolvedHere() {
  try {
    return fs.realpathSync(__dirname);
  } catch (_) {
    return __dirname;
  }
}

function hasCode(dir) {
  return (
    fs.existsSync(path.join(dir, "bin", "run-entry.cjs")) &&
    (fs.existsSync(path.join(dir, "dist", "adapters", "agy", "server.js")) || fs.existsSync(path.join(dir, "src", "adapters", "agy", "server.ts")))
  );
}

function hasDep(dir, pkg) {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, "node_modules", pkg, "package.json"))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function hasDeps(dir) {
  return hasDep(dir, "loro-crdt") && hasDep(dir, "picomatch");
}

function candidates() {
  const out = [];
  if (process.env.REALCTX2_PACKAGE) out.push(process.env.REALCTX2_PACKAGE);
  const here = resolvedHere();
  out.push(path.resolve(here, "..", ".."));
  if (dataDir && version) out.push(path.join(dataDir, "runtime", version, "realctx2"));
  try {
    out.push(path.dirname(require.resolve("realctx2/package.json")));
  } catch (_) {
    // not resolvable from here
  }
  const exec = path.dirname(process.execPath);
  out.push(path.resolve(exec, "..", "lib", "node_modules", "realctx2"), path.resolve(exec, "node_modules", "realctx2"));
  for (const dir of (process.env.NODE_PATH || "").split(path.delimiter)) if (dir) out.push(path.join(dir, "realctx2"));
  return out;
}

const findRoot = () => candidates().find((dir) => hasCode(dir) && hasDeps(dir));

function localSourceRoot() {
  const enclosing = path.resolve(resolvedHere(), "..", "..");
  return hasCode(enclosing) && fs.existsSync(path.join(enclosing, "package.json")) ? enclosing : null;
}

function start(root) {
  const { entryFile, run } = require(path.join(root, "bin", "run-entry.cjs"));
  run(entryFile(root, "adapters/agy/server"), process.argv.slice(2));
}

function fail(msg) {
  process.stderr.write(`realctx2: ${msg}\n`);
  process.exit(1);
}

function firstRun() {
  const installer = path.join(__dirname, "realctx2-install.cjs");
  if (!fs.existsSync(installer)) {
    fail("cannot find the realctx2 package (dist/ or src/adapters/agy/server). Install it, or set REALCTX2_PACKAGE.");
  }
  const log = require(installer).logFile(dataDir, version);
  const srcRoot = localSourceRoot();
  process.stderr.write(`realctx2: first run: installing runtime dependencies for realctx2 ${version} into ${dataDir} (log: ${log})\n`);
  const args = [installer, dataDir, version, ...(srcRoot ? ["--source-dir", srcRoot] : [])];
  const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
  const waitMs = Math.max(5000, (Number(process.env.MCP_TIMEOUT) || 30000) - 5000);
  const timer = setTimeout(() => {
    child.unref();
    fail(`the install is still running (log: ${log}). When it is done, reconnect realctx2 or start a new session.`);
  }, waitMs);
  child.on("error", (e) => {
    clearTimeout(timer);
    fail(`cannot run the installer: ${e.message}`);
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    const root = findRoot();
    if (root) start(root);
    else fail(`the install failed (exit ${code}); see ${log}. Or install the package yourself and set REALCTX2_PACKAGE.`);
  });
}

if (require.main === module) {
  const root = findRoot();
  if (root) start(root);
  else if (dataDir && version) firstRun();
  else fail("cannot find the realctx2 package (dist/ or src/adapters/agy/server). Install it, or set REALCTX2_PACKAGE.");
}

module.exports = { hasCode, hasDeps, findRoot, localSourceRoot };
