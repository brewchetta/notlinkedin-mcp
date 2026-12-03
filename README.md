# NotLinkedIn MCP server

An [MCP](https://modelcontextprotocol.io) server that lets Claude read and manage the same
Supabase database used by the NotLinkedIn app (project `NotLinkedIn`). It runs either locally
over stdio (Claude launches it as a child process) or hosted over HTTP (see
[Hosted deployment](#hosted-deployment-render)).

## Setup

1. Install and build:
   ```powershell
   npm install
   npm run build
   ```
2. Create `.env.local` (or `.env`; see `.env.example`) containing the **service_role** key as
   `SUPABASE_SERVICE_ROLE_KEY=...` (the short name `SERVICE_ROLE_KEY` also works). Get it from
   Supabase dashboard → Project Settings → API. `SUPABASE_URL` is optional: it defaults to the
   NotLinkedIn project. Both env files are gitignored.
3. Register it with Claude Code:
   ```powershell
   claude mcp add notlinkedin -- node "C:\Users\n\Desktop\Class Files Day\notlinkedin-mcp\dist\index.js"
   ```
   The server finds `.env` next to `package.json` regardless of the folder Claude starts it from.

Test it interactively with the MCP Inspector:
```powershell
npx @modelcontextprotocol/inspector node dist/index.js
```

## Tools

| Kind | Tool | What it does |
|------|------|--------------|
| Read | `list_tables_overview` | Row count of every table |
| Read | `search_companies`, `get_company` | Find companies; full company view with listings and headcount |
| Read | `search_people`, `get_person`, `list_skills` | Public profile data and skills |
| Read | `list_job_listings`, `get_job_listing` | Browse company job listings |
| Write | `create_job_listing` | Post a listing for a company |
| Write | `update_job_listing` | Edit title/description (the web app can't) |
| Write | `delete_job_listing` | Permanent delete, needs `confirm: true` |
| Write | `update_company` | Edit company profile fields and display name |
| Aggregate | `stats_summary`, `top_skills`, `companies_by_industry`, `job_listing_stats` | Counts and groupings |

Deliberately **not** included: raw SQL, creating/deleting accounts (those go through Supabase
Auth), editing handles / account types / avatars, and any delete other than job listings.

## Hosted deployment (Render)

The same tools can be served over the internet (Streamable HTTP at `/mcp`). Because the server
holds the service-role key and has write tools, **every request needs a token**; nothing is
reachable anonymously except `/healthz`.

How auth works (`src/auth.ts`):

- **Claude Code** sends a static token: `MCP_BEARER_TOKEN`.
- **claude.ai / Claude Desktop** use OAuth 2.1 (PKCE + dynamic client registration). Connecting
  opens a sign-in page that asks for `ADMIN_PASSCODE`. Tokens are signed, not stored, so server
  restarts and free-tier sleeps don't log you out. To revoke all access, change
  `OAUTH_SIGNING_SECRET` and `MCP_BEARER_TOKEN`.

### Deploy

1. Put the project in a **private** GitHub repo (`.env`, `.env.local`, `node_modules`, `dist` are
   gitignored).
2. Render dashboard > **New > Blueprint**, pick the repo (it reads `render.yaml`). Enter
   `SUPABASE_SERVICE_ROLE_KEY` and an `ADMIN_PASSCODE` (12+ characters) when asked. Render
   generates `OAUTH_SIGNING_SECRET` and `MCP_BEARER_TOKEN`; copy the latter from the service's
   Environment tab.
3. When it's live, check `https://<name>.onrender.com/healthz` returns `ok`.

The free plan sleeps after ~15 minutes idle, so the first request after a pause is slow
(30-60 s). Use the Starter plan to avoid that.

### Connect

Claude Code (replace the URL and token):
```powershell
claude mcp remove notlinkedin
claude mcp add --transport http notlinkedin https://<name>.onrender.com/mcp --header "Authorization: Bearer <MCP_BEARER_TOKEN>"
```

claude.ai and Claude Desktop: **Settings > Connectors > Add custom connector**, enter
`https://<name>.onrender.com/mcp`, click Connect, and type the `ADMIN_PASSCODE` on the page that
opens. (Desktop uses these same remote connectors; `claude_desktop_config.json` is for local
stdio servers only.)

### Run the HTTP server locally

Add `ADMIN_PASSCODE`, `OAUTH_SIGNING_SECRET` and `MCP_BEARER_TOKEN` to `.env.local` (see
`.env.example`), then `npm run build && npm start` (listens on port 3000). Claude Code:
`claude mcp add --transport http notlinkedin-local http://localhost:3000/mcp --header "Authorization: Bearer <MCP_BEARER_TOKEN>"`.
`npm run start:stdio` runs the local stdio version.

## Privacy

`people.is_job_seeking` and `people.open_to_matches` are private to their owners in the app.
The service-role key *can* read them, so this server never selects them: every query on `people`
lists its columns explicitly (see `PERSON_COLS` in `src/tools/people.ts`). Keep it that way.

## Security notes

- The service-role key bypasses Row Level Security. Never commit `.env` or paste the key into chat.
- Because the server can write with admin rights, review write-tool calls Claude proposes.

## Layout

```
src/server.ts         builds the MCP server and registers every tool (shared)
src/index.ts          local entry: stdio transport
src/http.ts           hosted entry: Streamable HTTP + auth (used by `npm start`)
src/auth.ts           OAuth + bearer-token authentication for the hosted server
src/supabase.ts       Supabase client (service role)
src/util.ts           result helpers, account lookup, counting helpers
src/tools/*.ts        companies, jobs, people, analytics
```
