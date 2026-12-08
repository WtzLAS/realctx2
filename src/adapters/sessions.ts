/**
 * Earlier sessions of a project (§5.6), whichever harness recorded them: pi session files,
 * Claude Code transcripts, and Antigravity transcripts on one machine share memory and the
 * turn index, so `recall` in one harness can open a turn or consolidation from another.
 */
import type { Layout } from "../core/config.ts";
import type { EntryView, SessionRecord } from "../core/types.ts";
import type { SessionEntry } from "../memory/runtime.ts";
import { AgyAdapter } from "./agy/adapter.ts";
import { AgyTranscriptReader } from "./agy/transcript.ts";
import { ClaudeAdapter } from "./claude-code/adapter.ts";
import { SessionLog } from "./claude-code/state.ts";
import { TranscriptReader } from "./claude-code/transcript.ts";
import { loadPiSession } from "./pi/session-file.ts";

export async function loadAnySession(layout: Layout, session: SessionEntry): Promise<{ entries: EntryView[]; records: SessionRecord[] } | null> {
  if (session.harness === "claude-code") {
    if (!session.file) return null;
    const log = new SessionLog(layout, session.id).load();
    const adapter = new ClaudeAdapter(log, {
      reader: new TranscriptReader(),
      aux: () => {
        throw new Error("no aux sessions for an archived session");
      },
      now: () => new Date(),
    });
    adapter.transcriptPath = session.file;
    const entries = await adapter.archiveEntries();
    return entries.length || log.records.length ? { entries, records: log.records } : null;
  }
  if (session.harness === "agy") {
    if (!session.file) return null;
    const log = new SessionLog(layout, session.id).load();
    const adapter = new AgyAdapter(log, {
      reader: new AgyTranscriptReader(),
      aux: () => {
        throw new Error("no aux sessions for an archived session");
      },
      now: () => new Date(),
    });
    adapter.transcriptPath = session.file;
    const entries = await adapter.archiveEntries();
    return entries.length || log.records.length ? { entries, records: log.records } : null;
  }
  return loadPiSession(session);
}
