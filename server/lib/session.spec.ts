import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef0123456789";

import {
  createSessionToken,
  verifySessionToken,
  SESSION_COOKIE_NAME,
  __resetSessionSecretForTests,
} from "./session";
import { createServer } from "../index";

const admin = {
  email: "admin@itmethods.com",
  role: "customer" as const,
  companyId: null,
  isAdmin: true,
};
const customer = {
  email: "alice@example.com",
  role: "customer" as const,
  companyId: null,
  isAdmin: false,
};
const provider = {
  email: "bob@vendor.com",
  role: "provider" as const,
  companyId: "vendor-a",
  isAdmin: false,
};

function cookieFor(identity: typeof admin | typeof customer | typeof provider) {
  return `${SESSION_COOKIE_NAME}=${createSessionToken(identity)}`;
}

describe("session tokens", () => {
  beforeAll(() => __resetSessionSecretForTests());

  it("round-trips a signed token", () => {
    const token = createSessionToken(customer);
    const payload = verifySessionToken(token);
    expect(payload?.email).toBe("alice@example.com");
    expect(payload?.isAdmin).toBe(false);
  });

  it("rejects a tampered payload", () => {
    const token = createSessionToken(customer);
    const [, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...customer, isAdmin: true, iat: 0, exp: 9e9 }),
    ).toString("base64url");
    expect(verifySessionToken(`${forged}.${sig}`)).toBeNull();
  });

  it("rejects a tampered signature", () => {
    const token = createSessionToken(customer);
    const [payload] = token.split(".");
    expect(verifySessionToken(`${payload}.AAAA`)).toBeNull();
  });

  it("rejects expired tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    const token = createSessionToken(customer, now - 9 * 60 * 60);
    expect(verifySessionToken(token, now)).toBeNull();
  });

  it("returns null for missing or malformed tokens", () => {
    expect(verifySessionToken(undefined)).toBeNull();
    expect(verifySessionToken("")).toBeNull();
    expect(verifySessionToken("not-a-token")).toBeNull();
  });
});

describe("route enforcement", () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    __resetSessionSecretForTests();
    const app = createServer();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("ignores a forged adminEmail query parameter", async () => {
    const res = await fetch(
      `${base}/api/admin/audit-logs?adminEmail=attacker@itmethods.com`,
    );
    expect(res.status).toBe(401);
  });

  it("ignores a forged x-admin-email header", async () => {
    const res = await fetch(`${base}/api/admin/timeline-events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-admin-email": "attacker@itmethods.com",
      },
      body: JSON.stringify({ customerEmail: "x@y.com", title: "t" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects forged adminEmail body fields on admin mutations", async () => {
    for (const path of [
      "/api/admin/customers/approve",
      "/api/admin/customers/reject",
      "/api/admin/customers/remove",
      "/api/admin/portal-login",
      "/api/custom-providers",
      "/api/custom-providers/delete",
      "/api/portal-login/clear-reset-request",
      "/api/admin/partner-requests/update",
    ]) {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-admin-email": "attacker@itmethods.com",
        },
        body: JSON.stringify({
          adminEmail: "attacker@itmethods.com",
          customerEmail: "x@y.com",
        }),
      });
      expect(res.status, path).toBe(401);
    }
  });

  it("returns 403 for a non-admin session on admin routes", async () => {
    for (const path of [
      "/api/admin/customers",
      "/api/submissions",
      "/api/admin/partner-requests",
      "/api/portal-login/reset-requests",
    ]) {
      const res = await fetch(
        `${base}${path}?adminEmail=attacker@itmethods.com`,
        { headers: { Cookie: cookieFor(customer) } },
      );
      expect(res.status, path).toBe(403);
    }
  });

  it("lets an admin session past the gate", async () => {
    const res = await fetch(`${base}/api/portal-login/reset-requests`, {
      headers: { Cookie: cookieFor(admin) },
    });
    expect(res.status).toBe(200);
  });

  it("enforces ownership on customer profile and timeline reads", async () => {
    const unauth = await fetch(
      `${base}/api/customer-profile?email=victim@example.com`,
    );
    expect(unauth.status).toBe(401);

    const profile = await fetch(
      `${base}/api/customer-profile?email=victim@example.com`,
      { headers: { Cookie: cookieFor(customer) } },
    );
    expect(profile.status).toBe(403);

    const timeline = await fetch(
      `${base}/api/timeline-events?email=victim@example.com`,
      { headers: { Cookie: cookieFor(customer) } },
    );
    expect(timeline.status).toBe(403);
  });

  it("enforces ownership on provider profile writes", async () => {
    const unauth = await fetch(`${base}/api/provider-profile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "vendor-b" }),
    });
    expect(unauth.status).toBe(401);

    const other = await fetch(`${base}/api/provider-profile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieFor(provider),
      },
      body: JSON.stringify({ providerId: "vendor-b" }),
    });
    expect(other.status).toBe(403);
  });

  it("only allows changing the session owner's password", async () => {
    const res = await fetch(`${base}/api/portal-login/change-password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieFor(customer),
      },
      body: JSON.stringify({
        email: "victim@example.com",
        currentPassword: "x",
        newPassword: "y",
      }),
    });
    expect(res.status).toBe(403);
  });

  it("reports the verified session and clears it on logout", async () => {
    const none = await fetch(`${base}/api/session`);
    expect(none.status).toBe(401);

    const me = await fetch(`${base}/api/session`, {
      headers: { Cookie: cookieFor(admin) },
    });
    expect(me.status).toBe(200);
    const body = await me.json();
    expect(body.user.email).toBe("admin@itmethods.com");
    expect(body.user.isAdmin).toBe(true);

    const out = await fetch(`${base}/api/logout`, { method: "POST" });
    expect(out.status).toBe(200);
    const setCookie = out.headers.get("set-cookie") || "";
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("Max-Age=0");
    expect(setCookie).toContain("HttpOnly");
  });

  it("does not emit permissive CORS headers for foreign origins", async () => {
    const res = await fetch(`${base}/api/ping`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});
