/**
 * Rows of text for realctx2's boxes in pi's TUI: lines cut to the width, and wrapped blocks with an
 * indent and an optional line limit. Everything drawn goes through `clean` or `cleanLines` first.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type RenderCall = NonNullable<ToolDefinition["renderCall"]>;
export type Theme = Parameters<RenderCall>[1];
export type RenderContext = Parameters<RenderCall>[2];

// Untrusted terminal data (queries, memory text, ids): strip ANSI escape and control sequences.
function stripEscapes(value: unknown): string {
  return String(value ?? "").replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "");
}

/** Untrusted text as one line. */
export function clean(value: unknown, max = 200): string {
  return stripEscapes(value)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Untrusted text with its line breaks and indentation; runs of blank lines become one. */
export function cleanLines(value: unknown): string[] {
  const lines = stripEscapes(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, i, all) => l || (i > 0 && all[i - 1]));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Text that wraps. Each line must close its own styles. */
export interface Block {
  lines: string[];
  /** Spaces before every line. */
  indent?: number;
  /** More spaces before the continuation lines of a wrapped line; by default they align with its text, after its own indent and list marker. */
  hang?: number;
  /** Show at most this many wrapped lines, then `more(lines left out)`; without `more`, the last line is cut. */
  max?: number;
  more?: (hidden: number) => string;
  /** Lines that are not shown, but that `more` counts. */
  rest?: string[];
}

/** A string is one line, cut to the width. */
export type Row = string | Block;

/** `truncateToWidth` ends with a full reset, which would also end the background of the box. */
function cut(line: string, width: number): string {
  return truncateToWidth(line, width).replaceAll("\x1b[0m", "\x1b[22;23;24;39m");
}

function wrap(b: Block, width: number): string[] {
  const indent = " ".repeat(Math.min(b.indent ?? 0, Math.floor(width / 4)));
  const fit = (lines: string[]) =>
    lines.flatMap((l) => {
      const own = b.hang ?? /^\s*(?:[-•] |\d+\. )?/.exec(l.replace(/\x1b\[[\d;]*m/g, ""))![0].length;
      const hang = " ".repeat(Math.min(own, Math.floor(width / 4)));
      return wrapTextWithAnsi(l, Math.max(1, width - indent.length - hang.length)).map((w, i) => (w ? indent + (i ? hang : "") + w : ""));
    });
  const all = fit(b.lines);
  const max = b.max ?? Infinity;
  if (!b.more) {
    if (all.length <= max) return all;
    const last = all.slice(max - 1).map((l, i) => (i ? l.trimStart() : l)).join(" ");
    return [...all.slice(0, max - 1), cut(last, width)];
  }
  const rest = b.rest?.length ? fit(b.rest).length : 0;
  // the hint takes a line too: a single line left over is shown instead
  if (!rest && all.length <= max + 1) return all;
  const shown = all.slice(0, max);
  return [...shown, cut(indent + b.more(all.length - shown.length + rest), width)];
}

/** Rows, laid out once per width; reusable via `set` across re-renders. */
export class Rows implements Component {
  private rows: Row[];
  private laidOut: { width: number; lines: string[] } | undefined;

  constructor(rows: Row[]) {
    this.rows = rows;
  }

  set(rows: Row[]): this {
    this.rows = rows;
    this.laidOut = undefined;
    return this;
  }

  render(width: number): string[] {
    const w = Math.max(1, width);
    if (this.laidOut?.width !== w) this.laidOut = { width: w, lines: this.rows.flatMap((r) => (typeof r === "string" ? [cut(r, w)] : wrap(r, w))) };
    return this.laidOut.lines;
  }

  invalidate(): void {
    this.laidOut = undefined;
  }
}

/** pi's hint for hidden text, `... (3 more lines, ctrl+o to expand)`; without the key when none is bound. */
export function expandHint(theme: Theme, context: Partial<RenderContext> | undefined, what = ""): string {
  const bound = typeof context?.keyText === "function" && typeof context.keyHint === "function" && context.keyText("app.tools.expand");
  const key = bound ? context.keyHint!("app.tools.expand", "to expand") : "";
  if (!what && !key) return theme.fg("muted", "...");
  return theme.fg("muted", `... (${what}${what && key ? ", " : ""}`) + key + theme.fg("muted", ")");
}
