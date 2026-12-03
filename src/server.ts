// Builds the MCP server (all tools registered). Shared by the local stdio entry point
// (src/index.ts) and the hosted HTTP entry point (src/http.ts), so both expose the same tools.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { registerAnalyticsTools } from "./tools/analytics.js";
import { registerCompanyTools } from "./tools/companies.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerPeopleTools } from "./tools/people.js";

export function buildServer(db: SupabaseClient): McpServer {
  const server = new McpServer({ name: "notlinkedin", version: "0.1.0" });

  registerCompanyTools(server, db);
  registerJobTools(server, db);
  registerPeopleTools(server, db);
  registerAnalyticsTools(server, db);

  return server;
}
