// Tools about PEOPLE accounts and the skills vocabulary.
//
// PRIVACY: the `people` table has two private flags, `is_job_seeking` and `open_to_matches`.
// The service-role key CAN read them, so this file protects them by always listing the
// columns we want (PERSON_COLS) and never selecting "everything". Do not add those two
// columns here, and never group or filter by them.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { contains, limitField, must, ok, resolveAccount, safe, tally } from "../util.js";

// Public profile columns only. (No private flags, no bg_* photo columns.)
const PERSON_COLS = "account_id, headline, bio, looking_for, location, industry";

export function registerPeopleTools(server: McpServer, db: SupabaseClient) {
  // ------------------------------------------------------------------- search_people
  server.registerTool(
    "search_people",
    {
      description:
        "Search people by name/handle, location or a skill (all optional, case-insensitive 'contains'). " +
        "Returns public profile fields plus skill names.",
      inputSchema: {
        query: z.string().optional().describe("Matches display name"),
        location: z.string().optional(),
        skill: z.string().optional().describe("Only people who have a skill whose name contains this"),
        limit: limitField,
      },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ query, location, skill, limit }) => {
      let q = db
        .from("people")
        .select(`${PERSON_COLS}, accounts!inner(handle, display_name)`)
        .limit(limit);
      if (query) q = q.ilike("accounts.display_name", contains(query));
      if (location) q = q.ilike("location", contains(location));

      if (skill) {
        // Step 1: find matching skill ids. Step 2: find the people who have any of them.
        const skills = must(await db.from("skills").select("id").ilike("name", contains(skill))) as {
          id: string;
        }[];
        const links = must(
          await db
            .from("person_skills")
            .select("person_id")
            .in("skill_id", skills.map((s) => s.id)),
        ) as { person_id: string }[];
        q = q.in("account_id", [...new Set(links.map((l) => l.person_id))]);
      }

      const people = must(await q) as { account_id: string }[];

      // Attach each person's skill names (one extra query for all of them).
      const links = must(
        await db
          .from("person_skills")
          .select("person_id, skills(name)")
          .in("person_id", people.map((p) => p.account_id)),
      ) as unknown as { person_id: string; skills: { name: string } | null }[];

      return ok(
        people.map((p) => ({
          ...p,
          skills: links
            .filter((l) => l.person_id === p.account_id)
            .map((l) => l.skills?.name)
            .filter(Boolean),
        })),
      );
    }),
  );

  // --------------------------------------------------------------------- get_person
  server.registerTool(
    "get_person",
    {
      description:
        "Full public profile for one person by handle: headline, bio, work experience, skills and work preferences (likes/dislikes).",
      inputSchema: { handle: z.string().min(2).max(39) },
      annotations: { readOnlyHint: true },
    },
    safe(async ({ handle }) => {
      const account = await resolveAccount(db, { handle }, "person");

      const profile = must(
        await db.from("people").select(PERSON_COLS).eq("account_id", account.id).single(),
      ) as Record<string, unknown>;
      const experience = must(
        await db
          .from("work_experiences")
          .select("company_name, company_id, title, employment_type, start_date, end_date, description")
          .eq("person_id", account.id)
          .order("start_date", { ascending: false }),
      );
      const skillRows = must(
        await db.from("person_skills").select("skills(name)").eq("person_id", account.id),
      ) as unknown as { skills: { name: string } | null }[];
      const preferences = must(
        await db.from("work_preferences").select("kind, label").eq("person_id", account.id),
      );

      return ok({
        handle: account.handle,
        display_name: account.display_name,
        ...profile,
        work_experience: experience,
        skills: skillRows.map((r) => r.skills?.name).filter(Boolean),
        work_preferences: preferences,
      });
    }),
  );

  // --------------------------------------------------------------------- list_skills
  server.registerTool(
    "list_skills",
    {
      description: "List every skill in the vocabulary with how many people have it, most common first.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    safe(async () => {
      const skills = must(await db.from("skills").select("id, name")) as { id: string; name: string }[];
      const links = must(await db.from("person_skills").select("skill_id")) as { skill_id: string }[];
      const counts = tally(links.map((l) => l.skill_id));
      const countById = new Map(counts.map((c) => [c.key, c.count]));
      return ok(
        skills
          .map((s) => ({ name: s.name, people: countById.get(s.id) ?? 0 }))
          .sort((a, b) => b.people - a.people || a.name.localeCompare(b.name)),
      );
    }),
  );
}
