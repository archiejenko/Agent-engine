import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";

export interface AccessConfig {
  /** e.g. https://ejtech.cloudflareaccess.com */
  teamDomain: string | undefined;
  /** The Access application's AUD tag. */
  policyAud: string | undefined;
  /**
   * Review fix 5 (2026-12-14): Archie's email (the Worker's OWNER_EMAIL, set by Archie as a Worker
   * secret, never committed). A valid token for any other email is refused, so a too-wide Access policy
   * still can't get anyone else in. Unset → every request is refused (fail closed).
   */
  ownerEmail: string | undefined;
  /** Override the key set (tests). Defaults to the team's public certs. */
  jwks?: JWTVerifyGetKey;
}

const jwksCache = new Map<string, JWTVerifyGetKey>();

/**
 * Cloudflare Access check, done inside the Worker as well as at the edge (defence in depth).
 * Fails closed: if Access isn't configured, every request is refused.
 */
export function requireAccess(config: AccessConfig): MiddlewareHandler {
  return async (c, next) => {
    const { teamDomain, policyAud } = config;
    if (!teamDomain || !policyAud || !config.ownerEmail?.trim()) {
      return c.json({ error: "access_not_configured" }, 403);
    }
    const token = c.req.header("cf-access-jwt-assertion");
    if (!token) return c.json({ error: "missing_access_token" }, 403);

    let jwks = config.jwks ?? jwksCache.get(teamDomain);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
      jwksCache.set(teamDomain, jwks);
    }
    let email: string | null;
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer: teamDomain, audience: policyAud });
      email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : null;
    } catch {
      return c.json({ error: "invalid_access_token" }, 403);
    }
    // A service token (no email) or anyone but Archie is refused, whatever the Access policy allowed.
    if (!email || email !== config.ownerEmail.trim().toLowerCase())
      return c.json({ error: "not_owner" }, 403);
    // The ONLY place the acting user is set: from the verified token, never from a request header.
    c.set("accessEmail" as never, email as never);
    await next();
  };
}

/** The actor label for local Node runs, which have no Access in front of them. */
export const LOCAL_ACTOR = "archie (local dashboard)";

/** Context key the app sets on every request: which runtime is answering ("node" or "worker"). */
export const RUNTIME_KEY = "aeRuntime";

/** Thrown when a Worker request has no verified Access email to record as the actor (fail closed). */
export class NoVerifiedActorError extends Error {
  constructor() {
    super("no verified Access email on this request: refused rather than recorded as Archie");
    this.name = "NoVerifiedActorError";
  }
}

/**
 * Review fix 5: who is acting, for every decision and audit line. Only the email `requireAccess`
 * verified from the Access token (never the Access email header, which a request could carry itself).
 * Local Node runs have no Access and get LOCAL_ACTOR. Review follow-up (2026-12-14): on the Worker (or
 * wherever the runtime isn't known to be local Node) a missing email THROWS: nothing is ever recorded
 * as Archie without his verified token.
 */
// biome-ignore lint/suspicious/noExplicitAny: Hono context type is generic across runtimes.
export function actorOf(c: any): string {
  const v = c.get("accessEmail") as string | null | undefined;
  if (v) return v;
  if (c.get(RUNTIME_KEY) === "node") return LOCAL_ACTOR;
  throw new NoVerifiedActorError();
}
