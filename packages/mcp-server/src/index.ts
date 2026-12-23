import { createInterface } from "node:readline";
import {
  buildCritiquePostureMetadata,
  buildCrossFamilySkipReason,
  BUILTIN_DIALECT_PROFILES,
  type CritiquePostureMode,
  detectModelVendorFamily,
  type DialectProfile,
  evaluateCrossFamilyReview,
  formatBootstrapCharterMarkdown,
  formatGateReportMarkdown,
  formatRefractionMarkdown,
  GuardrailPresetIdSchema,
  InvariantCategorySchema,
  InvariantRuleSchema,
  InvariantSeveritySchema,
  type InvariantsFile,
  InvariantsFileSchema,
  type LlmProviderClient,
  loadDialectProfiles,
  MCP_PROTOCOL_VERSION,
  parseCustomGuardrailLines,
  parseInvariantsYaml,
  refractIdeaToInvariants,
  runSpecPrismGate,
  runWholeRepoAudit,
  serializeInvariantsYaml,
  SPECPRISM_CORE_VERSION,
} from "@specprism/core";
import { z } from "zod";
import {
  renderMcpPrompt,
  V3_MCP_PROMPT_NAMES,
  V3_MCP_PROMPTS,
} from "./prompts.js";
import {
  listMcpResourceTemplates,
  readMcpResource,
  V3_MCP_RESOURCE_TEMPLATE_URIS,
  V3_MCP_RESOURCE_URIS,
  V3_MCP_RESOURCES,
} from "./resources.js";

export {
  buildDualHarnessHooksGuideMarkdown,
  buildGuardrailPresetsResourceText,
  DIALECT_RESOURCE_URI_PREFIX,
  DIALECT_RESOURCE_URI_TEMPLATE,
  DUAL_HARNESS_HOOKS_RESOURCE_URI,
  listAvailableDialectFamilies,
  listMcpResourceTemplates,
  PRESETS_RESOURCE_URI,
  readMcpResource,
  SKILL_RESOURCE_URI,
  V3_MCP_RESOURCE_TEMPLATE_URIS,
  V3_MCP_RESOURCE_URIS,
  V3_MCP_RESOURCES,
} from "./resources.js";
export {
  renderMcpPrompt,
  V3_MCP_PROMPT_NAMES,
  V3_MCP_PROMPTS,
} from "./prompts.js";

const SUPPORTED_CLIENT_PROTOCOL_VERSIONS = new Set<string>([
  "2024-10-07",
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  MCP_PROTOCOL_VERSION,
]);

function negotiateInitializeProtocolVersion(requested: unknown): string {
  if (typeof requested !== "string" || !requested.trim()) {
    return MCP_PROTOCOL_VERSION;
  }
  const trimmed = requested.trim();
  if (SUPPORTED_CLIENT_PROTOCOL_VERSIONS.has(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("2024-") || trimmed.startsWith("2025-")) {
    return "2025-03-26";
  }
  return MCP_PROTOCOL_VERSION;
}

const McpEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0").default("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z
    .object({
      _meta: z
        .object({
          protocolVersion: z.string().default(MCP_PROTOCOL_VERSION),
          clientId: z.string().optional(),
          capabilities: z.record(z.string(), z.unknown()).optional(),
        })
        .optional(),
    })
    .passthrough()
    .optional(),
});

const RefractArgsSchema = z.object({
  ideaPrompt: z.string().trim().min(10, "ideaPrompt must be at least 10 characters.").max(8_000),
  projectName: z.string().trim().min(1).max(80).optional(),
  posture: z.enum(["adversarial", "standard"]).optional(),
  guardrailPresets: z.array(GuardrailPresetIdSchema).max(6).optional(),
  customGuardrails: z
    .union([z.array(z.string().max(1_000)).max(20), z.string().max(4_000)])
    .optional(),
  enableLlm: z.boolean().optional().default(true),
});

const AuditFileArgSchema = z.object({
  filePath: z.string().trim().min(1).max(240),
  content: z.string().max(120_000),
});

const GateArgsSchema = z
  .object({
    gitDiff: z
      .string()
      .max(120_000, "gitDiff must be 120,000 characters or fewer.")
      .optional(),
    auditFiles: z.array(AuditFileArgSchema).max(100).optional(),
    invariantsYaml: z.string().max(16_000).optional(),
    prClaims: z.string().max(8_000).optional(),
    enableLlm: z.boolean().optional().default(false),
    authorModel: z
      .string()
      .trim()
      .max(160, "authorModel must be 160 characters or fewer.")
      .optional(),
    differentFamilyOnly: z.boolean().optional().default(false),
  })
  .refine(
    (data) =>
      (typeof data.gitDiff === "string" && data.gitDiff.length >= 10) ||
      (Array.isArray(data.auditFiles) && data.auditFiles.length > 0),
    "Provide either gitDiff (at least 10 characters) or non-empty auditFiles."
  );

const LockInvariantArgsSchema = z.object({
  invariantsYaml: z.string().max(16_000).optional(),
  project: z.string().trim().min(1).max(80).optional(),
  id: z
    .string()
    .trim()
    .regex(/^INV-\d{3}$/, "Invariant ID must match INV-NNN (e.g. INV-001).")
    .optional(),
  category: InvariantCategorySchema,
  severity: InvariantSeveritySchema.optional().default("block"),
  paths: z.array(z.string().trim().min(1).max(200)).min(1).max(20).optional().default(["**"]),
  rule: z.string().trim().min(10, "rule must be at least 10 characters.").max(280),
  forbid_patterns: z
    .array(z.string().min(1).max(160, "forbid_patterns regex must be 160 characters or fewer."))
    .max(12)
    .optional(),
  require_negative_test: z.boolean().optional().default(false),
  rationale: z.string().trim().max(240).optional(),
});

export const V3_MCP_TOOL_NAMES = [
  "specprism_refract",
  "specprism_gate",
  "specprism_lock_invariant",
] as const;

export interface McpLlmResolveRequest {
  tool: "specprism_refract" | "specprism_gate";
  authorModel?: string;
  authorFamily?: string | null;
  differentFamilyOnly?: boolean;
}

export type ResolvedMcpLlm =
  | LlmProviderClient
  | {
      llm: LlmProviderClient;
      modelId?: string;
    };

export interface StatelessMcpHandlerOptions {
  actorUserId?: string | null;
  critiquePosture?: CritiquePostureMode;
  critiqueCustomRules?: string;
  skillMarkdown?: string;
  dialectsDir?: string;
  dialectProfiles?: readonly DialectProfile[];
  allowedOrigins?: string[];
  maxRequestBytes?: number;
  resolveLlm?: (request?: McpLlmResolveRequest) => Promise<ResolvedMcpLlm>;
}

export interface RunStdioMcpServerOptions extends StatelessMcpHandlerOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

function unwrapResolvedLlm(resolved: ResolvedMcpLlm): {
  llm: LlmProviderClient;
  modelId: string;
} {
  if ("llm" in resolved) {
    return {
      llm: resolved.llm,
      modelId: resolved.modelId?.trim() || resolved.llm.modelId,
    };
  }
  return {
    llm: resolved,
    modelId: resolved.modelId,
  };
}

const DEFAULT_CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS, HEAD",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID",
  "Cache-Control": "no-store",
};

function formatZodIssue(error: z.ZodError, fallback: string): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  const pathStr = issue.path
    .map((segment, idx) =>
      typeof segment === "number"
        ? `[${segment}]`
        : idx === 0
          ? String(segment)
          : `.${String(segment)}`
    )
    .join("");
  return pathStr ? `${pathStr}: ${issue.message}` : issue.message;
}

function sanitizeMcpErrorMessage(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:sk-or-v1-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{10,}|AQ\.[A-Za-z0-9._-]{8,}|AKIA[0-9A-Z]{16}|sp_(?:pat|inv)_[A-Za-z0-9_-]{6,})\b/g,
      "[REDACTED_KEY]"
    )
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .slice(0, 220);
}

function neutralizeFence(text: string): string {
  return text.replace(/```/g, "``\u200b`");
}

function isAllowedMcpOrigin(origin: string, allowedOrigins?: string[]): boolean {
  const clean = origin.trim().replace(/\/+$/, "");
  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.some((a) => a.replace(/\/+$/, "") === clean);
  }
  try {
    const parsed = new URL(clean);
    const h = parsed.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch {
    return false;
  }
}

function jsonRpcResponse(
  id: string | number | null | undefined,
  result: unknown,
  status = 200
): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, result },
    { status, headers: DEFAULT_CORS_HEADERS }
  );
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  status = 400
): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status, headers: DEFAULT_CORS_HEADERS }
  );
}

function computeNextInvariantId(invariants: InvariantsFile["invariants"]): string {
  let maxNum = 0;
  for (const inv of invariants) {
    const match = /^INV-(\d{3})$/.exec(inv.id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `INV-${String(maxNum + 1).padStart(3, "0")}`;
}

export const SPECPRISM_MCP_TOOLS = [
  {
    name: "specprism_refract",
    description:
      "Refract a rough software idea into 3 architectural forks, explicit v1 scope cuts, a commit-ready .specprism/invariants.yaml contract (with optional Pre-Prompt Guardrail presets and custom non-negotiable rules), and an Adversarial Bootstrap Charter.",
    inputSchema: {
      type: "object",
      required: ["ideaPrompt"],
      properties: {
        ideaPrompt: { type: "string", description: "Plain-English feature or app idea." },
        projectName: { type: "string", description: "Optional project slug (e.g. my-app)." },
        posture: {
          type: "string",
          enum: ["adversarial", "standard"],
          description: "Critique posture (defaults to adversarial peer).",
        },
        guardrailPresets: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "auth_fail_closed",
              "integer_money_math",
              "sandbox_demo_first",
              "single_db_zero_bloat",
              "no_mocked_core_tests",
              "zero_bypass_ci_gate",
            ],
          },
          description: "Pre-Prompt Guardrail presets always emitted as blocking INV-* rules.",
        },
        customGuardrails: {
          oneOf: [{ type: "array", items: { type: "string" } }, { type: "string" }],
          description: "Custom non-negotiable rules (array or newline-delimited string).",
        },
        enableLlm: {
          type: "boolean",
          description: "Use configured BYOK LLM when available; falls back to instant deterministic refraction.",
        },
      },
    },
  },
  {
    name: "specprism_gate",
    description:
      "Run SpecPrism v3 3-layer adversarial PR gate on a unified git diff (or whole-repo audit when auditFiles is provided) against optional .specprism/invariants.yaml rules. Layer 1 catches weakened/deleted assertions, mocked target modules, skipped tests, swallowed errors, unverified assumptions, blocking I/O in async, Demo/Prod mixing, and forbid_patterns ($0). Layer 3 (when enableLlm=true and BYOK configured) audits security, math, concurrency, claim mismatches, and bloat — capped at 3 findings and silent on PASS.",
    inputSchema: {
      type: "object",
      properties: {
        gitDiff: { type: "string", description: "Unified git diff to audit." },
        auditFiles: {
          type: "array",
          items: {
            type: "object",
            required: ["filePath", "content"],
            properties: {
              filePath: { type: "string" },
              content: { type: "string" },
            },
          },
          description: "Optional whole-repo file snapshot for cross-PR audit mode (instead of gitDiff).",
        },
        invariantsYaml: {
          type: "string",
          description: "Optional contents of .specprism/invariants.yaml.",
        },
        prClaims: {
          type: "string",
          description: "Optional PR title/description claims to compare against the diff in Layer 3.",
        },
        enableLlm: {
          type: "boolean",
          description: "Run Layer 3 adversarial peer LLM audit when configured (default false).",
        },
        authorModel: {
          type: "string",
          description:
            "Optional model ID that authored the diff (e.g. 'anthropic/claude-sonnet-4.5', 'openai/gpt-4.1', 'google/gemini-2.5-pro') used for cross-family reviewer routing and verification.",
        },
        differentFamilyOnly: {
          type: "boolean",
          default: false,
          description:
            "When true with enableLlm=true, require a Layer 3 reviewer from a different vendor family than authorModel; falls back deterministically (llmUsed=false) with an explicit llmSkippedReason if unavailable or if authorModel cannot be mapped to a known vendor family.",
        },
      },
    },
  },
  {
    name: "specprism_lock_invariant",
    description:
      "Upsert a single blocking or warning INV-NNN invariant into .specprism/invariants.yaml (creating the file if omitted) so a bug class or production lesson can never regress.",
    inputSchema: {
      type: "object",
      required: ["category", "rule"],
      properties: {
        invariantsYaml: {
          type: "string",
          description: "Existing .specprism/invariants.yaml content (optional).",
        },
        project: { type: "string", description: "Project slug used when initializing new YAML." },
        id: {
          type: "string",
          description: "Optional INV-NNN ID to update; auto-assigns the next sequential ID if omitted.",
        },
        category: {
          type: "string",
          enum: ["auth", "money_math", "concurrency", "api_contract", "test_integrity", "bloat"],
        },
        severity: { type: "string", enum: ["block", "warn"], default: "block" },
        paths: { type: "array", items: { type: "string" }, default: ["**"] },
        rule: { type: "string", description: "Concrete, enforceable rule (10-280 chars)." },
        forbid_patterns: {
          type: "array",
          items: { type: "string" },
          description: "Optional regex patterns forbidden in added diff lines.",
        },
        require_negative_test: { type: "boolean", default: false },
        rationale: { type: "string", description: "Optional short reason this invariant exists." },
      },
    },
  },
] as const;

export async function dispatchStatelessMcpJsonRpc(
  rawBody: unknown,
  options: StatelessMcpHandlerOptions = {}
): Promise<Response> {
  const parsed = McpEnvelopeSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request envelope.", 400);
  }

  const { id, method, params } = parsed.data;
  const activePostureMode: CritiquePostureMode = options.critiquePosture ?? "adversarial";
  const postureMeta = buildCritiquePostureMetadata({
    mode: activePostureMode,
    customRules: options.critiqueCustomRules,
  });

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return new Response(null, { status: 202, headers: DEFAULT_CORS_HEADERS });
  }

  if (method === "initialize") {
    const requestedVersion =
      (params as { protocolVersion?: unknown } | undefined)?.protocolVersion ??
      params?._meta?.protocolVersion;
    const protocolVersion = negotiateInitializeProtocolVersion(requestedVersion);
    return jsonRpcResponse(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        prompts: { listChanged: false },
        resources: { listChanged: false },
      },
      serverInfo: {
        name: "specprism-mcp",
        title: "SpecPrism v3 — Adversarial PR & Invariant Gate",
        version: SPECPRISM_CORE_VERSION,
      },
      instructions:
        "100% free MIT adversarial PR & invariant gate. Call specprism_refract before writing code to lock Pre-Prompt Guardrails and .specprism/invariants.yaml, specprism_gate before opening/merging a PR to catch fake tests, silent regressions, and bloat (max 3 findings, silent on PASS), and specprism_lock_invariant after any bug to prevent regressions. Operate in adversarial peer posture by default.",
      _meta: {
        critiquePosture: postureMeta,
      },
    });
  }

  if (method === "ping") {
    return jsonRpcResponse(id, {});
  }

  if (method === "tools/list") {
    return jsonRpcResponse(id, { tools: SPECPRISM_MCP_TOOLS });
  }

  if (method === "prompts/list") {
    return jsonRpcResponse(id, { prompts: V3_MCP_PROMPTS });
  }

  if (method === "prompts/get") {
    const name = String((params as { name?: unknown } | undefined)?.name ?? "");
    const rawArgs = (params as { arguments?: unknown } | undefined)?.arguments;
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    const rendered = renderMcpPrompt(name, args, postureMeta.directive);
    if (rendered) {
      return jsonRpcResponse(id, rendered);
    }
    return jsonRpcError(id, -32602, `Unknown prompt '${name}'.`, 400);
  }

  if (method === "resources/list") {
    return jsonRpcResponse(id, { resources: V3_MCP_RESOURCES });
  }

  if (method === "resources/templates/list") {
    const resourceTemplates = await listMcpResourceTemplates(options.dialectsDir);
    return jsonRpcResponse(id, { resourceTemplates });
  }

  if (method === "resources/read") {
    const rawUri = (params as { uri?: unknown } | undefined)?.uri;
    if (typeof rawUri !== "string" || !rawUri) {
      return jsonRpcError(id, -32602, "Missing or invalid resource 'uri'.", 400);
    }
    const resource = await readMcpResource(rawUri, {
      skillMarkdown: options.skillMarkdown,
      dialectsDir: options.dialectsDir,
    });
    if (resource.ok) {
      return jsonRpcResponse(id, { contents: resource.contents });
    }
    return jsonRpcError(id, resource.code, resource.message, resource.status);
  }

  if (method !== "tools/call") {
    return jsonRpcError(id, -32601, `Method '${method}' is not supported.`, 404);
  }

  const toolName = String((params as { name?: unknown } | undefined)?.name ?? "").trim();
  const toolArgs = (params as { arguments?: unknown } | undefined)?.arguments ?? {};

  if (toolName === "specprism_refract") {
    const parsedArgs = RefractArgsSchema.safeParse(toolArgs);
    if (!parsedArgs.success) {
      return jsonRpcError(
        id,
        -32602,
        formatZodIssue(parsedArgs.error, "Invalid specprism_refract arguments."),
        400
      );
    }

    const posture: CritiquePostureMode = parsedArgs.data.posture ?? activePostureMode;
    const callPostureMeta = buildCritiquePostureMetadata({
      mode: posture,
      customRules: options.critiqueCustomRules,
    });

    const customLines = Array.isArray(parsedArgs.data.customGuardrails)
      ? parseCustomGuardrailLines(parsedArgs.data.customGuardrails.join("\n"))
      : parsedArgs.data.customGuardrails
        ? parseCustomGuardrailLines(parsedArgs.data.customGuardrails)
        : [];

    let llm: LlmProviderClient | undefined;
    let llmUsed = false;
    let llmSkippedReason: string | undefined;
    if (parsedArgs.data.enableLlm) {
      if (!options.resolveLlm) {
        llmSkippedReason =
          "BYOK key required — sign in at https://spec-prism.app/settings, save a BYOK API key, and pass Authorization: Bearer sp_pat_*. Returning $0 deterministic output.";
      } else {
        try {
          const resolved = unwrapResolvedLlm(
            await options.resolveLlm({ tool: "specprism_refract" })
          );
          llm = resolved.llm;
          llmUsed = true;
        } catch (err) {
          llm = undefined;
          llmSkippedReason =
            err instanceof Error
              ? `BYOK key required (${sanitizeMcpErrorMessage(err.message)}). Returning $0 deterministic output.`
              : "BYOK key required — sign in at https://spec-prism.app/settings, save a BYOK API key, and pass Authorization: Bearer sp_pat_*. Returning $0 deterministic output.";
        }
      }
    }

    const result = await refractIdeaToInvariants({
      ideaPrompt: parsedArgs.data.ideaPrompt,
      projectName: parsedArgs.data.projectName,
      posture,
      guardrailPresets: parsedArgs.data.guardrailPresets,
      customGuardrails: customLines,
      llm,
    });
    const invariantsFile = InvariantsFileSchema.parse({
      version: 1,
      project: result.projectName,
      posture,
      max_pr_findings: 3,
      ...(result.assumptionsToVerify.length > 0
        ? { assumptions: result.assumptionsToVerify }
        : {}),
      invariants: result.starterInvariants,
    });
    const invariantsYaml = serializeInvariantsYaml(invariantsFile);
    const bootstrapCharter = formatBootstrapCharterMarkdown(result, invariantsYaml);
    const markdown = formatRefractionMarkdown(result);

    return jsonRpcResponse(id, {
      content: [
        {
          type: "text",
          text: `${callPostureMeta.directive}\n\n${markdown}\n\n### .specprism/invariants.yaml\n\`\`\`yaml\n${neutralizeFence(invariantsYaml)}\`\`\``,
        },
      ],
      structuredContent: {
        result,
        invariantsYaml,
        bootstrapCharter,
        llmUsed,
        ...(llmSkippedReason ? { llmSkippedReason } : {}),
        critiquePosture: callPostureMeta,
      },
    });
  }

  if (toolName === "specprism_gate") {
    const parsedArgs = GateArgsSchema.safeParse(toolArgs);
    if (!parsedArgs.success) {
      return jsonRpcError(
        id,
        -32602,
        formatZodIssue(parsedArgs.error, "Invalid specprism_gate arguments."),
        400
      );
    }

    let invariants: InvariantsFile | undefined;
    if (parsedArgs.data.invariantsYaml?.trim()) {
      try {
        invariants = parseInvariantsYaml(parsedArgs.data.invariantsYaml);
      } catch (err) {
        return jsonRpcError(
          id,
          -32602,
          err instanceof Error ? `Invalid invariantsYaml: ${err.message}` : "Invalid invariantsYaml.",
          400
        );
      }
    }

    const authorModel = parsedArgs.data.authorModel || undefined;
    const differentFamilyOnly = parsedArgs.data.differentFamilyOnly ?? false;
    const dialectProfiles =
      options.dialectProfiles ??
      (options.dialectsDir ? loadDialectProfiles(options.dialectsDir) : BUILTIN_DIALECT_PROFILES);
    const authorFamily = authorModel
      ? detectModelVendorFamily(authorModel, dialectProfiles)
      : null;

    let llm: LlmProviderClient | undefined;
    let llmUsed = false;
    let llmSkippedReason: string | undefined;
    let reviewerModel: string | null = null;
    let crossFamilyVerified = false;

    if (parsedArgs.data.enableLlm) {
      if (differentFamilyOnly && !authorModel) {
        llmSkippedReason = buildCrossFamilySkipReason({
          reason: "missing_author_model",
        });
      } else if (differentFamilyOnly && !authorFamily) {
        llmSkippedReason = buildCrossFamilySkipReason({
          reason: "unknown_author_model",
          authorModel,
        });
      } else if (!options.resolveLlm) {
        llmSkippedReason =
          "BYOK key required — sign in at https://spec-prism.app/settings, save a BYOK API key, and pass Authorization: Bearer sp_pat_*. Returning $0 deterministic output.";
      } else {
        try {
          const resolved = unwrapResolvedLlm(
            await options.resolveLlm({
              tool: "specprism_gate",
              authorModel,
              authorFamily,
              differentFamilyOnly,
            })
          );
          const evaluation = evaluateCrossFamilyReview({
            authorModel,
            reviewerModel: resolved.modelId,
            profiles: dialectProfiles,
          });
          if (differentFamilyOnly && !evaluation.crossFamilyVerified) {
            llm = undefined;
            llmUsed = false;
            reviewerModel = null;
            crossFamilyVerified = false;
            llmSkippedReason = buildCrossFamilySkipReason({
              reason: evaluation.sameFamily ? "same_family" : "unknown_reviewer_family",
              authorModel,
              authorFamily: evaluation.authorFamily,
              reviewerModel: resolved.modelId,
            });
          } else {
            llm = resolved.llm;
            llmUsed = true;
            reviewerModel = resolved.modelId;
            crossFamilyVerified = evaluation.crossFamilyVerified;
          }
        } catch (err) {
          llm = undefined;
          llmUsed = false;
          reviewerModel = null;
          crossFamilyVerified = false;
          const errCode =
            err && typeof err === "object" && "code" in err && typeof err.code === "string"
              ? err.code
              : undefined;
          if (errCode === "CROSS_FAMILY_UNAVAILABLE" || errCode === "UNKNOWN_AUTHOR_MODEL") {
            const msg = err instanceof Error ? sanitizeMcpErrorMessage(err.message) : "";
            llmSkippedReason = msg
              ? `${msg}${msg.endsWith(".") ? "" : "."} Returning $0 deterministic output.`
              : buildCrossFamilySkipReason({
                  reason:
                    errCode === "UNKNOWN_AUTHOR_MODEL"
                      ? "unknown_author_model"
                      : "no_cross_family_available",
                  authorModel,
                  authorFamily,
                });
          } else {
            llmSkippedReason =
              err instanceof Error
                ? `BYOK key required (${sanitizeMcpErrorMessage(err.message)}). Returning $0 deterministic output.`
                : "BYOK key required — sign in at https://spec-prism.app/settings, save a BYOK API key, and pass Authorization: Bearer sp_pat_*. Returning $0 deterministic output.";
          }
        }
      }
    }

    const report =
      parsedArgs.data.auditFiles && parsedArgs.data.auditFiles.length > 0
        ? await runWholeRepoAudit({
            files: parsedArgs.data.auditFiles,
            invariants,
            llm,
            reviewerModel: reviewerModel ?? undefined,
            authorModel,
            differentFamilyOnly,
            dialectProfiles,
          })
        : await runSpecPrismGate({
            gitDiff: parsedArgs.data.gitDiff ?? "",
            invariants,
            ...(parsedArgs.data.prClaims?.trim()
              ? { prClaims: parsedArgs.data.prClaims.trim() }
              : {}),
            llm,
            reviewerModel: reviewerModel ?? undefined,
            authorModel,
            differentFamilyOnly,
            dialectProfiles,
          });
    const markdown = formatGateReportMarkdown(report);

    return jsonRpcResponse(id, {
      content: [
        {
          type: "text",
          text: report.verdict === "PASS" ? markdown : `${postureMeta.directive}\n\n${markdown}`,
        },
      ],
      structuredContent: {
        report,
        markdown,
        llmUsed,
        reviewerModel,
        crossFamilyVerified,
        ...(llmSkippedReason ? { llmSkippedReason } : {}),
        critiquePosture: postureMeta,
      },
    });
  }

  if (toolName === "specprism_lock_invariant") {
    const parsedArgs = LockInvariantArgsSchema.safeParse(toolArgs);
    if (!parsedArgs.success) {
      return jsonRpcError(
        id,
        -32602,
        formatZodIssue(parsedArgs.error, "Invalid specprism_lock_invariant arguments."),
        400
      );
    }

    let doc: InvariantsFile;
    if (parsedArgs.data.invariantsYaml?.trim()) {
      try {
        doc = parseInvariantsYaml(parsedArgs.data.invariantsYaml);
      } catch (err) {
        return jsonRpcError(
          id,
          -32602,
          err instanceof Error ? `Invalid invariantsYaml: ${err.message}` : "Invalid invariantsYaml.",
          400
        );
      }
    } else {
      doc = InvariantsFileSchema.parse({
        version: 1,
        project: parsedArgs.data.project ?? "app",
        posture: activePostureMode,
        max_pr_findings: 3,
        invariants: [],
      });
    }

    const targetId = parsedArgs.data.id ?? computeNextInvariantId(doc.invariants);
    const rule = InvariantRuleSchema.parse({
      id: targetId,
      category: parsedArgs.data.category,
      severity: parsedArgs.data.severity,
      paths: parsedArgs.data.paths,
      rule: parsedArgs.data.rule,
      ...(parsedArgs.data.forbid_patterns ? { forbid_patterns: parsedArgs.data.forbid_patterns } : {}),
      require_negative_test: parsedArgs.data.require_negative_test,
      ...(parsedArgs.data.rationale ? { rationale: parsedArgs.data.rationale } : {}),
    });

    const existingIdx = doc.invariants.findIndex((i) => i.id === targetId);
    const nextInvariants = [...doc.invariants];
    const updatedExisting = existingIdx >= 0;
    if (updatedExisting) {
      nextInvariants[existingIdx] = rule;
    } else {
      nextInvariants.push(rule);
    }

    let nextDoc: InvariantsFile;
    let invariantsYaml: string;
    try {
      nextDoc = InvariantsFileSchema.parse({
        ...doc,
        ...(parsedArgs.data.project ? { project: parsedArgs.data.project } : {}),
        invariants: nextInvariants,
      });
      invariantsYaml = serializeInvariantsYaml(nextDoc);
    } catch (err) {
      return jsonRpcError(
        id,
        -32602,
        err instanceof Error ? err.message : "Invalid invariant rule.",
        400
      );
    }

    return jsonRpcResponse(id, {
      content: [
        {
          type: "text",
          text: `${updatedExisting ? "Updated" : "Locked"} ${rule.id} [${rule.severity}/${rule.category}] in .specprism/invariants.yaml (${nextDoc.invariants.length} total):\n\`\`\`yaml\n${neutralizeFence(invariantsYaml)}\`\`\``,
        },
      ],
      structuredContent: {
        invariant: rule,
        updatedExisting,
        totalInvariants: nextDoc.invariants.length,
        invariantsYaml,
        critiquePosture: postureMeta,
      },
    });
  }

  return jsonRpcError(
    id,
    -32601,
    `Unknown tool '${toolName}'. Available SpecPrism v3 tools: ${V3_MCP_TOOL_NAMES.join(", ")}.`,
    404
  );
}

/**
 * True when a client is trying to open the pre-2026-07-28 standalone SSE stream (`GET /mcp`).
 */
export function isSseStreamRequest(req: Request): boolean {
  return (
    req.method === "GET" &&
    (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream")
  );
}

export async function handleStatelessMcpRequest(
  req: Request,
  options: StatelessMcpHandlerOptions = {}
): Promise<Response> {
  const origin = req.headers.get("origin")?.trim();
  if (origin && !isAllowedMcpOrigin(origin, options.allowedOrigins)) {
    return jsonRpcError(null, -32003, "Forbidden Origin.", 403);
  }
  const corsHeaders = {
    ...DEFAULT_CORS_HEADERS,
    ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method === "DELETE") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method === "HEAD") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }
  if (isSseStreamRequest(req)) {
    // Any 200 here reads as a stream that closed at once, so SDK clients reconnect every second
    // for as long as they stay connected. 405 tells them that there is no stream to open.
    return Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32000,
          message: "Method Not Allowed: this stateless server offers no SSE stream. Use POST.",
        },
      },
      { status: 405, headers: { ...corsHeaders, Allow: "POST" } }
    );
  }
  if (req.method === "GET") {
    return Response.json(
      {
        name: "specprism-mcp",
        version: SPECPRISM_CORE_VERSION,
        protocolVersion: MCP_PROTOCOL_VERSION,
        transport: "streamable-http",
        tools: [...V3_MCP_TOOL_NAMES],
        prompts: [...V3_MCP_PROMPT_NAMES],
        resources: [...V3_MCP_RESOURCE_URIS],
        resourceTemplates: [...V3_MCP_RESOURCE_TEMPLATE_URIS],
      },
      { status: 200, headers: corsHeaders }
    );
  }

  const maxBytes = options.maxRequestBytes ?? 256 * 1024;
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return jsonRpcError(null, -32600, `Request body exceeds maximum allowed size (${maxBytes} bytes).`, 413);
  }

  let body: unknown = null;
  try {
    let rawText: string;
    if (req.body) {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return jsonRpcError(null, -32600, `Request body exceeds maximum allowed size (${maxBytes} bytes).`, 413);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      rawText = Buffer.concat(chunks).toString("utf8");
    } else {
      rawText = await req.text();
      if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
        return jsonRpcError(null, -32600, `Request body exceeds maximum allowed size (${maxBytes} bytes).`, 413);
      }
    }
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }
  if (body === null) {
    return jsonRpcError(null, -32700, "Invalid JSON body.", 400);
  }
  return dispatchStatelessMcpJsonRpc(body, options);
}

export async function runStdioMcpServer(
  options: RunStdioMcpServerOptions = {}
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`
      );
      continue;
    }
    const res = await dispatchStatelessMcpJsonRpc(parsed, options);
    if (res.status === 202) continue;
    const text = await res.text();
    if (text) {
      output.write(`${text}\n`);
    }
  }
}
