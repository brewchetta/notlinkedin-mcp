// Hosted entry point: serves the MCP server over Streamable HTTP (for Render, etc.).
// Local/stdio use stays in src/index.ts.
//
//   POST /mcp      the MCP endpoint (requires a Bearer token: see src/auth.ts)
//   /authorize, /token, /register, /.well-known/*   OAuth endpoints for claude.ai / Desktop
//   POST /login    the passcode form behind /authorize
//   GET  /healthz  health check for the host (no auth, reveals nothing)
//
// Stateless: every request gets its own McpServer + transport, so there are no sessions to lose
// when the host restarts or sleeps.

import { fileURLToPath } from "node:url";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "dotenv";
import express from "express";
import { createAuth } from "./auth.js";
import { buildServer } from "./server.js";
import { createDb } from "./supabase.js";

// Local testing convenience; on Render the variables come from the dashboard and these files don't exist.
config({
  path: [".env.local", ".env"].map((f) => fileURLToPath(new URL(`../${f}`, import.meta.url))),
  quiet: true,
});

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. See .env.example.`);
  return value;
}

function main() {
  const db = createDb();

  const port = Number(process.env.PORT) || 3000;
  // Render sets RENDER_EXTERNAL_URL automatically; PUBLIC_URL overrides it (custom domain).
  const publicUrl = new URL(
    process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${port}`,
  );
  const mcpUrl = new URL("/mcp", publicUrl);

  const { provider, loginRouter } = createAuth({
    signingSecret: requireEnv("OAUTH_SIGNING_SECRET"),
    adminPasscode: requireEnv("ADMIN_PASSCODE"),
    staticBearerToken: process.env.MCP_BEARER_TOKEN || undefined,
  });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // Render terminates TLS in front of us; needed for per-IP rate limits

  app.get("/healthz", (_req, res) => {
    res.type("text/plain").send("ok");
  });

  // OAuth endpoints + discovery metadata (must be mounted at the root).
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "NotLinkedIn MCP",
    }),
  );
  app.use(loginRouter);

  const requireAuth = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  app.post("/mcp", requireAuth, express.json({ limit: "1mb" }), async (req, res) => {
    const server = buildServer(db);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("MCP request failed:", err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Stateless mode has no standalone SSE stream or sessions to delete.
  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  };
  app.get("/mcp", requireAuth, methodNotAllowed);
  app.delete("/mcp", requireAuth, methodNotAllowed);

  app.listen(port, "0.0.0.0", () => {
    console.error(`NotLinkedIn MCP server listening on port ${port} (public URL ${mcpUrl.href})`);
  });
}

try {
  main();
} catch (err) {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
}
