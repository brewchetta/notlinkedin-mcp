// Authentication for the hosted (HTTP) server.
//
// The server holds the Supabase service-role key and has write tools, so a public URL MUST
// be protected. Two ways in, both checked by `verifier`:
//
//  1. A static bearer token (`MCP_BEARER_TOKEN`)         -> Claude Code, `--header "Authorization: Bearer ..."`
//  2. OAuth 2.1 + PKCE with dynamic client registration  -> claude.ai / Claude Desktop custom connectors
//
// The OAuth part is a tiny single-owner authorization server: the "login" is a page that asks
// for `ADMIN_PASSCODE`. It is deliberately STATELESS: clients, auth codes, access tokens and
// refresh tokens are all HMAC-signed blobs (signed with `OAUTH_SIGNING_SECRET`), so nothing is
// stored and a Render restart / free-tier sleep never logs anyone out.
//
// Trade-offs of stateless: an auth code is single-use only in practice (60 s lifetime + PKCE,
// not tracked), and a token can't be revoked individually. To revoke everything, change
// `OAUTH_SIGNING_SECRET` (and `MCP_BEARER_TOKEN`) in the Render dashboard.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express, { type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const ACCESS_TOKEN_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60; // 30 days
const CODE_SECONDS = 60;
const LOGIN_PAGE_SECONDS = 10 * 60;

export type AuthConfig = {
  /** Long random string used to sign every token. */
  signingSecret: string;
  /** The passcode the owner types on the login page. */
  adminPasscode: string;
  /** Optional long random token for header-based clients such as Claude Code. */
  staticBearerToken?: string;
};

type Signed = { typ: string; exp?: number; [key: string]: unknown };

const now = () => Math.floor(Date.now() / 1000);
const b64url = (buf: Buffer) => buf.toString("base64url");

/** Constant-time string comparison (hashes first so the lengths always match). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function createAuth(config: AuthConfig) {
  if (config.signingSecret.length < 32) {
    throw new Error("OAUTH_SIGNING_SECRET must be at least 32 characters (use 64 hex chars).");
  }
  if (config.adminPasscode.length < 12) {
    throw new Error("ADMIN_PASSCODE must be at least 12 characters.");
  }

  // ---- signed blobs: base64url(json) + "." + base64url(hmac) -------------------------------
  const mac = (body: string) => createHmac("sha256", config.signingSecret).update(body).digest();

  function sign(payload: Signed): string {
    const body = b64url(Buffer.from(JSON.stringify(payload)));
    return `${body}.${b64url(mac(body))}`;
  }

  /** Returns the payload if the signature, type and expiry are all good; otherwise null. */
  function verify(token: string, typ: string): Signed | null {
    const [body, sig, extra] = token.split(".");
    if (!body || !sig || extra !== undefined) return null;
    const expected = mac(body);
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Signed;
      if (payload.typ !== typ) return null;
      if (typeof payload.exp === "number" && payload.exp < now()) return null;
      return payload;
    } catch {
      return null;
    }
  }

  // ---- clients (dynamic client registration, stored inside the client_id itself) -----------
  const clientSecretFor = (clientId: string) => b64url(mac(`client-secret:${clientId}`));

  function clientFromId(clientId: string): OAuthClientInformationFull | undefined {
    const p = verify(clientId, "client");
    if (!p) return undefined;
    const method = String(p.m);
    return {
      client_id: clientId,
      redirect_uris: p.ru as string[],
      client_name: p.n as string | undefined,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_secret: method === "none" ? undefined : clientSecretFor(clientId),
      client_secret_expires_at: 0, // 0 = never expires
    };
  }

  const clientsStore: OAuthRegisteredClientsStore = {
    getClient: clientFromId,
    registerClient(client) {
      const method = client.token_endpoint_auth_method ?? "client_secret_post";
      const client_id = sign({
        typ: "client",
        ru: client.redirect_uris.map(String),
        n: client.client_name,
        m: method,
      });
      return {
        ...client,
        client_id,
        client_id_issued_at: now(),
        client_secret: method === "none" ? undefined : clientSecretFor(client_id),
        client_secret_expires_at: 0,
      };
    },
  };

  // ---- token issuing ------------------------------------------------------------------------
  function issueTokens(clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const common = { cid: clientId, sc: scopes, res: resource };
    return {
      access_token: sign({ typ: "access", ...common, exp: now() + ACCESS_TOKEN_SECONDS }),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: sign({ typ: "refresh", ...common, exp: now() + REFRESH_TOKEN_SECONDS }),
      scope: scopes.join(" "),
    };
  }

  // ---- the OAuth provider the SDK router calls ----------------------------------------------
  const provider: OAuthServerProvider = {
    clientsStore,

    // Step 1: the SDK has already validated client_id + redirect_uri. Show the passcode page.
    // Everything the later steps need rides inside a signed "txn" so the form can't be tampered with.
    async authorize(client, params: AuthorizationParams, res: Response) {
      const txn = sign({
        typ: "txn",
        cid: client.client_id,
        ru: params.redirectUri,
        cc: params.codeChallenge,
        st: params.state,
        sc: params.scopes ?? [],
        res: params.resource?.href,
        exp: now() + LOGIN_PAGE_SECONDS,
      });
      sendLoginPage(res, txn, client.client_name, params.redirectUri);
    },

    async challengeForAuthorizationCode(client, authorizationCode) {
      const p = verify(authorizationCode, "code");
      if (!p || p.cid !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      return p.cc as string;
    },

    async exchangeAuthorizationCode(client, authorizationCode, _verifier, redirectUri) {
      const p = verify(authorizationCode, "code");
      if (!p || p.cid !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
      if (redirectUri && redirectUri !== p.ru) throw new InvalidGrantError("redirect_uri mismatch");
      return issueTokens(client.client_id, p.sc as string[], p.res as string | undefined);
    },

    async exchangeRefreshToken(client, refreshToken) {
      const p = verify(refreshToken, "refresh");
      if (!p || p.cid !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
      return issueTokens(client.client_id, p.sc as string[], p.res as string | undefined);
    },

    async verifyAccessToken(token): Promise<AuthInfo> {
      if (config.staticBearerToken && safeEqual(token, config.staticBearerToken)) {
        return { token, clientId: "static-bearer", scopes: [], expiresAt: now() + ACCESS_TOKEN_SECONDS };
      }
      const p = verify(token, "access");
      if (!p) throw new InvalidTokenError("Invalid or expired token");
      return {
        token,
        clientId: String(p.cid),
        scopes: (p.sc as string[]) ?? [],
        expiresAt: p.exp,
        resource: p.res ? new URL(String(p.res)) : undefined,
      };
    },
  };

  // ---- the passcode page + its form handler ---------------------------------------------------
  function sendLoginPage(res: Response, txn: string, clientName?: string, redirectUri?: string, error?: string) {
    const host = redirectUri ? new URL(redirectUri).host : "unknown";
    res
      .status(error ? 401 : 200)
      .set({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      })
      .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NotLinkedIn MCP: sign in</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1rem;color:#1a1a1a}
  input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem;margin-top:.5rem}
  button{cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:.9rem}
</style></head><body>
<h1>NotLinkedIn MCP</h1>
<p><strong>${escapeHtml(clientName || "An application")}</strong> (redirects to <code>${escapeHtml(host)}</code>)
wants admin access to the NotLinkedIn database through this server.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/login">
  <input type="hidden" name="txn" value="${escapeHtml(txn)}">
  <label>Admin passcode<input type="password" name="passcode" autocomplete="current-password" autofocus required></label>
  <button type="submit">Allow access</button>
</form>
<p class="muted">Only continue if you started this connection yourself.</p>
</body></html>`);
  }

  const loginRouter = express.Router();
  // Brute-force protection for the passcode (per client IP; needs `trust proxy` behind Render).
  // Applied to /login only: this router is mounted at the app root, so a router-wide limiter
  // would also throttle /mcp.
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
  });
  loginRouter.post("/login", loginLimiter, express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const txnToken = String(req.body?.txn ?? "");
    const passcode = String(req.body?.passcode ?? "");
    const txn = verify(txnToken, "txn");
    if (!txn) {
      res.status(400).type("text/plain").send("This sign-in page expired. Start the connection again.");
      return;
    }
    const client = clientFromId(String(txn.cid));
    if (!safeEqual(passcode, config.adminPasscode)) {
      sendLoginPage(res, txnToken, client?.client_name, String(txn.ru), "Wrong passcode.");
      return;
    }
    const code = sign({
      typ: "code",
      cid: txn.cid,
      ru: txn.ru,
      cc: txn.cc,
      sc: txn.sc,
      res: txn.res,
      exp: now() + CODE_SECONDS,
    });
    const target = new URL(String(txn.ru));
    target.searchParams.set("code", code);
    if (typeof txn.st === "string") target.searchParams.set("state", txn.st);
    res.set("Cache-Control", "no-store").redirect(302, target.href);
  });

  return { provider, loginRouter: loginRouter as RequestHandler };
}
