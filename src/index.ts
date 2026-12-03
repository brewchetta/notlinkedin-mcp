// Local entry point: talks to Claude over stdio (Claude launches this as a child process).
// For the hosted version see src/http.ts.
//
// How it works: Claude (the MCP "client") launches this program as a child process and
// exchanges JSON messages with it through stdin/stdout. That's why we must NEVER print
// anything else to stdout (console.log would corrupt the protocol). All our own logging
// goes to stderr with console.error.

import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config } from "dotenv";
import { buildServer } from "./server.js";
import { createDb } from "./supabase.js";

// Load `.env` from the project folder (one level above `dist/`), no matter which
// directory Claude launched us from. `quiet: true` stops dotenv printing a banner
// to stdout, which would break the protocol.
// `.env.local` is read first (dotenv never overrides a value that is already set), then `.env`.
config({
  path: [".env.local", ".env"].map((f) => fileURLToPath(new URL(`../${f}`, import.meta.url))),
  quiet: true,
});

async function main() {
  const server = buildServer(createDb());
  await server.connect(new StdioServerTransport());
  console.error("NotLinkedIn MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
