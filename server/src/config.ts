import { z } from "zod";

const DEFAULT_PORT = 8080;
const DEFAULT_MONTHLY_TOKEN_CAP = 3_000_000;
const DEFAULT_GLOBAL_MONTHLY_TOKEN_CAP = 10_000_000;
const DEFAULT_SESSION_DAYS = 30;
const MIN_PROXY_KEY_LENGTH = 32;
const MAX_PROXY_HOPS = 5;

const configSchema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ANTHROPIC_API_KEY: z.string().min(1, "ANTHROPIC_API_KEY is required"),
  PORT: z.coerce.number().int().min(1).max(65535).default(DEFAULT_PORT),
  HOST: z.string().min(1).default("0.0.0.0"),
  MONTHLY_TOKEN_CAP: z.coerce.number().int().positive().default(DEFAULT_MONTHLY_TOKEN_CAP),
  GLOBAL_MONTHLY_TOKEN_CAP: z.coerce.number().int().positive().default(DEFAULT_GLOBAL_MONTHLY_TOKEN_CAP),
  // Comma-separated emails that may create an account. Unset or empty: nobody can sign up.
  SIGNUP_ALLOWLIST: z.string().default(""),
  SESSION_DAYS: z.coerce.number().int().positive().max(365).default(DEFAULT_SESSION_DAYS),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(MAX_PROXY_HOPS).default(0),
  // Shared with loupe-web. With it, loupe-web can pass each browser's IP so sign-in limits are per person.
  WEB_PROXY_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(MIN_PROXY_KEY_LENGTH).optional()),
});

export type Config = {
  databaseUrl: string;
  anthropicApiKey: string;
  port: number;
  host: string;
  monthlyTokenCap: number;
  globalMonthlyTokenCap: number;
  signupAllowlist: string[];
  sessionDays: number;
  trustedProxyHops: number;
  webProxyKey: string | undefined;
};

/** Splits a comma-separated email list, lowercased, blanks dropped. */
export function parseEmailList(raw: string): string[] {
  return raw
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email.length > 0);
}

/** Reads and validates the environment. Throws with every problem listed. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid config. ${problems.join("; ")}`);
  }
  const values = parsed.data;
  return {
    databaseUrl: values.DATABASE_URL,
    anthropicApiKey: values.ANTHROPIC_API_KEY,
    port: values.PORT,
    host: values.HOST,
    monthlyTokenCap: values.MONTHLY_TOKEN_CAP,
    globalMonthlyTokenCap: values.GLOBAL_MONTHLY_TOKEN_CAP,
    signupAllowlist: parseEmailList(values.SIGNUP_ALLOWLIST),
    sessionDays: values.SESSION_DAYS,
    trustedProxyHops: values.TRUSTED_PROXY_HOPS,
    webProxyKey: values.WEB_PROXY_KEY,
  };
}
