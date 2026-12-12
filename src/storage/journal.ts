import { randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, listFiles, readJson, removeFile, writeFileAtomic } from "../util/fs.ts";

export interface JournalEntry {
  file: string;
  counters: boolean;
  deltas: number;
}

/** One immutable generation per commit. A reader flushing generation A can never unlink
 * generation B, even if its writer commits between the reader's import and cleanup. */
export class PendingJournal {
  private readonly dir: string;
  private own: string | null = null;
  private imported = new Set<string>();
  private importedDeltas = 0;

  private readonly base: string;

  constructor(base: string) {
    this.base = base;
    this.dir = `${base}.d`;
  }

  get path(): string | null {
    return this.own ?? this.imported.values().next().value ?? null;
  }

  private generation(counters: boolean, deltas: number): string {
    return join(this.dir, `${randomUUID()}.${counters ? "counters" : "substantive"}.${deltas}.loro`);
  }

  entries(readOnly: boolean): JournalEntry[] {
    const out: JournalEntry[] = [];
    // Claim the legacy singleton before reading it. Never later delete a reusable path.
    if (existsSync(this.base)) {
      const note = readJson<{ kind?: string; deltas?: number } | null>(`${this.base}.json`, null);
      const counters = note?.kind === "counters";
      const deltas = Math.max(0, Math.trunc(Number(note?.deltas) || 0));
      if (readOnly) out.push({ file: this.base, counters, deltas });
      else {
        ensureDir(this.dir);
        try {
          renameSync(this.base, this.generation(counters, deltas));
          removeFile(`${this.base}.json`);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
    }
    for (const name of listFiles(this.dir, ".loro")) {
      const match = /\.(counters|substantive)\.(\d+)\.loro$/.exec(name);
      out.push({ file: join(this.dir, name), counters: match?.[1] === "counters", deltas: Number(match?.[2] ?? 0) });
    }
    return out;
  }

  track(entry: JournalEntry): void {
    this.imported.add(entry.file);
    this.importedDeltas += entry.deltas;
  }

  write(bytes: Uint8Array, counters: boolean, totalDeltas: number): string {
    // Each generation carries a complete update (Loro deduplicates operations), but only
    // counts this writer's counter deltas towards the automatic flush threshold.
    const deltas = Math.max(0, totalDeltas - this.importedDeltas);
    if (counters && !deltas && !this.own && this.path && existsSync(this.path)) return this.path;
    const file = this.generation(counters, deltas);
    writeFileAtomic(file, bytes, 0o600);
    if (this.own) removeFile(this.own);
    this.own = file;
    return file;
  }

  flushed(): void {
    if (this.own) removeFile(this.own);
    for (const file of this.imported) removeFile(file);
    this.own = null;
    this.imported.clear();
    this.importedDeltas = 0;
  }
}
