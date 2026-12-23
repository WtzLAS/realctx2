/** `/realctx2 maintain | compact | uninstall` (§10, §7.11). */
import { restoreClaudeSettings } from "../adapters/claude-code/settings.ts";
import type { Host } from "../core/host.ts";
import type { CommandIO, ScopeName } from "../core/types.ts";
import { describeDecision } from "../memory/resolve.ts";
import { errMsg } from "../util/errors.ts";
import { type Parsed, num } from "./args.ts";

const SCOPES: ScopeName[] = ["global", "project"];

function scopesArg(host: Host, p: Parsed): ScopeName[] | null {
  const mem = host.memory!;
  const arg = p.positional[0];
  if (!arg) return mem.graph.visible();
  if (!SCOPES.includes(arg as ScopeName)) return null;
  return mem.graph.has(arg as ScopeName) ? [arg as ScopeName] : [];
}

export async function maintain(host: Host, io: CommandIO, p: Parsed): Promise<void> {
  const mem = host.memory;
  if (!mem) return io.print("Memory is unavailable.");
  const scopes = scopesArg(host, p);
  if (!scopes) return io.print("Usage: /realctx2 maintain [global|project]");
  io.notify("Running maintenance…", "info");
  const lines: string[] = [];
  // model-free part: what the detached worker does at session end
  const free = mem.maintainModelFree({ inSession: true });
  if (free.reconcile) lines.push(`Paths: ${free.reconcile.checked} checked, ${free.reconcile.moved.length} moved, ${free.reconcile.deleted.length} deleted.`);
  for (const h of free.hygiene) lines.push(`${h.scope}: folded ${h.folded} strength log(s), promoted ${h.promoted.length}, demoted ${h.demoted.length}${h.forgettingRan ? `, forgetting pass: ${h.dormant.length} dormant, ${h.archived.length} archived (threshold ${h.threshold.toFixed(2)})` : ""}${h.lowValue.length ? `, ${h.lowValue.length} low-value` : ""}.`);
  if (free.compacted.length) lines.push(`Compacted: ${free.compacted.join(", ")}.`);
  // model-dependent part: harvest, re-verification, fusion and strategy attempts
  const res = await host.maintain({ force: true, scopes, signal: io.signal });
  if (res.harvested) lines.push(`Harvested ${res.harvested} knowledge item(s) from consolidated work.`);
  const idle = res.idle;
  if (idle) {
    if (idle.embedded) lines.push(`Embedded ${idle.embedded} item(s).`);
    if (idle.reverify && idle.reverify.files) lines.push(`Re-verified ${idle.reverify.files} file(s): ${idle.reverify.changed.length} updated, ${idle.reverify.obsolete.length} retired.`);
    for (const rec of idle.decided) lines.push(`Decided: ${describeDecision(rec)} (${rec.cause}). ${rec.reason}`);
    if (idle.decided.length) lines.push("Undo a decision with /realctx2 restore <id>; /realctx2 decisions lists them.");
    if (idle.resliced) lines.push(`Re-sliced ${idle.resliced} changed imported file(s).`);
    for (const pass of idle.passes) {
      const committed = pass.attempts.filter((a) => a.committed).length;
      lines.push(`${pass.scope}: fused ${pass.fusion.fused.length} of ${pass.fusion.clusters} cluster(s), ${pass.attempts.length} strategy attempt(s), ${committed} committed${pass.stopped ? ` (stopped: ${pass.stopped})` : ""}.`);
    }
    if (!idle.passes.length) lines.push("No strategy pass ran (scopes are locked by another process, read-only, or the aux model is unavailable).");
  }
  mem.graph.flush({ scopes, keepPurges: true });
  io.print(lines.join("\n") || "Nothing to do.");
}

export async function compact(host: Host, io: CommandIO, p: Parsed): Promise<void> {
  const mem = host.memory;
  if (!mem) return io.print("Memory is unavailable.");
  const scopes = scopesArg(host, p);
  if (!scopes) return io.print("Usage: /realctx2 compact [global|project]");
  const lines: string[] = [];
  for (const scope of scopes) {
    const store = mem.graph.handle(scope).store;
    const before = store.stats();
    if (store.pendingPurge.size) {
      lines.push(`${scope}: a purge is pending; the store is compacted when this session ends.`);
      continue;
    }
    try {
      const flushed = store.flush({ force: true });
      // A large update can already have compacted the store or failed its size checks.
      const r = flushed.kind === "snapshot" ? flushed : flushed.kind === "deferred" ? null : store.compact({ reason: "manual" });
      const after = store.stats();
      if (r?.kind === "snapshot") {
        mem.graph.syncIndex(scope);
        lines.push(`${scope}: ${before.updates} update file(s) and ${before.snapshots} snapshot(s) → ${after.updates} and ${after.snapshots} (${num(before.updateBytes + before.snapshotBytes)} → ${num(after.updateBytes + after.snapshotBytes)} bytes).`);
      } else if (store.problems.length) lines.push(`${scope}: not compacted: ${store.problems.at(-1)!.problem}`);
      else lines.push(`${scope}: nothing to compact${store.readOnly ? " (read-only)" : ""}.`);
    } catch (e) {
      lines.push(`${scope}: compaction failed: ${errMsg(e)}`);
    }
  }
  io.print(lines.join("\n") || "No stores.");
}


export async function uninstall(host: Host, io: CommandIO): Promise<void> {
  const res = restoreClaudeSettings(host.layout);
  if (res.nothing) return io.print("realctx2 changed no Claude Code settings on this machine. Memory stores are left in place.");
  io.print([res.restored.length ? `Restored Claude Code settings:\n${res.restored.map((r) => `  ${r}`).join("\n")}` : "Claude Code settings already match what they were before realctx2.", `Memory stores are left in place (${host.layout.home}). Remove the plugin with /plugin, and the pi package from settings.json.`].join("\n"));
}
