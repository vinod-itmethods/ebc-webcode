import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import type { Request, Response } from "express";

// SESSION_SECRET must be set before "../lib/session" is imported (directly,
// or transitively via "./portal-login"), mirroring the pattern used in
// server/lib/session.spec.ts.
process.env.SESSION_SECRET =
  "test-portal-login-secret-0123456789abcdef0123456789";

// Mutable, configurable fake DB responses for the two portal login tables.
// `vi.mock` factories are hoisted above imports by Vitest, so any state they
// close over must itself be created via `vi.hoisted`.
const mockState = vi.hoisted(() => ({
  customer: {
    data: null as Record<string, unknown> | null,
    error: { code: "PGRST116" } as { code: string } | null,
  },
  provider: {
    data: null as Record<string, unknown> | null,
    error: { code: "PGRST116" } as { code: string } | null,
  },
}));

vi.mock("../lib/supabase", () => ({
  supabase: {
    from(table: string) {
      return {
        select() {
          return {
            eq() {
              return {
                single: async () =>
                  table === "portal_customer_logins"
                    ? mockState.customer
                    : mockState.provider,
              };
            },
          };
        },
      };
    },
  },
}));

import { handlePortalLogin } from "./portal-login";
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
  __resetSessionSecretForTests,
} from "../lib/session";

function resetMockState() {
  mockState.customer = { data: null, error: { code: "PGRST116" } };
  mockState.provider = { data: null, error: { code: "PGRST116" } };
}

function createMockReq(body: unknown): Request {
  return {
    body,
    headers: {},
    secure: false,
  } as unknown as Request;
}

interface MockRes {
  statusCode: number;
  body: unknown;
  cookies: string[];
  status(code: number): MockRes;
  json(payload: unknown): MockRes;
  append(name: string, value: string): MockRes;
}

function createMockRes(): MockRes {
  const res: MockRes = {
    statusCode: 0,
    body: undefined,
    cookies: [],
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
    append(name: string, value: string) {
      if (name === "Set-Cookie") {
        res.cookies.push(value);
      }
      return res;
    },
  };
  return res;
}

function getSessionCookieValue(res: MockRes): string | undefined {
  for (const cookie of res.cookies) {
    const [pair] = cookie.split(";");
    const [name, value] = pair.split("=");
    if (name === SESSION_COOKIE_NAME) return value;
  }
  return undefined;
}

describe("handlePortalLogin", () => {
  beforeAll(() => {
    __resetSessionSecretForTests();
  });

  beforeEach(() => {
    resetMockState();
  });

  it("rejects the former hardcoded provider backdoor credentials", async () => {
    const req = createMockReq({
      email: "test@provider.com",
      password: "test123",
    });
    const res = createMockRes();

    await handlePortalLogin(req, res as unknown as Response);

    expect(res.statusCode).toBe(401);
    expect(res.cookies).toHaveLength(0);
  });

  it("rejects the former hardcoded customer backdoor credentials", async () => {
    const req = createMockReq({
      email: "test@customer.com",
      password: "test123",
    });
    const res = createMockRes();

    await handlePortalLogin(req, res as unknown as Response);

    expect(res.statusCode).toBe(401);
    expect(res.cookies).toHaveLength(0);
  });

  it("logs in a real customer from the database and issues a session", async () => {
    mockState.customer = {
      data: {
        id: "cust-1",
        email: "alice@example.com",
        password_hash: "correct-horse",
        role: "customer",
        company_id: "company-1",
        created_at: new Date().toISOString(),
      },
      error: null,
    };

    const req = createMockReq({
      email: "alice@example.com",
      password: "correct-horse",
    });
    const res = createMockRes();

    await handlePortalLogin(req, res as unknown as Response);

    expect(res.statusCode).toBe(200);
    expect((res.body as any)?.user?.role).toBe("customer");
    expect((res.body as any)?.user?.id).toBe("cust-1");

    const cookieValue = getSessionCookieValue(res);
    expect(cookieValue).toBeDefined();
    const payload = verifySessionToken(cookieValue);
    expect(payload?.email).toBe("alice@example.com");
    expect(payload?.role).toBe("customer");
    expect(payload?.companyId).toBe("company-1");
  });

  it("logs in a real provider from the database when no customer row matches", async () => {
    // Customer lookup stays empty (default mockState), provider lookup hits.
    mockState.provider = {
      data: {
        id: "prov-1",
        email: "bob@vendor.com",
        password_hash: "super-secret",
        role: "provider",
        company_id: "vendor-a",
        created_at: new Date().toISOString(),
      },
      error: null,
    };

    const req = createMockReq({
      email: "bob@vendor.com",
      password: "super-secret",
    });
    const res = createMockRes();

    await handlePortalLogin(req, res as unknown as Response);

    expect(res.statusCode).toBe(200);
    expect((res.body as any)?.user?.role).toBe("provider");
    expect((res.body as any)?.user?.id).toBe("prov-1");

    const cookieValue = getSessionCookieValue(res);
    expect(cookieValue).toBeDefined();
    const payload = verifySessionToken(cookieValue);
    expect(payload?.email).toBe("bob@vendor.com");
    expect(payload?.role).toBe("provider");
    expect(payload?.companyId).toBe("vendor-a");
  });

  it("rejects a real account when the password is wrong, without issuing a session", async () => {
    mockState.customer = {
      data: {
        id: "cust-1",
        email: "alice@example.com",
        password_hash: "correct-horse",
        role: "customer",
        company_id: "company-1",
        created_at: new Date().toISOString(),
      },
      error: null,
    };

    const req = createMockReq({
      email: "alice@example.com",
      password: "wrong-password",
    });
    const res = createMockRes();

    await handlePortalLogin(req, res as unknown as Response);

    expect(res.statusCode).toBe(401);
    expect(res.cookies).toHaveLength(0);
  });

  it("returns 400 when email or password is missing", async () => {
    const res1 = createMockRes();
    await handlePortalLogin(
      createMockReq({ password: "something" }),
      res1 as unknown as Response,
    );
    expect(res1.statusCode).toBe(400);
    expect(res1.cookies).toHaveLength(0);

    const res2 = createMockRes();
    await handlePortalLogin(
      createMockReq({ email: "alice@example.com" }),
      res2 as unknown as Response,
    );
    expect(res2.statusCode).toBe(400);
    expect(res2.cookies).toHaveLength(0);
  });
});
