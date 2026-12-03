// Creates the one Supabase client the whole server shares.
//
// We use the SERVICE ROLE key, which bypasses Row Level Security. That is what lets
// Claude manage data across every account (create a listing for any company, count
// everything, ...). The trade-off: this key is as powerful as a database admin, so it
//   - lives only in `.env` (gitignored) and is never logged or returned by a tool,
//   - is used only by the scoped tools in `src/tools/` (no raw SQL tool exists).

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export function createDb(): SupabaseClient {
  // The URL is not a secret (it is in the web app's public config), so default to the
  // NotLinkedIn project; the env var only needs setting to point at a different project.
  const url = process.env.SUPABASE_URL || "https://cnmxvyipnuxmafvrtybh.supabase.co";
  // Accept the short name `SERVICE_ROLE_KEY` as well as the conventional long one.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SERVICE_ROLE_KEY;

  // Fail fast with a message that says exactly what to fix.
  if (!key || key === "your-service-role-key") {
    throw new Error(
      "Missing SUPABASE_SERVICE_ROLE_KEY. Put it in .env.local (or .env) next to package.json. " +
        "Supabase dashboard > Project Settings > API.",
    );
  }

  return createClient(url, key, {
    // A server has no browser session to remember or refresh.
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
