import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { ClaudeError, type ClaudeGateway } from "../src/claude.js";
import { loadConfig } from "../src/config.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import type { ProxyRequest } from "../src/messages.js";
import { argon2Hasher } from "../src/passwords.js";
import { prismaStore } from "../src/store.js";
import { hashSessionToken } from "../src/tokens.js";
import { TEST_DATABASE_URL } from "./global-setup.js";

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL }) });
const NOW = new Date("2026-11-12T12:00:00Z");
const PASSWORD = "correct horse battery";
const CAP = 1_000;
const GLOBAL_CAP = 1_200;
const ALLOWLIST = ["owner@example.test", "second@example.test"];

type FakeClaude = ClaudeGateway & { calls: ProxyRequest[]; failWith: ClaudeError | null };

function fakeClaude(): FakeClaude {
  const fake: FakeClaude = {
    calls: [],
    failWith: null,
    async create(request) {
      fake.calls.push(request);
      if (fake.failWith !== null) throw fake.failWith;
      return {
        message: { id: "msg_test", type: "message", role: "assistant", content: [] } as never,
        inputTokens: 300,
        outputTokens: 200,
      };
    },
  };
  return fake;
}

let claude: FakeClaude;
let app: FastifyInstance;

function validMessage(overrides: Record<string, unknown> = {}) {
  return {
    model: "claude-opus-5-5",
    max_tokens: 16_000,
    messages: [{ role: "user", content: "Six hooks" }],
    thinking: { type: "adaptive" },
    ...overrides,
  };
}

async function signUp(email = "owner@example.test"): Promise<string> {
  const response = await app.inject({ method: "POST", url: "/v1/accounts", payload: { email, password: PASSWORD } });
  expect(response.statusCode).toBe(201);
  return response.json<{ token: string }>().token;
}

const AUTH_ATTEMPTS_PER_MINUTE = 10;

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

beforeEach(async () => {
  await prisma.$executeRaw`TRUNCATE "Usage", "Session", "Account"`;
  claude = fakeClaude();
  app = buildApp({
    store: prismaStore(prisma),
    claude,
    hasher: argon2Hasher,
    monthlyTokenCap: CAP,
    globalMonthlyTokenCap: GLOBAL_CAP,
    signupAllowlist: ALLOWLIST,
    sessionDays: 90,
    now: () => NOW,
    logger: false,
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("accounts and sessions", () => {
  it("creates an account and stores only the token hash", async () => {
    const token = await signUp();
    const sessions = await prisma.session.findMany();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(hashSessionToken(token));
    expect(sessions[0]?.tokenHash).not.toBe(token);
    const account = await prisma.account.findFirstOrThrow();
    expect(account.passwordHash.startsWith("$argon2id$")).toBe(true);
  });

  it("normalises email and refuses a duplicate", async () => {
    await signUp("Owner@Example.test");
    const again = await app.inject({
      method: "POST",
      url: "/v1/accounts",
      payload: { email: "owner@example.test", password: PASSWORD },
    });
    expect(again.statusCode).toBe(409);
  });

  it("refuses sign-up for an email that isn't on the allowlist", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/accounts",
      payload: { email: "stranger@example.test", password: PASSWORD },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.type).toBe("permission_error");
    expect(await prisma.account.count()).toBe(0);
  });

  it("closes sign-up when the allowlist is empty but still signs existing accounts in", async () => {
    await signUp();
    const closed = buildApp({
      store: prismaStore(prisma),
      claude,
      hasher: argon2Hasher,
      monthlyTokenCap: CAP,
      globalMonthlyTokenCap: GLOBAL_CAP,
      signupAllowlist: [],
      sessionDays: 90,
      now: () => NOW,
      logger: false,
    });
    const signUpAttempt = await closed.inject({
      method: "POST",
      url: "/v1/accounts",
      payload: { email: "second@example.test", password: PASSWORD },
    });
    expect(signUpAttempt.statusCode).toBe(403);
    const signIn = await closed.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { email: "owner@example.test", password: PASSWORD },
    });
    expect(signIn.statusCode).toBe(201);
    await closed.close();
  });

  it("refuses a short password", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/v1/accounts",
      payload: { email: "owner@example.test", password: "short" },
    });
    expect(response.statusCode).toBe(400);
  });

  it("signs in with the right password only", async () => {
    await signUp();
    const wrong = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { email: "owner@example.test", password: "wrong password here" },
    });
    expect(wrong.statusCode).toBe(401);
    const unknown = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { email: "nobody@example.test", password: PASSWORD },
    });
    expect(unknown.statusCode).toBe(401);
    const right = await app.inject({
      method: "POST",
      url: "/v1/sessions",
      payload: { email: "owner@example.test", password: PASSWORD },
    });
    expect(right.statusCode).toBe(201);
  });

  it("signs out by deleting the session", async () => {
    const token = await signUp();
    expect((await app.inject({ method: "DELETE", url: "/v1/sessions", headers: bearer(token) })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) })).statusCode).toBe(401);
  });

  it("signs out everywhere", async () => {
    const first = await signUp();
    const second = (
      await app.inject({ method: "POST", url: "/v1/sessions", payload: { email: "owner@example.test", password: PASSWORD } })
    ).json<{ token: string }>().token;
    expect((await app.inject({ method: "DELETE", url: "/v1/sessions/all", headers: bearer(first) })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: bearer(first) })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: bearer(second) })).statusCode).toBe(401);
  });

  it("deletes an account only with its password", async () => {
    const token = await signUp();
    const wrong = await app.inject({
      method: "DELETE",
      url: "/v1/accounts",
      headers: bearer(token),
      payload: { password: "not the password" },
    });
    expect(wrong.statusCode).toBe(403);
    expect(await prisma.account.count()).toBe(1);
    const right = await app.inject({ method: "DELETE", url: "/v1/accounts", headers: bearer(token), payload: { password: PASSWORD } });
    expect(right.statusCode).toBe(204);
    expect(await prisma.account.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
    expect((await app.inject({ method: "DELETE", url: "/v1/accounts", payload: { password: PASSWORD } })).statusCode).toBe(401);
  });

  it("rejects an expired session", async () => {
    const token = await signUp();
    await prisma.session.updateMany({ data: { expiresAt: new Date("2026-11-01T00:00:00Z") } });
    expect((await app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) })).statusCode).toBe(401);
  });
});

describe("messages proxy", () => {
  it("needs a session", async () => {
    const response = await app.inject({ method: "POST", url: "/v1/messages", payload: validMessage() });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      type: "error",
      error: { type: "authentication_error", message: "Sign in again" },
    });
    expect(claude.calls).toHaveLength(0);
  });

  it("forwards a valid request with its allowed beta and counts tokens", async () => {
    const token = await signUp();
    const response = await app.inject({
      method: "POST",
      url: "/v1/messages?beta=true",
      headers: { ...bearer(token), "anthropic-beta": "server-side-fallback-2026-07-01" },
      payload: validMessage(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe("msg_test");
    expect(claude.calls[0]?.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(claude.calls[0]?.body.thinking).toEqual({ type: "adaptive" });
    const me = await app.inject({ method: "GET", url: "/v1/me", headers: bearer(token) });
    expect(me.json()).toEqual({ email: "owner@example.test", month: "2026-11", used: 500, cap: CAP });
  });

  it.each([
    ["another model", validMessage({ model: "claude-other" })],
    ["max_tokens over the cap", validMessage({ max_tokens: 64_000 })],
    ["streaming", validMessage({ stream: true })],
    ["no messages", validMessage({ messages: [] })],
    ["server tools", validMessage({ tools: [{ type: "web_search_20250305", name: "web_search" }] })],
    ["tool_choice", validMessage({ tool_choice: { type: "any" } })],
    ["remote MCP servers", validMessage({ mcp_servers: [{ type: "url", url: "https://example.test/mcp", name: "x" }] })],
    ["a container", validMessage({ container: "container_123" })],
    ["a service tier", validMessage({ service_tier: "auto" })],
    ["fast pricing", validMessage({ speed: "fast" })],
    ["a fallback list naming another model", validMessage({ fallbacks: [{ model: "claude-other" }] })],
  ])("rejects %s", async (_label, payload) => {
    const token = await signUp();
    const response = await app.inject({ method: "POST", url: "/v1/messages", headers: bearer(token), payload });
    expect(response.statusCode).toBe(400);
    expect(claude.calls).toHaveLength(0);
  });

  it("rejects a beta outside the allowlist", async () => {
    const token = await signUp();
    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { ...bearer(token), "anthropic-beta": "some-other-beta" },
      payload: validMessage(),
    });
    expect(response.statusCode).toBe(400);
  });

  it("stops at the monthly cap without retries", async () => {
    const token = await signUp();
    const headers = bearer(token);
    for (let call = 0; call < 2; call += 1) {
      expect((await app.inject({ method: "POST", url: "/v1/messages", headers, payload: validMessage() })).statusCode).toBe(200);
    }
    const capped = await app.inject({ method: "POST", url: "/v1/messages", headers, payload: validMessage() });
    expect(capped.statusCode).toBe(429);
    expect(capped.headers["x-should-retry"]).toBe("false");
    expect(claude.calls).toHaveLength(2);
  });

  it("forwards the default fallbacks Loupe sends", async () => {
    const token = await signUp();
    const response = await app.inject({
      method: "POST",
      url: "/v1/messages",
      headers: { ...bearer(token), "anthropic-beta": "server-side-fallback-2026-07-01" },
      payload: validMessage({ fallbacks: "default", system: "Sort photos", output_format: { type: "json_schema" } }),
    });
    expect(response.statusCode).toBe(200);
    expect(claude.calls[0]?.body.fallbacks).toBe("default");
  });

  it("stops every account at the server-wide monthly cap", async () => {
    const first = bearer(await signUp());
    const second = bearer(await signUp("second@example.test"));
    for (let call = 0; call < 2; call += 1) {
      expect((await app.inject({ method: "POST", url: "/v1/messages", headers: first, payload: validMessage() })).statusCode).toBe(200);
    }
    // 1,000 of the 1,200 server-wide tokens are used; one more call takes the total to 1,500.
    expect((await app.inject({ method: "POST", url: "/v1/messages", headers: second, payload: validMessage() })).statusCode).toBe(200);
    const capped = await app.inject({ method: "POST", url: "/v1/messages", headers: second, payload: validMessage() });
    expect(capped.statusCode).toBe(429);
    expect(capped.headers["x-should-retry"]).toBe("false");
    expect(claude.calls).toHaveLength(3);
  });

  it("passes the Claude status through without the body", async () => {
    const token = await signUp();
    claude.failWith = new ClaudeError(529, "overloaded_error");
    const response = await app.inject({ method: "POST", url: "/v1/messages", headers: bearer(token), payload: validMessage() });
    expect(response.statusCode).toBe(529);
    expect(response.json().error.type).toBe("overloaded_error");
  });
});

describe("health and config", () => {
  it("reports health", async () => {
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.json()).toEqual({ ok: true });
  });

  it("fails fast on bad config", () => {
    expect(() => loadConfig({ DATABASE_URL: "nope" })).toThrow(/DATABASE_URL.*ANTHROPIC_API_KEY/);
    const config = loadConfig({ DATABASE_URL: "postgresql://localhost/loupe", ANTHROPIC_API_KEY: "test" });
    expect(config.port).toBe(8080);
    expect(config.monthlyTokenCap).toBe(3_000_000);
    expect(config.globalMonthlyTokenCap).toBe(10_000_000);
    expect(config.signupAllowlist).toEqual([]);
    expect(config.trustedProxyHops).toBe(0);
    expect(config.sessionDays).toBe(30);
    expect(config.webProxyKey).toBeUndefined();
    expect(() =>
      loadConfig({ DATABASE_URL: "postgresql://localhost/loupe", ANTHROPIC_API_KEY: "test", WEB_PROXY_KEY: "short" }),
    ).toThrow(/WEB_PROXY_KEY/);
    const listed = loadConfig({
      DATABASE_URL: "postgresql://localhost/loupe",
      ANTHROPIC_API_KEY: "test",
      SIGNUP_ALLOWLIST: " Owner@Example.test, ,second@example.test ",
    });
    expect(listed.signupAllowlist).toEqual(["owner@example.test", "second@example.test"]);
  });

  it("rate limits each client IP behind one proxy hop", async () => {
    const proxied = buildApp({
      store: prismaStore(prisma),
      claude,
      hasher: argon2Hasher,
      monthlyTokenCap: CAP,
      globalMonthlyTokenCap: GLOBAL_CAP,
      signupAllowlist: ALLOWLIST,
      sessionDays: 90,
      trustedProxyHops: 1,
      now: () => NOW,
      logger: false,
    });
    const signIn = (client: string) =>
      proxied.inject({
        method: "POST",
        url: "/v1/sessions",
        remoteAddress: "10.0.0.1",
        headers: { "x-forwarded-for": client },
        payload: { email: "nobody@example.test", password: "short" },
      });
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= AUTH_ATTEMPTS_PER_MINUTE; attempt++) {
      statuses.push((await signIn("203.0.113.7")).statusCode);
    }
    expect(statuses.at(-1)).toBe(429);
    expect((await signIn("203.0.113.8")).statusCode).not.toBe(429);
    await proxied.close();
  });
});

describe("loupe-web client IPs", () => {
  const KEY = "k".repeat(40);

  async function attempts(proxied: FastifyInstance, headers: Record<string, string>): Promise<number> {
    const response = await proxied.inject({
      method: "POST",
      url: "/v1/sessions",
      remoteAddress: "10.0.0.9",
      headers,
      payload: { email: "nobody@example.test", password: "short" },
    });
    return response.statusCode;
  }

  function webApp(webProxyKey?: string): FastifyInstance {
    return buildApp({
      store: prismaStore(prisma),
      claude,
      hasher: argon2Hasher,
      monthlyTokenCap: CAP,
      globalMonthlyTokenCap: GLOBAL_CAP,
      signupAllowlist: ALLOWLIST,
      sessionDays: 90,
      ...(webProxyKey === undefined ? {} : { webProxyKey }),
      now: () => NOW,
      logger: false,
    });
  }

  it("limits each browser separately when loupe-web sends the shared key", async () => {
    const proxied = webApp(KEY);
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= AUTH_ATTEMPTS_PER_MINUTE; attempt++) {
      statuses.push(await attempts(proxied, { "x-loupe-proxy-key": KEY, "x-loupe-client-ip": "203.0.113.7" }));
    }
    expect(statuses.at(-1)).toBe(429);
    expect(await attempts(proxied, { "x-loupe-proxy-key": KEY, "x-loupe-client-ip": "203.0.113.8" })).not.toBe(429);
    await proxied.close();
  });

  it("ignores a client IP sent with a wrong key or no key configured", async () => {
    for (const proxied of [webApp(KEY), webApp()]) {
      const statuses: number[] = [];
      for (let attempt = 0; attempt <= AUTH_ATTEMPTS_PER_MINUTE; attempt++) {
        const client = `203.0.113.${attempt + 1}`;
        statuses.push(await attempts(proxied, { "x-loupe-proxy-key": "w".repeat(40), "x-loupe-client-ip": client }));
      }
      expect(statuses.at(-1)).toBe(429);
      await proxied.close();
    }
  });
});
