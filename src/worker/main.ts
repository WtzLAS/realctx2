/**
 * The model-free worker (§6.6.8): a detached Node process started at session end, by
 * `/realctx2 maintain`, or directly. It makes no model calls: aux
 * sessions and the decision model belong to the harness's own model access. The embedding
 * endpoints are the user's own, so embedding backlogs are fair game.
 *
 *   realctx2-worker --cwd <dir> [--project <key>] [--trusted] [--hook <name>]
 */
import { existsSync, realpathSync } from "node:fs";
import { Layout, loadConfig } from "../core/config.ts";
import { knownProjects, projectConfigDir, resolveProject } from "../core/project.ts";
import { Telemetry } from "../core/telemetry.ts";
import type { DecisionClient } from "../core/types.ts";
import { MemoryRuntime } from "../memory/runtime.ts";
import { createEmbeddingClients } from "../providers/embedding.ts";
import { errMsg } from "../util/errors.ts";
import { tryLock } from "../util/fs.ts";

export interface WorkerOptions {
  cwd: string;
  project?: string;
  trusted?: boolean;
  hook?: string;
  layout?: Layout;
  /** Embedding work is skipped when false (tests, hooks). */
  embed?: boolean;
}

export interface WorkerReport {
  ran: boolean;
  reason?: string;
  flushed?: number;
  compacted?: string[];
  reconciled?: { moved: number; deleted: number };
  hygiene?: Array<{ scope: string; dormant: number; archived: number; folded: number }>;
  droppedSessions?: string[];
  embedded?: number;
  maintainedRoots?: string[];
}

const NO_DECISIONS: DecisionClient = { decide: async () => ({}), available: () => false, calibrated: () => false };

export function parseWorkerArgs(argv: string[]): WorkerOptions {
  const o: WorkerOptions = { cwd: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cwd" && argv[i + 1]) o.cwd = argv[++i]!;
    else if (a === "--project" && argv[i + 1]) o.project = argv[++i]!;
    else if (a === "--hook" && argv[i + 1]) o.hook = argv[++i]!;
    else if (a === "--trusted") o.trusted = true;
  }
  return o;
}

export async function runWorker(o: WorkerOptions): Promise<WorkerReport> {
  const layout = o.layout ?? new Layout();
  if (o.hook) return { ran: false, reason: "legacy Git hooks are no longer needed" };
  const report = await runOne(o, layout, false);
  if (report.ran && o.trusted) {
    // One worker lock per project, never nested. Do not prune another session's
    // turn index or run Git against a moved or symlinked checkout.
    for (const peer of knownProjects(layout)) {
      if (!peer.trusted || peer.key === report.key) continue;
      try {
        if (realpathSync(peer.root) !== peer.root) continue;
        const other = await runOne({ ...o, cwd: peer.root, project: peer.key }, layout, true);
        if (other.ran) (report.maintainedRoots ??= []).push(peer.root);
      } catch (e) {
        new Telemetry(layout, false).event("worker.project_failed", { key: peer.key, error: errMsg(e) });
      }
    }
  }
  delete report.key;
  return report;
}

async function runOne(o: WorkerOptions, layout: Layout, projectOnly: boolean): Promise<WorkerReport & { key?: string }> {
  const project = resolveProject(o.cwd, layout);
  if (o.project && project.projectKey !== o.project) return { ran: false, reason: "the directory is not the project the worker was started for" };
  const trusted = o.trusted === true;
  const cfg = loadConfig(layout, projectConfigDir(layout, project), trusted).config;
  // one worker per project: a second one exits (§11)
  const lock = tryLock(layout.lockFile(`worker-${project.projectKey ?? "global"}`), 15 * 60_000);
  if (!lock) return { ran: false, reason: "another worker is running for this project" };
  const telemetry = new Telemetry(layout, cfg.privacy.telemetryContent);
  const emb = o.embed === false ? { late: null, dense: null } : createEmbeddingClients(cfg.providers.embedding, { telemetry });
  let mem: MemoryRuntime | null = null;
  const report: WorkerReport & { key?: string } = { ran: true, key: project.projectKey ?? undefined };
  try {
    mem = new MemoryRuntime({ layout, cfg, cwd: o.cwd, trusted, decision: NO_DECISIONS, aux: null, late: emb.late, dense: emb.dense, telemetry, harness: "worker", project, projectOnly });
    const res = mem.maintainModelFree();
    report.flushed = res.flushed;
    report.compacted = res.compacted;
    report.reconciled = res.reconcile ? { moved: res.reconcile.moved.length, deleted: res.reconcile.deleted.length } : undefined;
    report.hygiene = res.hygiene.map((h) => ({ scope: h.scope, dormant: h.dormant.length, archived: h.archived.length, folded: h.folded }));
    if (!projectOnly) report.droppedSessions = mem.dropGoneSessions(existsSync);
    if (emb.late || emb.dense) {
      try {
        report.embedded = (await mem.warm(AbortSignal.timeout(5 * 60_000))).embedded;
      } catch (e) {
        telemetry.event("worker.embed_failed", { error: errMsg(e) });
      }
    }
    telemetry.rotate(30);
    telemetry.event("worker.done", { project: project.projectKey, ...report, hygiene: undefined });
    return report;
  } catch (e) {
    telemetry.event("worker.failed", { error: errMsg(e) });
    return { ran: false, reason: errMsg(e) };
  } finally {
    try {
      mem?.shutdown();
    } catch {
      // closing must not throw
    }
    lock.release();
  }
}

/** Entry point of `bin/realctx2-worker.js`. Never prints unless asked: it runs detached. */
export async function main(argv: string[]): Promise<number> {
  const report = await runWorker(parseWorkerArgs(argv));
  if (argv.includes("--print")) process.stdout.write(`${JSON.stringify(report)}\n`);
  return report.ran ? 0 : 1;
}
