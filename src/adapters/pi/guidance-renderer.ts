/**
 * How realctx2's guidance messages (`realctx2.guidance`) look in pi's TUI: a box like those of its tools,
 * drawn with the same rows (./tool-renderers.ts). Display-only: the model still receives the message text
 * unchanged. The parser follows `renderGuidance`, `renderLateCards`, `renderReminder` and
 * `renderDriftReminder` (src/context/render.ts), the cards of src/memory/cards.ts and the path notes of
 * src/memory/delivery.ts; text it does not recognize is shown as is.
 */
import { basename } from "node:path";
import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box } from "@earendil-works/pi-tui";
import { cleanLines, type Row, Rows } from "./rows.ts";
import { alsoHidden, CARD_META, count, type Hit, HITS, hitRows, intentChange, memories, para, passage, quoted, type View, view } from "./tool-renderers.ts";

export interface ParsedGuidance {
  kind: "intent" | "cards" | "reminder" | "drift" | "note";
  drift?: string;
  emptyReminder?: string;
  closed: Array<{ label: string; outcome: string }>;
  now?: { label: string; inside?: string };
  backTo?: string;
  cardsFor?: string;
  why?: string;
  done?: string;
  giveUp?: string;
  /** `[m:…]` cards in the body. */
  memories: number;
  /** Headers of `[paths]` blocks (without the prefix). */
  paths: string[];
  /** Everything after the intent lines: cards, path notes, unrecognized text. */
  body: string[];
}

const CLOSED = /I finished "(.*?)": (succeeded|failed|set aside)\./g;
const NOW = /^I'm now working on "(.*)"(?: \(inside: (.*)\))?\.$/;
const BACK = /^I'm back to "(.*?)"\.(?: Done when: (.*))?$/;
const STILL = /^Still working on "(.*?)"(?: \(inside: (.*?)\))?\. Done when: (.*?)(?: Give up when: (.*?))?(?: Update with `[^`]+` if finished or shifting\.)?$/;
const EMPTY_REM = /^No active intent on the stack after \d+ rounds\..*$/;
const DRIFT = /^Drift check: (.*)$/;
const CARDS_FOR = /^Memory that may help with "(.*)":$/;

export function parseGuidance(content: string): ParsedGuidance {
  const lines = content.split("\n");
  const g: ParsedGuidance = { kind: "note", closed: [], memories: 0, paths: [], body: [] };
  let i = 0;
  if (lines[0]?.startsWith("[intent]")) {
    g.kind = "intent";
    lines[0] = lines[0].slice("[intent]".length).trim();
    for (; i < lines.length; i++) {
      let line = lines[i]!;
      if (i === 0) {
        line = line.replace(CLOSED, (_m, label: string, outcome: string) => {
          g.closed.push({ label, outcome });
          return "";
        }).trim();
        if (!line) continue;
      }
      let m: RegExpExecArray | null;
      if ((m = NOW.exec(line))) g.now = { label: m[1]!, inside: m[2] };
      else if ((m = BACK.exec(line))) {
        g.backTo = m[1]!;
        if (m[2]) g.done = m[2];
      } else if ((m = STILL.exec(line))) {
        g.kind = "reminder";
        g.now = { label: m[1]!, inside: m[2] };
        g.done = m[3];
        if (m[4]) g.giveUp = m[4];
      } else if (EMPTY_REM.test(line)) {
        g.kind = "reminder";
        g.emptyReminder = line;
      } else if ((m = DRIFT.exec(line))) {
        g.kind = "drift";
        g.drift = m[1]!;
        i++;
        break;
      } else if ((m = CARDS_FOR.exec(line))) {
        g.kind = "cards";
        g.cardsFor = m[1]!;
        i++;
        break;
      } else if (line.startsWith("Why: ")) g.why = line.slice(5);
      else if (line.startsWith("Done when: ")) g.done = line.slice(11);
      else if (line.startsWith("Give up when: ")) g.giveUp = line.slice(14);
      else break; // "Memory that may help:", a [paths] block, or anything else
    }
  }
  g.body = lines.slice(i);
  for (const line of g.body) {
    if (/^\[m:[0-9a-z]{8}\]/.test(line)) g.memories++;
    else if (line.startsWith("[paths] ")) g.paths.push(line.slice(8));
  }
  // a message that is only path notes (no intent lines) is titled by them
  if (g.kind === "intent" && !g.closed.length && !g.now && !g.backTo) g.kind = "note";
  return g;
}

/** `[m:…] metadata` with the text on the next line, or `[m:…] title`. */
const CARD = /^()\[(m:[0-9a-z]{8})\] (.*)$/;
/** `- MUST [m:…] text`, `- [m:…] fact · as of …: text` or `- [m:…] title`. */
const PATH_NOTE = /^- ([A-Z]+ +)?\[(m:[0-9a-z]{8})\] (.*)$/;
/** The root of another project: third in a card's metadata, and in front of a title: `(/work/app) title`. */
const ELSEWHERE = /^(?:\w+ · \S+ · ((?:\/|\w:[\\/]).*?)(?: · |$)|\(((?:\/|\w:[\\/])[^()]*)\) )/;

function hits(lines: string[], form: RegExp): Hit[] {
  return lines.flatMap((l, i) => {
    const m = form.exec(l);
    if (!m) return [];
    const head = m[3]!;
    const root = ELSEWHERE.exec(head);
    const text = CARD_META.test(head) ? (lines[i + 1] ?? "") : head.slice(root?.[0].length ?? 0).replace(/^\w+ · as of [\d-]+(?: · ⚠ [^:]*)?: /, "");
    return [{ id: m[2]!, label: root ? basename(root[1] ?? root[2]!) : m[1]?.trim(), text }];
  });
}

/** What the message is about, then what it brought; expanded, all of its text. */
function guidanceRows(content: string, v: View): Row[] {
  const lines = cleanLines(content);
  const g = parseGuidance(lines.join("\n"));
  const title = (name: string, about = "") => para([v.title(name), about].filter(Boolean).join("  "), v, 3);
  const listed = (found: Hit[], body: string[]) => (v.expanded || !found.length ? [passage(body, v)] : hitRows(found.slice(0, HITS), Math.max(0, found.length - HITS), v));

  if (g.kind === "cards") {
    const found = hits(g.body, CARD);
    return [title("realctx2 memory", v.muted(`${memories(found.length)} for ${quoted(g.cardsFor)}`)), ...listed(found, g.body)];
  }
  if (g.kind === "drift") {
    // the finding is news to both readers; the call to make about it is only for the agent
    const [, finding = "", advice] = /^(.*?)(?: (Call `.*))?$/.exec(g.drift ?? "") ?? [];
    const about = v.warn(finding.replace(/^Your focus/, "Focus"));
    return [title("realctx2 drift", about), v.expanded ? passage([...(advice ? [advice] : []), ...g.body], v) : `  ${v.more("advice to the agent")}`];
  }
  if (g.kind === "note") {
    if (!g.paths.length) return [title("realctx2"), passage(lines, v)];
    const found = hits(g.body, PATH_NOTE);
    // the title names the paths already
    const body = g.body[0]?.startsWith("[paths] ") ? g.body.slice(1) : g.body;
    return [title("realctx2 paths", v.muted(`${found.length ? `${count(found.length, "note")} on ` : ""}${g.paths.join(", ")}`)), ...listed(found, body)];
  }
  const reminder = g.kind === "reminder";
  return [
    title(reminder ? "realctx2 reminder" : "realctx2 intent", v.muted(g.emptyReminder ?? "")),
    ...intentChange({ ...g, now: g.now?.label, inside: g.now?.inside, verb: reminder ? "→ still working on" : undefined }, v),
    ...(!v.expanded ? alsoHidden(g.memories, g.paths, v) : g.body.length ? [passage(g.body, v)] : []),
  ];
}

/** Registered with `pi.registerMessageRenderer(GUIDANCE_TYPE, …)`. */
export function guidanceRenderer(): MessageRenderer {
  return (message, options, theme) => {
    const content = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const box = new Box(options.outputPad ?? 1, 1, (t) => theme.bg("toolSuccessBg", t));
    box.addChild(new Rows(guidanceRows(content, view(theme, options, options.expanded))));
    return box;
  };
}
