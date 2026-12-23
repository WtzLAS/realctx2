/**
 * How realctx2's six agent tools look in pi's TUI, and in its HTML export, which calls the same functions.
 * Display-only: the complete tool text still reaches the model unchanged.
 *
 * Collapsed, a row says what was asked and what came of it in a few lines. Expanded, it shows the whole
 * text. The content comes from `details` where they have it, otherwise from the text the tools print
 * (src/tools, src/memory/cards.ts; test/tools.test.ts draws real results, so the two stay in step).
 */
import { homedir } from "node:os";
import { basename, sep } from "node:path";
import type { ToolDefinition, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { type Block, clean, cleanLines, expandHint, type RenderContext, type Row, Rows, type Theme } from "./rows.ts";

type Dict = Record<string, unknown>;

/** A bound for one-line texts; the rows cut or wrap them to the width. */
const LONG = 10_000;
/** Collapsed: hits listed by a search, findings of a thorough one, lines of a longer text, and lines of a call. */
export const HITS = 6;
const CLAIMS = 3;
const PREVIEW = 5;
const CALL = 3;

function rec(v: unknown): Dict {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {};
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function list(v: unknown, maxItems = 3): string {
  const items = arr(v);
  const shown = items.slice(0, maxItems).map((x) => clean(x, LONG));
  return shown.join(", ") + (items.length > maxItems ? ` +${items.length - maxItems}` : "");
}

export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const memories = (n: number) => count(n, "memory", "memories");
export const quoted = (label: unknown) => `"${clean(label, LONG)}"`;

function home(path: unknown): string {
  const p = clean(path, LONG);
  const h = homedir();
  return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p;
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function view(theme: Theme, context: Partial<RenderContext> | undefined, expanded: boolean) {
  const fg = (color: Parameters<Theme["fg"]>[0]) => (s: string) => (s ? theme.fg(color, s) : "");
  return {
    expanded,
    cwd: clean(context?.cwd, LONG),
    title: (s: string) => theme.fg("toolTitle", theme.bold(s)),
    text: fg("text"),
    body: fg("toolOutput"),
    muted: fg("muted"),
    accent: fg("accent"),
    ok: fg("success"),
    warn: fg("warning"),
    bad: fg("error"),
    more: (what?: string) => expandHint(theme, context, what),
  };
}
export type View = ReturnType<typeof view>;

// ───────────── calls

interface Call {
  verb?: string;
  subject?: string;
  options?: unknown[];
  /** A longer text below the title. */
  body?: string[];
}

/** `settled`: the result is in, so it names what the call was about. `most`: items to show of a long list. */
function describeCall(key: string, a: Dict, settled: boolean, most: number): Call {
  switch (key) {
    case "search":
      return {
        subject: clean(a.query, LONG),
        options: [
          a.mode === "thorough" && "thorough",
          a.where === "project" && "all sessions",
          arr(a.in).length === 1 && `${list(a.in)} only`,
          arr(a.scopes).length > 0 && `scope ${list(a.scopes)}`,
          a.path && `at ${home(a.path)}`,
          a.project_root && a.project_root !== "." && `in ${home(a.project_root)}`,
          a.history && "with history",
        ],
      };
    case "recall":
      return { subject: clean(a.id, 40), options: [a.page && `page ${clean(a.page, 12)}`, a.looking_for && `looking for ${clean(a.looking_for, LONG)}`] };
    case "inspect":
      return { subject: clean(a.id, 40), options: [list(a.include, 9)] };
    case "remember":
      return {
        options: [
          clean(a.kind, 24),
          clean(a.severity, 24),
          clean(a.scope, 24),
          a.project_root && a.project_root !== "." && `in ${home(a.project_root)}`,
          list(a.paths, most),
          arr(a.commands).length > 0 && `on ${list(a.commands, most)}`,
          a.urgency && `urgency ${clean(a.urgency, 24)}`,
          arr(a.merge_from).length > 0 && `merging ${memories(arr(a.merge_from).length)}`,
          a.pin && "pinned",
        ],
        body: cleanLines(a.text),
      };
    case "forget":
      return { subject: clean(a.target, LONG), options: [a.purge && "permanently"], body: a.reason ? [`because: ${clean(a.reason, LONG)}`] : [] };
    case "intent": {
      const verb = clean(a.action, 16);
      if (settled) return { verb };
      const intents = arr(a.intents);
      const labels = intents.map((i) => clean(rec(i).label, LONG)).filter(Boolean);
      return {
        verb,
        subject: intents.length ? `${count(intents.length, "intent")}${labels.length ? `: ${labels.join(", ")}` : ""}` : a.label ? quoted(a.label) : "",
        options: [clean(a.outcome, 16), a.all ? "all" : typeof a.count === "number" && a.count > 1 && `${a.count} intents`],
      };
    }
    default:
      return {};
  }
}

// ───────────── results

interface Result {
  d: Dict;
  lines: string[];
}

const ID = "[mtro]:[0-9a-z]{8}";
/** `[m:…] rest`, also in lists: `- [m:…] rest`, `- MUST [m:…] rest`, `  ↑ [r:…] rest`. */
const WITH_ID = new RegExp(`^(\\s*(?:[-↑↓] (?:[A-Z]+ +)?)?)\\[(${ID})\\] ?(.*)$`);
/** A card's first line is metadata (`project · short-term · as of …`); a caption's is the title. */
export const CARD_META = /^\w+ · \S+ · /;
/** `[t:… · intent "…" · succeeded · details archived]` */
const CONSOLIDATED = new RegExp(`^\\[${ID} · (.*?)(?: · details archived)?\\]`);

/** Lines as the model got them, with IDs, headings and warnings picked out. */
function styled(lines: string[], v: View): string[] {
  return lines.map((l) => {
    const m = WITH_ID.exec(l);
    if (m) return `${v.text(m[1]!)}${v.accent(m[2]!)}  ${(CARD_META.test(m[3]!) ? v.muted : v.body)(m[3]!)}`;
    if (/^\s*[⚠⟂]/.test(l)) return v.warn(l);
    if (/^[A-Z][^.:]{0,60}:$/.test(l)) return v.text(l);
    return v.body(l);
  });
}

/** A longer text below a status line: its start, or all of it when expanded. */
export function passage(lines: string[], v: View, o: { max?: number; rest?: string[] } = {}): Block {
  if (v.expanded) return { lines: styled(lines, v), indent: 2 };
  return { lines: styled(lines, v), indent: 2, max: o.max ?? PREVIEW, rest: o.rest, more: (n) => v.more(count(n, "more line")) };
}

/** One styled paragraph: at most `max` lines when collapsed. */
export function para(line: string, v: View, max: number, indent = 0): Block {
  return { lines: [line], indent, hang: 2, max: v.expanded ? undefined : max };
}

export interface Hit {
  id: string;
  text: string;
  /** What to know before reading it: its project, a rule's weight, or who said it and when. */
  label?: string;
}

/** The lines under `Rules in force at …:`, each `path: MUST [m:…] title`. */
function rulesInForce(lines: string[]): Hit[] {
  const from = lines.findIndex((l) => l.startsWith("Rules in force at "));
  if (from < 0) return [];
  const to = lines.indexOf("", from);
  return lines.slice(from + 1, to < 0 ? undefined : to).flatMap((l) => {
    const m = /^.*?: ([A-Z]+ )?\[(m:[0-9a-z]{8})\] (.*)$/.exec(l);
    return m ? [{ id: m[2]!, text: `${m[1] ?? ""}${m[3]}` }] : [];
  });
}

function memoryHit(m: Dict, delivered: unknown, lines: string[], cwd: string): Hit {
  const id = clean(m.id, 32);
  const at = lines.findIndex((l) => l.startsWith(`[${id}]`));
  const head = WITH_ID.exec(lines[at] ?? "")?.[3] ?? "";
  const text = cleanLines(delivered)[0] || (CARD_META.test(head) ? lines[at + 1] : head) || [m.scope, m.kind].filter(Boolean).join(" ");
  const project = clean(m.project_root, LONG);
  const here = !project || !cwd || cwd === project || cwd.startsWith(project + sep);
  return { id, text, label: here ? "" : basename(project) };
}

function turnHit(t: Dict, lines: string[]): Hit {
  const id = clean(t.id, 32);
  // `[r:…] tool bash · 2026-12-12 10:39 · earlier session: snippet`
  const m = /^\S+ (.*?): (.*)$/.exec(lines.find((l) => l.startsWith(`[${id}]`)) ?? "");
  const [who, when] = (m?.[1] ?? clean(t.kind, 24)).split(" · ");
  const text = (m?.[2] ?? "").replace(/ ⏎ /g, " ");
  // a consolidated turn starts with its own header, which names the intent it was about
  const about = CONSOLIDATED.exec(text);
  return {
    id,
    text: about ? `${about[1]}: ${text.slice(about[0].length)}` : text,
    label: [!about && who, when?.slice(0, 10)].filter(Boolean).join(" · "),
  };
}

/** Collapsed: a line for each hit, then what is hidden. */
export function hitRows(shown: Hit[], hidden: number, v: View): Row[] {
  return [
    ...shown.map((h) => `  ${[v.muted(h.id), v.muted(clean(h.label)), v.text(clean(h.text, LONG))].filter(Boolean).join("  ")}`),
    `  ${v.more(hidden ? `${hidden} more` : "full text")}`,
  ];
}

function searchRows({ d, lines }: Result, v: View): Row[] {
  if (d.mode === "thorough") return thoroughRows({ d, lines }, v);
  const delivered = new Map(arr(d.deliveries).map((x) => [rec(x).id, rec(x).text]));
  const rules = rulesInForce(lines);
  const memory = arr(d.memory).map(rec).map((m) => memoryHit(m, delivered.get(m.id), lines, v.cwd));
  const turns = arr(d.turns).map(rec).map((t) => turnHit(t, lines));

  const rows: Row[] = lines[0]?.startsWith("(thorough mode needs") ? [v.warn("• thorough mode was unavailable: quick results")] : [];
  const found = [rules.length && `${count(rules.length, "rule")} in force`, memory.length && memories(memory.length), turns.length && count(turns.length, "turn")].filter(Boolean);
  if (!found.length) return [...rows, v.muted("Nothing relevant was found.")];
  rows.push(v.muted(found.join(" · ")));
  if (v.expanded) return [...rows, passage(lines, v)];

  // both kinds get a share of the rows
  const known = [...rules, ...memory];
  const shownTurns = Math.min(turns.length, Math.max(2, HITS - known.length));
  const shown = [...known.slice(0, HITS - shownTurns), ...turns.slice(0, shownTurns)];
  return [...rows, ...hitRows(shown, known.length + turns.length - shown.length, v)];
}

function thoroughRows({ d, lines }: Result, v: View): Row[] {
  // `(answer candidate) claim [r:…] [m:…] · time`
  const claims = lines.flatMap((l) => /^\([a-z ]+\) (.*)$/.exec(l)?.[1] ?? []).map((c) => c.replace(new RegExp(`(?: \\[${ID}\\])+(?: · .*)?$`), ""));
  const head = v.muted(`${count(claims.length, "finding")} · `) + (d.sufficient ? v.ok("question settled") : v.warn("question not settled"));
  if (v.expanded || !claims.length) return [head, passage(lines, v)];
  const missing = arr(d.missing).map((m) => clean(m, LONG).replace(/\.$/, ""));
  const hidden = claims.length - CLAIMS;
  return [
    head,
    ...claims.slice(0, CLAIMS).map((c) => para(`${v.muted("•")} ${v.text(c)}`, v, 2, 2)),
    ...(missing.length ? [para(v.muted(`still missing: ${missing.join("; ")}`), v, 2, 2)] : []),
    `  ${v.more(hidden > 0 ? count(hidden, "more finding") : "full text")}`,
  ];
}

function recallRows({ d, lines }: Result, v: View): Row[] {
  const body = [...lines];
  const meta: string[] = [];
  // `[r:… · raw turn · 2026-12-23 01:53 · page 1/3]` heads everything but one-page memories
  const head = new RegExp(`^\\[${ID} · (.*)\\]$`).exec(body[0] ?? "");
  if (head) {
    meta.push(head[1]!.replace("one layer down · ", ""));
    body.shift();
  }
  const card = d.type === "memory" ? WITH_ID.exec(body[0] ?? "") : null;
  if (card) {
    meta.unshift(card[3]!);
    body.shift();
  }
  if (!meta.length) meta.push([d.type, d.scope, d.tool, typeof d.pages === "number" && d.pages > 1 && `page ${d.page}/${d.pages}`].filter(Boolean).map((x) => clean(x, 40)).join(" · "));
  // the meta line has the page already
  if (/^\[page \d+ of \d+: recall with page: \d+ continues\]$/.test(body.at(-1) ?? "")) body.pop();
  const rows: Row[] = [{ lines: [v.muted(meta.join(" · "))], max: v.expanded ? undefined : 1 }];
  if (v.expanded) return [...rows, passage(body, v)];
  // a raw turn comes with its neighbours: preview the one that was asked for
  const from = d.type === "raw" ? body.findIndex((l) => l.startsWith(`[${d.id}] `)) : -1;
  if (from < 0) return [...rows, passage(body, v)];
  // the next turn starts after a blank line, which is not part of this one
  const next = body.findIndex((l, i) => i > from && !l && /^\[r:[0-9a-z]{8}\] /.test(body[i + 1] ?? ""));
  const to = next < 0 ? body.length : next;
  return [...rows, passage([body[from]!.slice(`[${d.id}] `.length), ...body.slice(from + 1, to)], v, { rest: [...body.slice(0, from), ...body.slice(to)] })];
}

function inspectRows({ d, lines }: Result, v: View): Row[] {
  if (v.expanded) return [passage(lines, v)];
  const title = lines.find((l) => l.startsWith("Title: "));
  const shown = lines.filter((l) => l !== title).map((l) => l.replace(new RegExp(`^\\[${ID}\\] `), ""));
  return [...(title ? [{ lines: [v.text(title.slice("Title: ".length))], max: 2 }] : []), passage(shown, v, { max: d.type === "memory" ? 3 : 4 })];
}

function rememberRows({ d, lines }: Result, v: View): Row[] {
  const elsewhere = lines[0]?.startsWith("Project: ") ? home(lines[0].slice("Project: ".length)) : "";
  const [first = "", ...notes] = elsewhere ? lines.slice(1) : lines;
  const done = d.status === "created" ? "✓ remembered" : d.status === "merged" ? "✓ merged into an existing memory" : "";
  if (!done) return [para(v.warn(`• ${first || "not stored"}`), v, CALL)];
  // `Remembered as [m:…] (project · short-term · fact · urgency hint).`
  const attributes = v.expanded ? /\((.*)\)\.$/.exec(first)?.[1] : "";
  const about = [clean(d.id, 32), attributes || clean(d.scope, 24), elsewhere && `in ${elsewhere}`].filter(Boolean).join(" · ");
  return [
    para(`${v.ok(done)}  ${v.muted(about)}`, v, 1),
    // the call shows the paths already
    ...notes.filter((l) => v.expanded || !l.startsWith("Anchored at ")).map((l) => para((/^(?:⚠|Stored in|A secret)/.test(l) ? v.warn : v.muted)(l), v, 2, 2)),
  ];
}

function forgetRows({ d, lines }: Result, v: View): Row[] {
  const status = clean(d.status, 24);
  const [first = "", ...rest] = lines;
  // `Retired [m:…] "title" (project). It is archived …`
  const title = /\[m:[0-9a-z]{8}\] "(.*)" \(\w+\)/.exec(first)?.[1];
  const what = title ? v.text(`"${title}"`) : v.muted(clean(d.id, 32));
  if (status === "retired" || status === "purged") {
    const undo = `/realctx2 restore ${clean(d.id, 32)}`;
    return [
      para(`${v.ok(`✓ ${status}`)} ${what}${d.scope ? v.muted(` · ${clean(d.scope, 24)}`) : ""}`, v, 2),
      para(v.muted(status === "purged" ? `undo until this session ends: ${undo}` : `undo: ${undo}`), v, 2, 2),
      ...rest.map((l) => para(v.warn(l), v, 2, 2)),
    ];
  }
  if (status === "already") return [para(`${v.warn("• already retired")} ${what}`, v, 2)];
  // nothing was changed: `- [m:…] title (global, match 0.55)`
  const scores = new Map(arr(d.candidates).map((c) => [rec(c).id, rec(c).score]));
  const candidates = rest.flatMap((l) => {
    const m = WITH_ID.exec(l);
    if (!m) return [];
    const score = scores.get(m[2]!);
    return [para(`${v.muted(`${m[2]}${typeof score === "number" ? `  ${Math.round(score * 100)}%` : ""}`)}  ${v.text(m[3]!.replace(/ \(\w+, match [\d.]+\)$/, ""))}`, v, 1, 2)];
  });
  return [para(v.warn(`• ${first || status || "nothing was changed"}`), v, 2), ...(candidates.length ? [v.muted("  closest memories:"), ...candidates] : [])];
}

/** The lines `intentRows` draws in its own words. */
const INTENT_LINE = /^(?:Closed |Opened |Next: |Updated |Back to |Why: |Done when: |Give up when: |Stack: |Queued \(next first\):$|  \d+\. ")/;

const OUTCOMES: Record<string, (v: View) => string> = {
  succeeded: (v) => v.ok("✓ finished"),
  failed: (v) => v.bad("✗ failed"),
  "set aside": (v) => v.warn("• set aside"),
};

/** What happened to the intents. */
export interface IntentChange {
  closed: Array<{ label: string; outcome: string }>;
  now?: string;
  /** What `now` is: `→ now working on` unless given. */
  verb?: string;
  inside?: string;
  backTo?: string;
  why?: string;
  done?: string;
  giveUp?: string;
}

export function intentChange(c: IntentChange, v: View): Row[] {
  const rows: Row[] = c.closed.map((x) => para(`${(OUTCOMES[x.outcome] ?? ((w: View) => w.warn("• closed")))(v)} ${v.text(quoted(x.label))}`, v, 2));
  if (c.now) rows.push(para(`${v.accent(c.verb ?? "→ now working on")} ${v.text(quoted(c.now))}${c.inside ? v.muted(` · inside ${quoted(c.inside)}`) : ""}`, v, 2));
  if (c.backTo) rows.push(para(`${v.accent("↩ back to")} ${v.text(quoted(c.backTo))}`, v, 2));
  if (c.why) rows.push(para(v.muted(`why: ${c.why}`), v, 1, 2));
  if (c.done) rows.push(para(v.muted(`done when: ${c.done}`), v, 2, 2));
  if (v.expanded && c.giveUp) rows.push(para(v.muted(`give up when: ${c.giveUp}`), v, 2, 2));
  return rows;
}

/** Collapsed: the memories and path notes that came along. `paths` are the headers of `[paths]` blocks. */
export function alsoHidden(cards: number, paths: string[], v: View): Row[] {
  const files = paths.flatMap((p) => p.split(", "));
  const hidden = [cards > 0 && `${memories(cards)} that may help`, files.length > 0 && `notes on ${list(files, 1)}`].filter(Boolean).join(" · ");
  return hidden ? [`  ${v.more(hidden)}`] : [];
}

function intentRows({ d, lines }: Result, v: View): Row[] {
  // the intent lines, then memory cards and path notes after a blank line
  const gap = lines.indexOf("");
  const head = gap < 0 ? lines : lines.slice(0, gap);
  const extra = gap < 0 ? [] : lines.slice(gap + 1);
  const said = (prefix: string) => head.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? "";

  const now = d.opened ? rec(d.opened) : d.updated ? rec(d.updated) : null;
  const rows = intentChange(
    {
      closed: arr(d.closed).map(rec).map((c) => ({ label: clean(c.label, LONG), outcome: clean(c.outcome, 16) })),
      ...(now
        ? {
            now: clean(now.label, LONG),
            verb: d.opened ? undefined : "✎ updated",
            inside: /\(inside: (.*)\)\.$/.exec(head.find((l) => /^(?:Opened|Next:) /.test(l)) ?? "")?.[1],
            why: said("Why: "),
            done: clean(now.done, LONG),
            giveUp: said("Give up when: "),
          }
        : { backTo: clean(arr(d.stack).at(-1), LONG) }),
    },
    v,
  );
  if (v.expanded && said("Stack: ").includes('" > "')) rows.push(para(v.muted(`stack: ${said("Stack: ")}`), v, 1, 2));
  for (const q of arr(d.queued).map(rec)) {
    rows.push(para(`${v.muted("□")} ${v.muted(clean(q.label, LONG))}`, v, 1, 2));
    if (v.expanded && q.done) rows.push(para(v.muted(`done when: ${clean(q.done, LONG)}`), v, 1, 4));
  }
  if (!rows.length) return [passage(lines, v)];
  if (v.expanded) {
    const other = head.filter((l) => !INTENT_LINE.test(l));
    return [...rows, ...(other.length ? [passage(other, v)] : []), ...(extra.length ? ["", passage(extra, v)] : [])];
  }
  const paths = extra.filter((l) => l.startsWith("[paths] ")).map((l) => l.slice("[paths] ".length));
  return [...rows, ...alsoHidden(typeof d.cards === "number" ? d.cards : 0, paths, v)];
}

const RESULTS: Record<string, (r: Result, v: View) => Row[]> = { search: searchRows, recall: recallRows, inspect: inspectRows, remember: rememberRows, forget: forgetRows, intent: intentRows };

export function toolRenderers(key: string, displayName?: string): Pick<ToolDefinition, "renderCall" | "renderResult"> {
  const name = `realctx2 ${clean(displayName || key, 48)}`;
  const draw = (rows: Row[], context: Partial<RenderContext> | undefined) => (context?.lastComponent instanceof Rows ? context.lastComponent.set(rows) : new Rows(rows));
  return {
    renderCall(args, theme, context) {
      const v = view(theme, context, context?.expanded === true);
      const c = describeCall(key, rec(args), context?.isPartial === false && !context.isError, v.expanded ? Infinity : 2);
      const took = typeof context?.durationMs === "number" && context.durationMs >= 1000 ? duration(context.durationMs) : "";
      const subject = [c.verb && v.text(c.verb), c.subject && v.accent(c.subject)].filter(Boolean).join(" ");
      const options = v.muted([...(c.options ?? []), took].filter(Boolean).join(" · "));
      const title = [v.title(name), [subject, options].filter(Boolean).join(v.muted(" · "))].filter(Boolean).join("  ");
      const rows: Row[] = [para(title, v, CALL)];
      if (c.body?.length) rows.push({ lines: c.body.map(v.text), indent: 2, max: v.expanded ? undefined : CALL, more: (n) => v.more(count(n, "more line")) });
      return draw(rows, context);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      const v = view(theme, context, expanded);
      const d = rec(result.details);
      const lines = cleanLines(result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
      if (context?.isError || (result as { isError?: boolean }).isError || d.error) {
        const [first, ...rest] = d.error ? cleanLines(d.error) : lines;
        return draw([{ lines: [`✗ ${first || "Tool failed"}`, ...rest].map(v.bad), max: expanded ? undefined : PREVIEW, more: (n) => v.more(count(n, "more line")) }], context);
      }
      if (isPartial) return draw([v.muted(lines[0] || "working...")], context);
      const rows = RESULTS[key]?.({ d, lines }, v);
      return draw(rows ?? [lines.length ? passage(lines, v) : v.muted("Done")], context);
    },
  };
}

/**
 * Registered with `pi.registerToolRenderer(…)`. After /resume and /reload pi draws the chat before
 * `session_start` has registered the tools, and a row keeps the renderers it was created with. So calls
 * of tools that nothing else draws are matched by name. pi does not catch errors here.
 */
export function pastCallRenderers(names: () => Record<string, string>): ToolRendererResolver {
  let own: Map<string, ReturnType<typeof toolRenderers>> | undefined;
  return (toolName, next) => {
    const drawn = next();
    if (drawn) return drawn;
    try {
      own ??= new Map(Object.entries(names()).map(([key, name]) => [name, toolRenderers(key, name)]));
    } catch {
      own = new Map(); // unusable settings: pi's plain rows
    }
    return own.get(toolName);
  };
}
