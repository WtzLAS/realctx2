/** One-way migration. Repository files are untrusted input, never a write destination. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Layout } from "../core/config.ts";
import { readJson, withLockSync, writeFileAtomic, writeJson } from "../util/fs.ts";
import { sha256 } from "../util/text.ts";
import { applyStateDiff } from "./recover.ts";
import { ScopeDoc } from "./schema.ts";
import { ScopeStore } from "./store.ts";

/** Refuse links, unfamiliar files and orphan snapshots. Never recursively remove a checkout directory. */
function inventory(dir: string, limits: ScopeStore["opts"]["cfg"]["storage"]): Map<string, string> {
  if (realpathSync(dir) !== resolve(dir)) throw new Error("linked legacy store");
  const files = new Map<string, string>();
  const scan = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const file = join(rel, name);
      const abs = join(dir, file);
      const stat = lstatSync(abs);
      if (!rel && ["updates", "snapshots"].includes(name) && stat.isDirectory()) {
        scan(name);
        continue;
      }
      const known = !rel ? ["store.json", "config.json", "README.md", ".gitattributes"].includes(name)
        : name.endsWith(".loro") || (rel === "snapshots" && name.endsWith(".json"));
      if (!stat.isFile() || !known) throw new Error(`unexpected legacy file: ${file}`);
      const max = rel === "updates" ? limits.maxUpdateBytes : rel === "snapshots" ? limits.maxSnapshotBytes : 5_000_000;
      if (stat.size > max) throw new Error(`oversized legacy file: ${file}`);
      if (rel === "snapshots" && !existsSync(join(dir, rel, name.replace(/\.(json|loro)$/, name.endsWith(".json") ? ".loro" : ".json")))) throw new Error(`incomplete snapshot: ${file}`);
      files.set(file, sha256(readFileSync(abs)));
    }
  };
  scan("");
  return files;
}

function check(store: ScopeStore): void {
  store.sd.allNodes();
  if (store.unloaded || store.problems.length || !store.sd.writable() || store.sd.invalid.length || store.strandedFiles().length) {
    throw new Error(store.unloadedReason || store.problems[0]?.problem || "unreadable or incompatible store");
  }
}

/** Merge unrelated Loro histories by state, remapping anchors and retaining evidence.
 * The receipt and imported data are one update. A checkout of the same Git tree
 * must not replay counters or resurrect a memory the user has since removed. */
export function migrateProject(layout: Layout, target: ScopeStore, dir: string): void {
  if (target.readOnly || target.unloaded || !existsSync(dir) || resolve(dir) === resolve(target.dir)) return;
  withLockSync(layout.lockFile(`migrate-${target.storeId}`), () => {
    if (!existsSync(dir)) return;
    const files = inventory(dir, target.opts.cfg.storage);
    const meta = readJson<{ format: number; scope: string } | null>(join(dir, "store.json"), null);
    const configOnly = files.size === 1 && files.has("config.json");
    if (!configOnly && (meta?.format !== 2 || meta.scope !== "project-shared")) throw new Error("unrecognized legacy store");
    const config = join(target.dir, "config.json");
    if (files.has("config.json")) {
      if (existsSync(config) && sha256(readFileSync(config)) !== files.get("config.json")) throw new Error("local and repository project settings differ");
      if (!existsSync(config)) writeFileAtomic(config, readFileSync(join(dir, "config.json")), 0o600);
    }
    target.refresh();
    check(target);
    const source = new ScopeStore({ ...target.opts, dir, readOnly: true, peersFile: undefined, stateFile: undefined,
      journalFile: join(target.dir, "pending-shared.loro"), storeId: `legacy-${target.storeId}` }).open();
    try {
      check(source);
      const digest = sha256(JSON.stringify([...files]));
      const receipt = `local-project:${source.versionKey()}`;
      const backup = join(layout.backupsDir, "legacy", target.storeId, digest);
      for (const [file, hash] of files) {
        const dst = join(backup, file);
        if (!existsSync(dst)) writeFileAtomic(dst, readFileSync(join(dir, file)), 0o600);
        if (sha256(readFileSync(dst)) !== hash) throw new Error(`backup verification failed: ${file}`);
      }
      const importing = !target.sd.meta().migrations.includes(receipt);
      if (importing) {
        // Fail closed on a collision instead of replacing a local memory or redirecting its edges.
        for (const node of source.sd.allNodes()) {
          const local = target.sd.getNode(node.id);
          if (local && (local.contentHash !== node.contentHash || local.createdAt !== node.createdAt)) throw new Error(`memory ID collision: ${node.id}`);
        }
        const staged = new ScopeDoc(target.sd.doc.fork());
        staged.runMigration(receipt, () => {
          const report = applyStateDiff(ScopeDoc.create({ scope: "project" }), source.sd, staged, { additiveOnly: true });
          if (report.skipped) throw new Error("migration skipped memories");
        });
        staged.commit("import legacy project");
        target.sd.replace(staged.doc);
        target.sd.dirty = "substantive";
        const result = target.flush({ force: true, keepPurges: true });
        if (!result.file || result.kind === "deferred") throw new Error("could not persist migrated store");
      }
      // Re-open *disk*, not the live CRDT or its pending journal, before removing any inputs.
      const disk = new ScopeStore({ ...target.opts, readOnly: true, journalFile: join(backup, "no-journal"), stateFile: undefined, peersFile: undefined }).open();
      try {
        check(disk);
        if (!disk.sd.meta().migrations.includes(receipt)) throw new Error("migration receipt missing from disk");
        if (importing) for (const node of source.sd.allNodes()) {
          const saved = disk.sd.getNode(node.id);
          if (!saved || saved.text !== node.text || saved.contentHash !== node.contentHash) throw new Error(`memory verification failed: ${node.id}`);
        }
      } finally { disk.close(); }
      if (sha256(JSON.stringify([...inventory(dir, target.opts.cfg.storage)])) !== digest) throw new Error("legacy store changed during migration");
      for (const [file, hash] of files) {
        const path = join(dir, file);
        if (!lstatSync(path).isFile() || sha256(readFileSync(path)) !== hash) throw new Error(`legacy file changed: ${file}`);
        unlinkSync(path);
      }
      for (const sub of ["updates", "snapshots"]) if (existsSync(join(dir, sub))) rmdirSync(join(dir, sub));
      rmdirSync(dir);
    } finally { source.close(); }
  }, { timeoutMs: 5000 });
}

/** Adopt existing local personal stores in place; the key also owns session history and indexes. */
export function localizeProject(layout: Layout, store: ScopeStore, root: string, legacy: string | null, trusted: boolean): void {
  if (store.readOnly || store.unloaded) return;
  const file = join(store.dir, "store.json");
  const meta = readJson<Record<string, unknown> | null>(file, null);
  if (!meta || meta.format !== 2) return;
  if (meta.scope !== "project" || !meta.repoRootHint || (trusted && meta.trusted !== true)) {
    writeJson(file, { ...meta, scope: "project", repoRootHint: root, ...(trusted ? { trusted: true } : {}) });
  }
  if (trusted && legacy && dirname(dirname(legacy)) === root) migrateProject(layout, store, legacy);
}
