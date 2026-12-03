// Tools about COMPANY accounts: search, look one up, edit its profile.
//
// Data model reminder: every company is two rows that share one id:
//   accounts  (handle, display_name, avatar_url, account_type = 'company')
//   companies (name, industry, size_range, website, description, location)

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  accountRefShape,
  contains,
  limitField,
  must,
  ok,
  resolveAccount,
  safe,
} from "../util.js";

// Columns of `companies` we read/return. Listed once so every tool agrees.
const COMPANY_COLS = "account_id, name, industry, size_range, website, description, location";

export function registerCompanyTools(server: McpServer, db: SupabaseClient) {
  // ---------------------------------------------------------------- search_companies
  server.registerTool(
    "search_companies",
    {
      description:
        "Search companies by name, industry or location (all filters optional, case-insensitive 'contains'). " +
        "Returns handle, name, industry, size, website, location.",
      inputSchema: {
        query: z.string().optional().describe("Matches the company name"),
        industry: z.string().optional(),
        location: z.string().optional(),
        limit: limitField,
      },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ query, industry, location, limit }) => {
      // `accounts!inner(...)` joins the matching accounts row (and drops companies without one).
      let q = db
        .from("companies")
        .select(`${COMPANY_COLS}, accounts!inner(handle, display_name)`)
        .order("name")
        .limit(limit);
      if (query) q = q.ilike("name", contains(query));
      if (industry) q = q.ilike("industry", contains(industry));
      if (location) q = q.ilike("location", contains(location));
      return ok(must(await q));
    }),
  );

  // -------------------------------------------------------------------- get_company
  server.registerTool(
    "get_company",
    {
      description:
        "Full details for one company (by handle or id): profile, its job listings, and how many " +
        "people list it in their work history (total and currently employed).",
      inputSchema: accountRefShape,
      annotations: { readOnlyHint: true },
    },
    safe(async (ref) => {
      const account = await resolveAccount(db, ref, "company");

      const company = must(
        await db.from("companies").select(COMPANY_COLS).eq("account_id", account.id).single(),
      ) as Record<string, unknown>;
      const listings = must(
        await db
          .from("job_listings")
          .select("id, title, created_at")
          .eq("company_id", account.id)
          .order("created_at", { ascending: false }),
      );

      // `head: true` = count only, don't download the rows.
      const everWorked = await db
        .from("work_experiences")
        .select("id", { count: "exact", head: true })
        .eq("company_id", account.id);
      const currentlyWorking = await db
        .from("work_experiences")
        .select("id", { count: "exact", head: true })
        .eq("company_id", account.id)
        .is("end_date", null); // end_date null = current job

      return ok({
        handle: account.handle,
        display_name: account.display_name,
        ...company,
        job_listings: listings,
        work_history_entries: everWorked.count ?? 0,
        current_employees_on_platform: currentlyWorking.count ?? 0,
      });
    }),
  );

  // ----------------------------------------------------------------- update_company
  server.registerTool(
    "update_company",
    {
      description:
        "Edit a company's profile (by handle or id). Provide at least one field to change. " +
        "Changes name, industry, size_range, website, description, location, and/or the account's " +
        "display_name. Handle, account type and avatar cannot be changed here. Returns before and after.",
      inputSchema: {
        ...accountRefShape,
        name: z.string().min(1).max(200).optional(),
        display_name: z.string().min(1).max(200).optional().describe("Name shown on the account"),
        industry: z.string().max(200).optional(),
        size_range: z.string().max(100).optional().describe("e.g. \"11-50\""),
        website: z.string().url().max(500).optional().describe("Must be a full http(s) URL"),
        description: z.string().max(10000).optional(),
        location: z.string().max(200).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    safe(async (args) => {
      const { handle, id, display_name, ...rest } = args;
      const account = await resolveAccount(db, { handle, id }, "company");

      // Only keep fields the caller actually passed.
      const changes = Object.fromEntries(
        Object.entries(rest).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(changes).length === 0 && display_name === undefined) {
        throw new Error("Nothing to update: pass at least one field to change.");
      }
      // zod's .url() also accepts things like "ftp://..." or "javascript:..."; the website
      // is rendered as a link in the app, so only allow http(s).
      if (typeof changes.website === "string" && !/^https?:\/\//i.test(changes.website)) {
        throw new Error("website must start with http:// or https://");
      }

      const before = must(
        await db.from("companies").select(COMPANY_COLS).eq("account_id", account.id).single(),
      );

      if (Object.keys(changes).length > 0) {
        must(await db.from("companies").update(changes).eq("account_id", account.id));
      }
      if (display_name !== undefined) {
        must(await db.from("accounts").update({ display_name }).eq("id", account.id));
      }

      const after = must(
        await db.from("companies").select(COMPANY_COLS).eq("account_id", account.id).single(),
      );
      return ok({
        handle: account.handle,
        display_name: { before: account.display_name, after: display_name ?? account.display_name },
        before,
        after,
      });
    }),
  );
}
