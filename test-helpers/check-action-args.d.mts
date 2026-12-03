// Types of check-action-args.mjs, for the TypeScript tests of the fitness plugin.

export type ArgsCheck = { ok: true; args: Record<string, unknown> } | { ok: false; error: string };

/** One tool call a page or a notification can send. */
export interface Action {
  tool: string;
  args: Record<string, unknown>;
  /** Where it comes from, e.g. `button "Next"`. */
  from: string;
  /** Arguments a user types as free text → the number of characters the page lets them type. */
  typed: Record<string, number>;
}

export interface CollectOptions {
  /** The text to use for a text field of `tool` named `name`; undefined = the field's own value, or "x". */
  sample?: (tool: string, name: string) => string | undefined;
}

type Tools = Map<string, { inputSchema?: unknown }> | Record<string, { inputSchema?: unknown }>;

export function checkArgs(inputSchema: unknown, rawArgs: unknown): ArgsCheck;
export function collectActions(blocks: unknown, options?: CollectOptions): Action[];
export function watchPage<T extends { render: (...args: never[]) => unknown }>(def: T, into: Action[], options?: CollectOptions): T;
export function notificationActions(notifications: unknown): Action[];
export function problemsWith(actions: Action[], tools: Tools): string[];
export function watchReads<T>(tool: string, args: T, reads: Map<string, Set<string>>): T;
export function undeclaredReads(reads: Map<string, Set<string>>, tools: Tools): string[];
