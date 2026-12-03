// Tools for JOB LISTINGS that companies post on NotLinkedIn itself (table `job_listings`).
// (The separate `job_postings` table is only a cache of JobYap jobs; these tools don't touch it.)
//
// The database enforces: title 1-120 chars, description 1-10000 chars, and company_id must
// be a real company account. We repeat the length limits in the zod schemas so Claude gets a
// friendly error up front instead of a database constraint failure.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { accountRefShape, contains, limitField, must, ok, resolveAccount, safe } from "../util.js";

const titleField = z.string().min(1).max(120);
const descriptionField = z.string().min(1).max(10000);

export function registerJobTools(server: McpServer, db: SupabaseClient) {
  // ---------------------------------------------------------------- list_job_listings
  server.registerTool(
    "list_job_listings",
    {
      description:
        "List job listings, newest first. Optionally filter by company handle and/or a title/description search. " +
        "Descriptions are shortened to 200 characters; use get_job_listing for the full text.",
      inputSchema: {
        company_handle: z.string().optional().describe("Only this company's listings"),
        query: z.string().optional().describe("Matches title or description"),
        limit: limitField,
      },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ company_handle, query, limit }) => {
      let q = db
        .from("job_listings")
        .select("id, title, description, created_at, company_id, companies(name, accounts(handle))")
        .order("created_at", { ascending: false })
        .limit(limit);

      if (company_handle) {
        const company = await resolveAccount(db, { handle: company_handle }, "company");
        q = q.eq("company_id", company.id);
      }
      if (query) {
        // `or` takes a comma-separated string, so strip characters that could break it.
        const safeText = contains(query.replace(/[,()]/g, " "));
        q = q.or(`title.ilike.${safeText},description.ilike.${safeText}`);
      }

      const rows = must(await q) as { description: string }[];
      return ok(
        rows.map((r) => ({
          ...r,
          description: r.description.length > 200 ? r.description.slice(0, 200) + "…" : r.description,
        })),
      );
    }),
  );

  // ------------------------------------------------------------------ get_job_listing
  server.registerTool(
    "get_job_listing",
    {
      description: "Get one job listing with its full description and company.",
      inputSchema: { id: z.string().uuid() },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ id }) => {
      const row = must(
        await db
          .from("job_listings")
          .select("id, title, description, created_at, company_id, companies(name, accounts(handle))")
          .eq("id", id)
          .maybeSingle(),
      );
      if (!row) throw new Error(`No job listing with id ${id}.`);
      return ok(row);
    }),
  );

  // ---------------------------------------------------------------- create_job_listing
  server.registerTool(
    "create_job_listing",
    {
      description:
        "Create a new job listing for a company (identify it by handle or id). Fails if the account is not a company.",
      inputSchema: { ...accountRefShape, title: titleField, description: descriptionField },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    safe(async ({ handle, id, title, description }) => {
      // Check the account is a company first so the error is clear (the foreign key would
      // also reject a person, but with a cryptic message).
      const company = await resolveAccount(db, { handle, id }, "company");
      const row = must(
        await db
          .from("job_listings")
          .insert({ company_id: company.id, title, description })
          .select("id, title, created_at")
          .single(),
      );
      return ok({ created: row, company: company.handle });
    }),
  );

  // ---------------------------------------------------------------- update_job_listing
  server.registerTool(
    "update_job_listing",
    {
      description:
        "Edit a job listing's title and/or description. (The NotLinkedIn website can't edit listings, only this server can.)",
      inputSchema: {
        id: z.string().uuid(),
        title: titleField.optional(),
        description: descriptionField.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    safe(async ({ id, title, description }) => {
      if (title === undefined && description === undefined) {
        throw new Error("Nothing to update: pass a title and/or description.");
      }
      const changes: Record<string, string> = {};
      if (title !== undefined) changes.title = title;
      if (description !== undefined) changes.description = description;

      const rows = must(
        await db.from("job_listings").update(changes).eq("id", id).select("id, title, created_at"),
      ) as unknown[];
      if (rows.length === 0) throw new Error(`No job listing with id ${id}.`);
      return ok({ updated: rows[0] });
    }),
  );

  // ---------------------------------------------------------------- delete_job_listing
  server.registerTool(
    "delete_job_listing",
    {
      description:
        "PERMANENTLY delete a job listing. Cannot be undone. Requires confirm: true. This is the only delete tool in the server.",
      inputSchema: {
        id: z.string().uuid(),
        confirm: z.literal(true).describe("Must be exactly true to proceed"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    safe(async ({ id }) => {
      // `.select()` after delete returns the deleted rows, so we can say what was removed.
      const rows = must(
        await db.from("job_listings").delete().eq("id", id).select("id, title, company_id"),
      ) as unknown[];
      if (rows.length === 0) throw new Error(`No job listing with id ${id}.`);
      return ok({ deleted: rows[0] });
    }),
  );
}
