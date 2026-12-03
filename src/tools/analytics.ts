// Read-only tools that COUNT and GROUP data across the whole database.
//
// The tables are small, so we fetch the few columns we need and count in code (`tally`).
// PRIVACY: the only `people` columns used here are `account_id` and `location`. Never add
// `is_job_seeking` or `open_to_matches`: counting them would leak private choices.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { fetchAll, limitField, must, ok, safe, tally } from "../util.js";

// Table name -> a harmless column to count with (we never download row contents for counts).
const COUNT_TABLES: Record<string, string> = {
  accounts: "id",
  people: "account_id",
  companies: "account_id",
  work_experiences: "id",
  skills: "id",
  person_skills: "person_id",
  work_preferences: "id",
  job_listings: "id",
  job_postings: "jobyap_id",
  industry_images: "industry_key",
  company_news_cache: "name_key",
};

export function registerAnalyticsTools(server: McpServer, db: SupabaseClient) {
  // ----------------------------------------------------------- list_tables_overview
  server.registerTool(
    "list_tables_overview",
    {
      description: "Row count for every NotLinkedIn table. A quick health check of what's in the database.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const entries = await Promise.all(
        Object.entries(COUNT_TABLES).map(async ([table, col]) => {
          const res = await db.from(table).select(col, { count: "exact", head: true });
          return [table, res.error ? `error: ${res.error.message}` : (res.count ?? 0)] as const;
        }),
      );
      return ok(Object.fromEntries(entries));
    }),
  );

  // --------------------------------------------------------------------- stats_summary
  server.registerTool(
    "stats_summary",
    {
      description:
        "Overview numbers: accounts by type, people per location, job listings per company, and average listings per company.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const accounts = await fetchAll<{ account_type: string }>(db, "accounts", "account_type");
      const people = await fetchAll<{ location: string | null }>(db, "people", "location");
      const companies = await fetchAll<{ account_id: string; name: string }>(
        db,
        "companies",
        "account_id, name",
      );
      const listings = await fetchAll<{ company_id: string }>(db, "job_listings", "company_id");

      const nameById = new Map(companies.map((c) => [c.account_id, c.name]));
      return ok({
        accounts_by_type: tally(accounts.map((a) => a.account_type)),
        people_by_location: tally(people.map((p) => p.location), "(no location)"),
        total_job_listings: listings.length,
        job_listings_per_company: tally(listings.map((l) => nameById.get(l.company_id) ?? l.company_id)),
        companies_without_listings: companies
          .filter((c) => !listings.some((l) => l.company_id === c.account_id))
          .map((c) => c.name),
      });
    }),
  );

  // ---------------------------------------------------------------------- top_skills
  server.registerTool(
    "top_skills",
    {
      description: "The most common skills across all people profiles.",
      inputSchema: { limit: limitField },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ limit }) => {
      const skills = await fetchAll<{ id: string; name: string }>(db, "skills", "id, name");
      const links = await fetchAll<{ skill_id: string }>(db, "person_skills", "skill_id");
      const nameById = new Map(skills.map((s) => [s.id, s.name]));
      const top = tally(links.map((l) => nameById.get(l.skill_id) ?? "(unknown)")).slice(0, limit);
      return ok(top.map(({ key, count }) => ({ skill: key, people: count })));
    }),
  );

  // ------------------------------------------------------------ companies_by_industry
  server.registerTool(
    "companies_by_industry",
    {
      description: "How many companies are in each industry (companies with no industry are grouped as '(not set)').",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const companies = await fetchAll<{ industry: string | null }>(db, "companies", "industry");
      return ok(tally(companies.map((c) => c.industry)).map(({ key, count }) => ({ industry: key, companies: count })));
    }),
  );

  // --------------------------------------------------------------- job_listing_stats
  server.registerTool(
    "job_listing_stats",
    {
      description: "Job listing numbers: total, listings per company, and the most recently posted ones.",
      inputSchema: { recent: z.number().int().min(1).max(20).default(5).describe("How many recent listings to show") },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ recent }) => {
      const listings = await fetchAll<{ id: string; title: string; company_id: string; created_at: string }>(
        db,
        "job_listings",
        "id, title, company_id, created_at",
      );
      const companies = must(await db.from("companies").select("account_id, name")) as {
        account_id: string;
        name: string;
      }[];
      const nameById = new Map(companies.map((c) => [c.account_id, c.name]));

      return ok({
        total: listings.length,
        per_company: tally(listings.map((l) => nameById.get(l.company_id) ?? l.company_id)),
        most_recent: [...listings]
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(0, recent)
          .map((l) => ({ id: l.id, title: l.title, company: nameById.get(l.company_id), created_at: l.created_at })),
      });
    }),
  );
}
