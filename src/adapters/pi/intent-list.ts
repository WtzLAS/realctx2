/** The open intents as a list, one row each, for the space between pi's editor and its footer (§8.1.4). */
import type { Intent } from "../../core/types.ts";
import { clean, Rows, type Theme } from "./rows.ts";

/** Only a raised `janus.maxDepth` gets here; a longer list would take too much of the screen. */
const MAX_ROWS = 8;
/** Of a list that is too long: the goals around the current intent that stay in any case. */
const GOALS = 3;

/**
 * The goals around the current intent, outermost first, the current one (`→`), then what waits for its
 * turn (`□`), next first. Each is indented below the goal it serves. Without a theme, plain text.
 */
export function intentList(stack: readonly Intent[], theme?: Theme): string[] {
  const paint = (color: Parameters<Theme["fg"]>[0], text: string) => (theme ? theme.fg(color, text) : text);
  // the stack holds what waits at a level right below the open intent of that level
  let level = 0;
  const all = stack.map((intent) => ({ intent, indent: "  ".repeat(intent.queued ? level : level++) }));
  const open = all.filter((r) => !r.intent.queued);
  const rows = [...open, ...all.filter((r) => r.intent.queued).reverse()];

  const from = Math.max(0, Math.min(open.length - 1 - GOALS, rows.length - (MAX_ROWS - 1)));
  const shown = rows.length > MAX_ROWS ? rows.slice(from, from + MAX_ROWS - 1) : rows;
  const lines = shown.map(({ intent, indent }) => {
    const label = clean(intent.label);
    if (intent === open.at(-1)?.intent) return `${indent}${paint("accent", "→")} ${paint("text", label)}`;
    return indent + paint("muted", `${intent.queued ? "□" : "•"} ${label}`);
  });
  const hidden = rows.length - shown.length;
  return hidden ? [...lines, paint("muted", `... (${hidden} more, /realctx2 stack)`)] : lines;
}

/** The list as a widget: each intent stays on one row, cut to the width. */
export class IntentList extends Rows {
  private readonly stack: readonly Intent[];
  private readonly theme: Theme;

  constructor(stack: readonly Intent[], theme: Theme) {
    super(intentList(stack, theme));
    this.stack = stack;
    this.theme = theme;
  }

  /** pi's theme changed: the rows carry its colors. */
  override invalidate(): void {
    this.set(intentList(this.stack, this.theme));
  }
}
