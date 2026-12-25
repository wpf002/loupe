import { z } from "zod";

export const ALLOWED_MODELS = ["claude-opus-5-5"] as const;
export const ALLOWED_BETAS = ["server-side-fallback-2026-07-01"] as const;
export const MAX_TOKENS_CAP = 16_000;

/**
 * Fields that would let a caller spend outside the token cap or reach other systems
 * through the server's key: server tools (web search, code execution), remote MCP
 * servers, containers, and priority or fast pricing. Loupe sends none of them.
 */
export const FORBIDDEN_FIELDS = [
  "tools",
  "tool_choice",
  "mcp_servers",
  "container",
  "context_management",
  "service_tier",
  "speed",
] as const;

const bodySchema = z
  .looseObject({
    model: z.enum(ALLOWED_MODELS),
    max_tokens: z.number().int().positive().max(MAX_TOKENS_CAP),
    messages: z.array(z.unknown()).min(1),
    stream: z.literal(false).optional(),
    // Loupe sends "default". A list could name another model and skip the model allowlist.
    fallbacks: z.literal("default").optional(),
  })
  .superRefine((body, context) => {
    for (const field of FORBIDDEN_FIELDS) {
      if (field in body) context.addIssue({ code: "custom", path: [field], message: "Not allowed" });
    }
  });

const betasSchema = z.array(z.enum(ALLOWED_BETAS));

export type ProxyRequest = {
  body: z.infer<typeof bodySchema>;
  betas: Array<(typeof ALLOWED_BETAS)[number]>;
};

export type ParseResult = { ok: true; request: ProxyRequest } | { ok: false; message: string };

function splitBetaHeader(header: string | string[] | undefined): string[] {
  const joined = Array.isArray(header) ? header.join(",") : (header ?? "");
  return joined
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
}

/** Checks a /v1/messages request against the model, beta and max_tokens limits. */
export function parseProxyRequest(body: unknown, betaHeader: string | string[] | undefined): ParseResult {
  const parsedBody = bodySchema.safeParse(body);
  if (!parsedBody.success) {
    const fields = parsedBody.error.issues.map((issue) => issue.path.join(".") || "body");
    return { ok: false, message: `Invalid request fields: ${[...new Set(fields)].join(", ")}` };
  }
  const parsedBetas = betasSchema.safeParse(splitBetaHeader(betaHeader));
  if (!parsedBetas.success) {
    return { ok: false, message: "Beta not allowed" };
  }
  return { ok: true, request: { body: parsedBody.data, betas: parsedBetas.data } };
}
