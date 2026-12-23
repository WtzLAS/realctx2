/** `/realctx2 decisions` (§6.7.1): what the aux model decided about memories, and how to undo it. Read-only. */
import type { Host } from "../core/host.ts";
import type { CommandIO } from "../core/types.ts";
import type { DecisionRecord } from "../memory/decisions.ts";
import { describeDecision } from "../memory/resolve.ts";
import type { MemoryRuntime } from "../memory/runtime.ts";
import { parseIdLoose } from "../util/ids.ts";
import type { Parsed } from "./args.ts";
import { need } from "./memory.ts";

const SHOWN = 20;

/** The log is shared by every project on this machine: only decisions about memories visible here are listed. */
export function visibleDecisions(mem: MemoryRuntime): DecisionRecord[] {
  return mem.decisionLog.list().filter((r) => r.about.some((id) => mem.graph.get(id)));
}

export async function decisions(host: Host, io: CommandIO, p: Parsed): Promise<void> {
  const mem = need(host, io);
  if (!mem) return;
  const raw = p.positional[0];
  const id = raw ? (parseIdLoose(raw)?.id ?? raw) : null;
  const all = visibleDecisions(mem).filter((r) => !id || r.about.includes(id) || r.result === id).reverse();
  const waiting = mem.resolver.pending().length;
  const next = waiting ? `${waiting} item(s) wait for a decision: the aux model settles them when the session is idle, or now with /realctx2 maintain.` : "";
  if (!all.length) return io.print([id ? `No decisions about ${raw}.` : "The aux model has not decided anything about this project's memories yet.", next].filter(Boolean).join("\n"));
  const out = [`Decisions by the aux model, newest first (${all.length}):`];
  for (const rec of all.slice(0, SHOWN)) out.push("", ...entry(mem, rec, id !== null));
  if (all.length > SHOWN) out.push("", `(+${all.length - SHOWN} older; /realctx2 decisions <id> shows those about one memory)`);
  if (next) out.push("", next);
  io.print(out.join("\n"));
}

function entry(mem: MemoryRuntime, rec: DecisionRecord, full: boolean): string[] {
  const text = (id: string) => {
    const t = mem.graph.get(id)?.node.text.replace(/\s+/g, " ") ?? "(purged)";
    return !full && t.length > 200 ? `${t.slice(0, 199)}…` : t;
  };
  const back = rec.gone.filter((id) => {
    const n = mem.graph.get(id)?.node;
    return n?.status === "active" && !n.validTo;
  });
  const lines = [`${rec.at.slice(0, 16).replace("T", " ")} · ${describeDecision(rec)} (${rec.cause})`, `  why: ${rec.reason}`];
  for (const id of rec.gone) lines.push(`  was [m:${id}]: ${text(id)}`);
  if (rec.result) lines.push(`  now [m:${rec.result}]: ${text(rec.result)}`);
  if (rec.gone.length) lines.push(back.length === rec.gone.length ? "  undone: restored since" : `  undo: /realctx2 restore ${rec.gone.find((id) => !back.includes(id))}`);
  return lines;
}
