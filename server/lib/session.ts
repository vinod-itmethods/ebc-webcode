import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";

/**
 * Stateless, signed, httpOnly session cookie implementation.
 *
 * Token format: base64url(JSON payload) + "." + base64url(HMAC-SHA256 signature)
 *
 * The payload is never trusted unless the signature verifies with a
 * timing-safe comparison, and the token has not expired.
 */

export const SESSION_COOKIE_NAME = "ebc_session";
const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // 8 hours

export type SessionRole = "customer" | "provider";

export interface SessionIdentity {
  email: string; // lowercased
  role: SessionRole;
  companyId: string | null;
  isAdmin: boolean;
}

export interface SessionPayload extends SessionIdentity {
  iat: number; // issued-at, seconds since epoch
  exp: number; // expiry, seconds since epoch
}

// ---------------------------------------------------------------------------
// Secret handling
// ---------------------------------------------------------------------------

const MIN_SECRET_LENGTH = 32;

function loadSecret(): string {
  const fromEnv = process.env.SESSION_SECRET;
  if (fromEnv && fromEnv.length >= MIN_SECRET_LENGTH) {
    return fromEnv;
  }

  // No usable secret configured. Generate a random per-process secret so
  // the server can still run, but warn loudly since this means sessions
  // will not survive a restart and cannot be shared across instances.
  console.warn(
    "[session] SESSION_SECRET is not set (or shorter than " +
      MIN_SECRET_LENGTH +
      " chars). Generating a random per-process secret. " +
      "Set SESSION_SECRET in production so sessions remain valid across restarts/instances.",
  );
  return crypto.randomBytes(32).toString("hex");
}

let cachedSecret: string | null = null;

function getSecret(): string {
  cachedSecret ??= loadSecret();
  return cachedSecret;
}

/**
 * Test-only helper to force the secret to be recomputed the next time it is
 * requested (e.g. after mutating process.env.SESSION_SECRET in a test).
 */
export function __resetSessionSecretForTests(): void {
  cachedSecret = null;
}

// ---------------------------------------------------------------------------
// Base64url helpers
// ---------------------------------------------------------------------------

function base64urlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

// ---------------------------------------------------------------------------
// Token creation / verification
// ---------------------------------------------------------------------------

function sign(data: string): string {
  const hmac = crypto.createHmac("sha256", getSecret());
  hmac.update(data);
  return base64urlEncode(hmac.digest());
}

export function createSessionToken(
  identity: SessionIdentity,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const payload: SessionPayload = {
    email: identity.email.toLowerCase(),
    role: identity.role,
    companyId: identity.companyId ?? null,
    isAdmin: identity.isAdmin,
    iat: nowSeconds,
    exp: nowSeconds + SESSION_MAX_AGE_SECONDS,
  };

  const encodedPayload = base64urlEncode(JSON.stringify(payload));
  const signature = sign(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(
  token: string | undefined | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): SessionPayload | null {
  if (!token || typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const expectedSignature = sign(encodedPayload);

  const providedBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expectedSignature, "utf8");

  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  let payload: SessionPayload;
  try {
    const json = base64urlDecode(encodedPayload).toString("utf8");
    payload = JSON.parse(json);
  } catch {
    return null;
  }

  if (
    !payload ||
    typeof payload.email !== "string" ||
    (payload.role !== "customer" && payload.role !== "provider") ||
    typeof payload.isAdmin !== "boolean" ||
    typeof payload.iat !== "number" ||
    typeof payload.exp !== "number"
  ) {
    return null;
  }

  if (payload.exp < nowSeconds) return null;

  return payload;
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

function isRequestSecure(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string" && proto.split(",")[0].trim() === "https") {
    return true;
  }
  return false;
}

function buildCookie(
  name: string,
  value: string,
  attrs: {
    maxAgeSeconds?: number;
    expireImmediately?: boolean;
    secure: boolean;
  },
): string {
  const segments = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax"];

  if (attrs.expireImmediately) {
    segments.push("Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  } else if (typeof attrs.maxAgeSeconds === "number") {
    segments.push(`Max-Age=${attrs.maxAgeSeconds}`);
  }

  if (attrs.secure) {
    segments.push("Secure");
  }

  return segments.join("; ");
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const parts = header.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

export function getSessionTokenFromRequest(req: Request): string | undefined {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME];
}

/**
 * Issue (set) a session cookie on the response for the given server-verified
 * identity. Must only be called after the server itself has authenticated
 * the user (e.g. verified a password) — never from client-supplied flags.
 */
export function issueSession(
  res: Response,
  req: Request,
  identity: SessionIdentity,
): void {
  const token = createSessionToken(identity);
  const secure =
    process.env.NODE_ENV === "production" || isRequestSecure(req);
  const cookie = buildCookie(SESSION_COOKIE_NAME, token, {
    maxAgeSeconds: SESSION_MAX_AGE_SECONDS,
    secure,
  });
  res.append("Set-Cookie", cookie);
}

/**
 * Clear the session cookie (logout).
 */
export function clearSession(res: Response, req: Request): void {
  const secure =
    process.env.NODE_ENV === "production" || isRequestSecure(req);
  const cookie = buildCookie(SESSION_COOKIE_NAME, "", {
    expireImmediately: true,
    secure,
  });
  res.append("Set-Cookie", cookie);
}

// ---------------------------------------------------------------------------
// Express middleware
// ---------------------------------------------------------------------------

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      session?: SessionIdentity | null;
    }
  }
}

/**
 * Parses and verifies the session cookie (if present) and stores the
 * trusted identity on res.locals.session. This value is derived solely
 * from the verified, signed cookie — it is never settable via request
 * body, query string, or arbitrary headers.
 */
export function attachSession(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = getSessionTokenFromRequest(req);
  const payload = verifySessionToken(token);

  if (payload) {
    res.locals.session = {
      email: payload.email,
      role: payload.role,
      companyId: payload.companyId,
      isAdmin: payload.isAdmin,
    };
  } else {
    res.locals.session = null;
  }

  next();
}

/**
 * Returns the trusted session identity for a request, or null if there is
 * none / it is invalid. Relies on attachSession having already run.
 */
export function getSession(req: Request, res: Response): SessionIdentity | null {
  return res.locals.session ?? null;
}

/**
 * Express middleware: requires a valid session. Responds 401 if absent.
 */
export function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const session = getSession(req, res);
  if (!session) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  next();
}

/**
 * Express middleware: requires a valid session AND admin privileges.
 * Responds 401 if no session, 403 if session exists but is not an admin.
 */
export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const session = getSession(req, res);
  if (!session) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  if (!session.isAdmin) {
    res.status(403).json({ error: "Admin access required" });
    return;
  }
  next();
}

/**
 * Server-side admin determination: verified email must end with
 * @itmethods.com (case-insensitive). This is the single source of truth
 * for admin status and must only ever be derived from a verified identity,
 * never from client-supplied fields.
 */
export function isAdminEmail(email: string): boolean {
  return email.toLowerCase().endsWith("@itmethods.com");
}
