// Small helpers shared by every tool file.
//
// An MCP tool handler must return an object shaped like
//   { content: [{ type: "text", text: "..." }], isError?: true }
// These helpers build that shape so the tool files stay short and readable.

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

/** The shape every MCP tool handler returns. */
export type ToolResult = {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Success: send any JSON-able value back to Claude as pretty-printed text. */
export function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** Failure: `isError: true` tells Claude the call did not work and why. */
export function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Wrap a tool handler so that ANY thrown error (a Supabase error, a "company not
 * found" check, ...) becomes a tidy `isError` result instead of crashing the server.
 */
export function safe<A>(handler: (args: A) => Promise<ToolResult>) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return await handler(args);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  };
}

/**
 * supabase-js never throws; it returns `{ data, error }`. This unwraps the pair:
 * throw if there was an error, otherwise hand back the data. (`safe` catches the throw.)
 */
export function must<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

/**
 * Escape the characters that have a special meaning inside a SQL LIKE pattern
 * (`%`, `_` and `\`) so a search for "50%" looks for a literal percent sign.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Turn a search word into a "contains, ignoring case" ILIKE pattern. */
export function contains(text: string): string {
  return `%${escapeLike(text.trim())}%`;
}

/** A reusable zod field for "how many rows": 1-50, default 20. */
export const limitField = z.number().int().min(1).max(50).default(20);

/**
 * Many tools accept either a company/person `handle` (the human-friendly unique name,
 * like "acme") or an account `id` (a UUID). This is the shared input shape for that.
 */
export const accountRefShape = {
  handle: z.string().min(2).max(39).optional().describe("The account handle, e.g. \"acme\""),
  id: z.string().uuid().optional().describe("The account id (UUID); use instead of handle"),
};

export type AccountRef = { handle?: string; id?: string };

/**
 * Look up one account by handle or id and make sure it has the expected type.
 * Throws a clear message if it is missing, ambiguous, or the wrong kind of account.
 */
export async function resolveAccount(
  db: SupabaseClient,
  ref: AccountRef,
  type: "company" | "person",
) {
  if (!ref.handle && !ref.id) throw new Error("Provide either `handle` or `id`.");

  let query = db.from("accounts").select("id, handle, display_name, account_type");
  query = ref.id ? query.eq("id", ref.id) : query.eq("handle", ref.handle!.toLowerCase());

  // The untyped client can't infer the row shape from the select string, so we state it.
  const account = must(await query.maybeSingle()) as {
    id: string;
    handle: string;
    display_name: string;
    account_type: string;
  } | null;
  if (!account) throw new Error(`No account found for ${ref.id ?? ref.handle}.`);
  if (account.account_type !== type) {
    throw new Error(`"${account.handle}" is a ${account.account_type} account, not a ${type}.`);
  }
  return account;
}

/**
 * Read EVERY row of a table by paging 1000 at a time (Supabase returns at most 1000 per
 * request). Used by the aggregate tools, which count in code. The data set is small, so
 * this is fine; for a huge table you would use a database function instead.
 *
 * `columns` must always be listed explicitly. Never pass "*" for `people`: that table
 * holds private flags (see README, "Privacy").
 */
export async function fetchAll<T = Record<string, unknown>>(
  db: SupabaseClient,
  table: string,
  columns: string,
): Promise<T[]> {
  const pageSize = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const page = must(
      await db.from(table).select(columns).range(from, from + pageSize - 1),
    ) as T[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

/** Count how often each key appears: ["a","b","a"] -> [{key:"a",count:2},{key:"b",count:1}], biggest first. */
export function tally(keys: (string | null | undefined)[], emptyLabel = "(not set)") {
  const counts = new Map<string, number>();
  for (const k of keys) {
    const key = k?.trim() || emptyLabel;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
