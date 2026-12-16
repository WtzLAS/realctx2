/** Resolve local project stores without ever interpreting one root's path IDs in another. */
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { knownProjects, type KnownProject } from "../core/project.ts";
import type { ScopedNode } from "../core/types.ts";
import { errMsg } from "../util/errors.ts";
import { estimateTokens, extractPathTokens } from "../util/text.ts";
import type { GateDecision, PathBlock, PathDelivery, PathEvent } from "./delivery.ts";
import { isGlob } from "./paths.ts";
import type { MemoryRuntime } from "./runtime.ts";

function contains(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Paths crossing adapter boundaries are relative for the current project, absolute
 * for any other project. Resolve symlinks before choosing the deepest owner. */
function canonical(file: string): string {
  let parent = file;
  for (;;) {
    try { return resolve(realpathSync(parent), relative(parent, file)); } catch {
      const up = resolve(parent, "..");
      if (up === parent) return file;
      parent = up;
    }
  }
}

export class ProjectDirectory {
  private readonly current: MemoryRuntime;
  private readonly open: (project: KnownProject) => MemoryRuntime;
  private readonly enabled: boolean;
  private readonly peers = new Map<string, MemoryRuntime>();
  private roots: KnownProject[] = [];

  constructor(current: MemoryRuntime, enabled: boolean, open: (project: KnownProject) => MemoryRuntime) {
    this.current = current;
    this.open = open;
    this.enabled = enabled;
    this.refresh();
  }

  refresh(): void {
    if (!this.enabled) return;
    this.roots = knownProjects(this.current.layout).filter((p) => p.trusted && p.key !== this.current.project.projectKey && p.root !== this.current.project.root);
  }

  knownRoots(): string[] {
    this.refresh();
    return this.roots.map((p) => p.root);
  }

  private peer(p: KnownProject): MemoryRuntime | null {
    const existing = this.peers.get(p.root);
    if (existing) return existing.graph.has("project") ? existing : null;
    try {
      const mem = this.open(p);
      if (!mem.graph.has("project")) {
        mem.shutdown();
        return null;
      }
      this.peers.set(p.root, mem);
      return mem;
    } catch (e) {
      this.current.telemetry?.event("project.open_failed", { root: p.root, error: errMsg(e) });
      return null;
    }
  }

  *others(): Iterable<MemoryRuntime> {
    for (const p of this.roots) {
      const other = this.peer(p);
      if (other) yield other;
    }
  }

  at(root?: string): MemoryRuntime | null {
    if (!root || root === "." || root === this.current.project.root) return this.current;
    const name = canonical(resolve(this.current.project.cwd, root));
    if (name === this.current.project.root) return this.current;
    const p = this.roots.find((r) => r.root === name);
    return p ? this.peer(p) : null;
  }

  /** Bare IDs must be unique. A duplicate across roots must never update the wrong store. */
  find(id: string, root?: string): { memory: MemoryRuntime; ref: ScopedNode } | null {
    if (!root || !this.at(root)) this.refresh();
    let result: { memory: MemoryRuntime; ref: ScopedNode } | null = null;
    const check = (memory: MemoryRuntime | null) => {
      const ref = memory?.graph.get(id);
      if (!ref || !memory) return;
      if (result) throw new Error(`Ambiguous memory ${id}; specify project_root.`);
      result = { memory, ref: this.tag(memory, ref) };
    };
    check(this.at(root));
    if (!root) for (const other of this.others()) check(other);
    return result;
  }

  tag(memory: MemoryRuntime, ref: ScopedNode): ScopedNode {
    return memory === this.current ? ref : { ...ref, projectRoot: memory.project.root! };
  }

  path(raw: string, cwd = this.current.project.cwd): { memory: MemoryRuntime; rel: string } | null {
    const clean = raw.replace(/^@/, "").trim();
    if (!clean) return null;
    const abs = canonical(resolve(cwd, clean));
    const root = this.current.project.root;
    const local = root && contains(root, abs);
    const foreign = this.roots.find((p) => (!local || p.root.length > root!.length) && contains(p.root, abs));
    const memory = foreign ? this.peer(foreign) : local ? this.current : null;
    const rel = memory?.paths.rel(abs);
    return memory && rel != null ? { memory, rel } : null;
  }

  eventPath(raw: string, cwd?: string): string | null {
    const dest = this.path(raw, cwd);
    if (!dest) return null;
    return dest.memory === this.current ? dest.rel : dest.memory.paths.abs(dest.rel);
  }

  eventPathExists(path: string): boolean {
    if (!isAbsolute(path)) return this.current.paths.exists(path);
    const dest = this.path(path);
    return !!dest && dest.memory.paths.exists(dest.rel);
  }

  mentions(tokens: string[]): string[] {
    const local = this.current.paths.resolveMentions(tokens);
    const out = new Set<string>();
    for (const token of tokens) {
      if (!isAbsolute(token) && !token.startsWith("../")) continue;
      const dest = this.path(token);
      if (dest && dest.memory !== this.current && dest.memory.paths.exists(dest.rel)) out.add(dest.memory.paths.abs(dest.rel));
    }
    for (const rel of local) out.add(this.eventPath(rel, this.current.project.root ?? undefined) ?? rel);
    return [...out];
  }

  /** Paths from the agent are relative to its working directory unless it explicitly
   * selects a root. Never split a single fact or silently drop a foreign anchor. */
  destination(paths: string[], root?: string): { memory: MemoryRuntime; paths: string[] } {
    const selected = this.at(root);
    if (!selected || (root && !selected.project.root)) throw new Error(`Unknown project root: ${root}`);
    let owner = root ? selected : null;
    const specs: string[] = [];
    for (const raw of paths) {
      const [file, ...suffix] = raw.split("#");
      const dest = this.path(file!, root ? selected.project.root! : undefined);
      if (!dest) throw new Error(`Path is outside known project roots: ${raw}`);
      if (owner && dest.memory !== owner) throw new Error("Use one project root per memory.");
      owner = dest.memory;
      const path = dest.rel || ".";
      const spec = isGlob(path) ? path : join(owner.project.root!, path) + (file!.endsWith("/") ? "/" : "");
      specs.push([spec, ...suffix].join("#"));
    }
    return { memory: owner ?? this.current, paths: specs };
  }

  /** Automatic harvest may mention another repository. Only route when unambiguous. */
  harvestTarget(text: string, artifacts: string[]): MemoryRuntime | null {
    const owners = new Set<MemoryRuntime>();
    for (const token of [...artifacts, ...extractPathTokens(text)]) {
      if (!isAbsolute(token)) continue;
      const dest = this.path(token);
      if (dest) owners.add(dest.memory);
    }
    const [only] = owners;
    return owners.size === 1 && only !== this.current ? only! : null;
  }

  events(event: PathEvent): Array<[MemoryRuntime, PathEvent]> {
    const groups = new Map<MemoryRuntime, string[]>();
    if (!event.paths.length || event.action === "command") groups.set(this.current, []);
    for (const path of event.paths) {
      const dest = isAbsolute(path) ? this.path(path) : { memory: this.current, rel: path };
      if (!dest) continue;
      const paths = groups.get(dest.memory) ?? [];
      paths.push(dest.rel);
      groups.set(dest.memory, paths);
    }
    return [...groups].map(([mem, paths]) => [mem, { ...event, paths }]);
  }

  block(event: PathEvent, ctx: Parameters<PathDelivery["block"]>[1]): PathBlock | null {
    const parts: string[] = [];
    const result: PathBlock = { text: "", shown: [], omitted: 0, tokens: 0 };
    for (const [mem, ev] of this.events(event)) {
      const prefix = mem === this.current ? "" : `Project: ${mem.project.root}\n`;
      const left = Math.min(this.current.cfg.paths.perResultTokens, ctx.turnTokensLeft) - result.tokens - estimateTokens(prefix);
      if (left <= 0) break;
      const block = mem.delivery.block(ev, { ...ctx, turnTokensLeft: left });
      if (!block) continue;
      parts.push(prefix + block.text);
      result.shown.push(...block.shown.map((s) => ({ ...s, ref: this.tag(mem, s.ref) })));
      result.tokens += block.tokens + estimateTokens(prefix);
      result.omitted += block.omitted;
    }
    result.text = parts.join("\n");
    return parts.length ? result : null;
  }

  gate(event: PathEvent, ctx: Parameters<PathDelivery["gate"]>[1]): GateDecision | null {
    const reasons: string[] = [];
    const refs: ScopedNode[] = [];
    for (const [mem, ev] of this.events(event)) {
      const decision = mem.delivery.gate(ev, ctx);
      if (!decision) continue;
      reasons.push(mem === this.current ? decision.reason : `Project: ${mem.project.root}\n${decision.reason}`);
      refs.push(...decision.refs.map((r) => this.tag(mem, r)));
    }
    return reasons.length ? { reason: reasons.join("\n"), refs } : null;
  }

  flush(): void {
    for (const mem of this.peers.values()) mem.flushIfDue();
  }

  close(): void {
    for (const mem of this.peers.values()) mem.shutdown();
    this.peers.clear();
  }
}
