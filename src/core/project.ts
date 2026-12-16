/** Project identity and machine identity (§6.1, §7.8). */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { listFiles, readJson, writeJson } from "../util/fs.ts";
import { Git } from "../util/git.ts";
import { sha256 } from "../util/text.ts";
import { Layout } from "./config.ts";

export interface ProjectInfo {
  cwd: string;
  /** Repo root when inside git, else the working directory itself. Null outside any project. */
  root: string | null;
  git: Git | null;
  /** Null outside any project: only the Global scope is visible then. */
  projectKey: string | null;
  legacyDir: string | null;
  inGit: boolean;
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export interface KnownProject { key: string; root: string; trusted: boolean }

/** Local store metadata is the project registry. Never take a destination key
 * or a different checkout's root from a file shipped by a repository. */
export function knownProjects(layout: Layout): KnownProject[] {
  const roots: KnownProject[] = [];
  for (const key of listFiles(join(layout.home, "projects"))) {
    if (!/^[\w-]{8,64}$/.test(key)) continue;
    const meta = readJson<{ repoRootHint?: unknown; trusted?: boolean } | null>(join(layout.projectDir(key), "store.json"), null);
    if (typeof meta?.repoRootHint === "string" && isAbsolute(meta.repoRootHint)) roots.push({ key, root: meta.repoRootHint, trusted: meta.trusted !== false });
  }
  return roots.sort((a, b) => b.root.length - a.root.length);
}

export function resolveProject(cwd: string, layout?: Layout): ProjectInfo {
  const dir = real(cwd);
  const git = new Git(dir);
  const repo = git.root();
  if (!repo && (dir === real(homedir()) || dir === parse(dir).root)) {
    return { cwd: dir, root: null, git: null, projectKey: null, legacyDir: null, inGit: false };
  }
  const root = repo ? real(repo) : dir;
  // Preserve old personal store IDs after removing the checkout's store.json.
  const known = layout && knownProjects(layout).find((p) => p.root === root);
  const key = known?.key ?? sha256(`path:${root}`).slice(0, 24);
  return { cwd: dir, root, git: repo ? git : null, projectKey: key, legacyDir: Layout.legacyDir(root), inGit: !!repo };
}

export function projectConfigDir(layout: Layout, p: ProjectInfo): string | null {
  if (!p.projectKey) return null;
  const local = layout.projectDir(p.projectKey);
  return listFiles(local).includes("config.json") ? local : p.legacyDir;
}

/** This machine's id (`machine.json`), created on first use. It maps to Loro PeerIDs in `meta.peers`. */
export function machineActorId(layout: Layout): string {
  const cur = readJson<{ actorId?: string }>(layout.machineFile, {});
  if (typeof cur.actorId === "string" && cur.actorId) return cur.actorId;
  const actorId = `a-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  try {
    writeJson(layout.machineFile, { actorId, createdAt: new Date().toISOString() });
  } catch {
    // a read-only home still gets a usable (per-process) id
  }
  return actorId;
}
