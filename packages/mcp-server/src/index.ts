import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import {
  applyRedTeamHardeningPatches,
  auditGitDiffAgainstSpec,
  type BrownfieldSourceFile,
  BUILTIN_DIALECT_PROFILES,
  compileAgentHandoffPrompt,
  compileFailingBugTickets,
  compileIssueTrackerBacklog,
  compileUatRepairPrompt,
  computeDeterministicSpecDelta,
  exportSpecBundleFiles,
  formatDiffAuditMarkdown,
  importExternalMarkdownSpec,
  ingestUatReport,
  type LlmProviderClient,
  lockStage1Assumptions,
  MCP_PROTOCOL_VERSION,
  normalizePushedSurfaceJson,
  redTeamSpecAdversarially,
  type RepoSurfaceContext,
  reverseExtractBrownfieldSpec,
  selectRivalAdversaryDialect,
  type SocraticTriage,
  SocraticTriageSchema,
  SPECPRISM_CORE_VERSION,
  type SpecIterationDocument,
  SpecIterationDocumentSchema,
  type StatelessMcpRequestState,
  StatelessMcpRequestStateSchema,
  type UatVerificationRun,
  verifySpecTraceability,
} from "@specprism/core";
import { z } from "zod";

const DEFAULT_SIGNING_SECRET = "specprism-stateless-mcp-default-hmac-secret-32b";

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

const McpStatelessEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0").default("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z
    .object({
      _meta: z
        .object({
          protocolVersion: z.string().default(MCP_PROTOCOL_VERSION),
          clientId: z.string().optional(),
          capabilities: z.record(z.unknown()).optional(),
        })
        .optional(),
      requestState: z.unknown().optional(),
    })
    .passthrough()
    .optional(),
});

export interface SpecPrismBoardActionInput {
  action:
    | "get_overview"
    | "list_cards"
    | "claim_card"
    | "get_contract"
    | "report_progress"
    | "reconcile_delta"
    | "submit_uat"
    | "propose_signal"
    | "create_fast_track";
  workspaceSlug: string;
  status?: "scoping" | "locked" | "in_progress" | "review_uat" | "shipped";
  queuedOnly?: boolean;
  cardCode?: string;
  cardKind?: "bug" | "refactor" | "security";
  startReady?: boolean;
  forceAllowOverlap?: boolean;
  requestedModelId?: string;
  progressPhase?:
    | "reading_contract"
    | "implementing"
    | "testing"
    | "opening_pr"
    | "repairing_ci"
    | "blocked";
  progressPct?: number;
  branchName?: string;
  passedTests?: number;
  totalTests?: number;
  touchedPaths?: string[];
  prUrl?: string;
  summary?: string;
  agentHarness?: string;
  agentModelId?: string;
  signalKind?: "bug" | "security" | "feedback" | "metric";
  signalSeverity?: "low" | "medium" | "high";
  title?: string;
  featureCode?: string;
  sourceRef?: string;
}

export interface StatelessMcpServerOptions {
  signingSecret?: string;
  actorUserId?: string | null;
  runTriageLlm?: (rawPrompt: string) => Promise<SocraticTriage>;
  persistTriageSpec?: (doc: SpecIterationDocument) => Promise<{ projectId: string; url?: string }>;
  listUserSpecs?: () => Promise<Array<{ id: string; title: string; stage: string }>>;
  loadSpecById?: (projectId: string) => Promise<SpecIterationDocument | null>;
  persistUatRun?: (projectId: string, run: UatVerificationRun) => Promise<void>;
  persistRepoSurface?: (projectId: string, surface: RepoSurfaceContext) => Promise<void>;
  runRedTeamAdversary?: (
    spec: SpecIterationDocument,
    adversaryDialectId: string
  ) => Promise<{ llm: LlmProviderClient; modelId?: string } | undefined>;
  persistHardenedSpec?: (
    projectId: string,
    hardenedSpec: SpecIterationDocument
  ) => Promise<{ url?: string }>;
  executeBoardAction?: (input: SpecPrismBoardActionInput) => Promise<Record<string, unknown>>;
  skillMarkdown?: string;
}

function canonicalStatePayload(state: Omit<StatelessMcpRequestState, "signature">): string {
  return [
    state.protocolVersion,
    state.projectId,
    state.iterationNumber,
    state.pendingStage,
    state.elicitationRound,
    state.draftTriageHash,
    state.expiresAtEpochMs,
  ].join("|");
}

export function signMcpRequestState(
  unsigned: Omit<StatelessMcpRequestState, "signature">,
  secret: string
): StatelessMcpRequestState {
  const sig = createHmac("sha256", secret)
    .update(canonicalStatePayload(unsigned), "utf8")
    .digest("base64url");
  return StatelessMcpRequestStateSchema.parse({ ...unsigned, signature: sig });
}

export function verifyMcpRequestState(
  candidate: unknown,
  secret: string,
  nowEpochMs = Date.now()
): StatelessMcpRequestState {
  const parsed = StatelessMcpRequestStateSchema.parse(candidate);
  if (parsed.expiresAtEpochMs <= nowEpochMs) {
    throw new Error("Expired MCP requestState handle.");
  }
  const { signature, ...unsigned } = parsed;
  const expected = createHmac("sha256", secret)
    .update(canonicalStatePayload(unsigned), "utf8")
    .digest("base64url");
  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error("Invalid MCP requestState signature.");
  }
  return parsed;
}

function buildDeterministicFallbackTriage(rawPrompt: string): SocraticTriage {
  const trimmed = rawPrompt.trim();
  const titleWords = trimmed
    .replace(/[^a-zA-Z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .join(" ");

  return SocraticTriageSchema.parse({
    projectTitle: (titleWords || "Verified Software Feature").slice(0, 70),
    rawPrompt: trimmed,
    scopedVisionSummary: `Deliver a deterministic, test-verified v1 implementation for: ${trimmed.slice(0, 220)}`,
    primaryActors: ["Authenticated User", "System API"],
    explicitOutOfScopeV1: [
      "Multi-region active-active replication",
      "Custom enterprise SSO/SAML provisioning",
    ],
    questions: [
      {
        id: "Q-1",
        dimension: "actors_and_roles",
        detectedAmbiguity: "Primary actor authorization model is unstated.",
        question: "Which actor roles can trigger this workflow in v1?",
        options: [
          {
            id: "Q1-A",
            label: "Single authenticated owner role (Recommended)",
            tradeoffNote: "Fastest vertical delivery without RBAC matrix complexity.",
            recommended: true,
          },
          {
            id: "Q1-B",
            label: "Workspace Admin + Read-Only Viewer roles",
            tradeoffNote: "Adds permission middleware checks across every endpoint.",
            recommended: false,
          },
        ],
      },
      {
        id: "Q-2",
        dimension: "failure_and_recovery_states",
        detectedAmbiguity: "Retry and failure handling behavior is unspecified.",
        question: "How should transient downstream or validation failures behave?",
        options: [
          {
            id: "Q2-A",
            label: "Fail fast with structured HTTP 4xx/5xx error + idempotency key (Recommended)",
            tradeoffNote: "Deterministic client behavior and zero duplicate writes.",
            recommended: true,
          },
          {
            id: "Q2-B",
            label: "Queue async background retry with exponential backoff",
            tradeoffNote: "Higher resilience but requires async job state tracking.",
            recommended: false,
          },
        ],
      },
      {
        id: "Q-3",
        dimension: "security_auth_and_rate_limits",
        detectedAmbiguity: "Abuse and rate-limit boundary is unstated.",
        question: "What request rate limit and validation boundary applies in v1?",
        options: [
          {
            id: "Q3-A",
            label: "Strict Zod payload validation + 60 req/min per actor (Recommended)",
            tradeoffNote: "Prevents malformed state and noisy-neighbor spikes.",
            recommended: true,
          },
          {
            id: "Q3-B",
            label: "Internal trusted network only (schema validation without rate cap)",
            tradeoffNote: "Suitable only behind private VPC ingress.",
            recommended: false,
          },
        ],
      },
    ],
    lockedAssumptions: [],
  });
}

const DEFAULT_SKILL_SUMMARY_MD = `# SpecPrism Skill (MCP ext-skills)
1. Scan workspace stack read-only.
2. Deal 3-4 Socratic Scope & Boundary Decision Cards (ASM-*).
3. Decompose end-to-end Vertical User Stories (US-*: Entry + Domain + Persistence).
4. Co-design deterministic Given/When/Then + canonical EARS ('WHEN ... THE SYSTEM SHALL ...') criteria (REQ-*).
5. Verify 100% REQ-to-TC test coverage (0 orphans) and compute Stage 5 Iterative Spec Deltas (DLT-* + Regression Shields).`;

export async function dispatchStatelessMcpRpc(
  rawEnvelope: unknown,
  options: StatelessMcpServerOptions = {}
): Promise<{
  status: number;
  cacheControl: string;
  body: Record<string, unknown>;
  isNotification?: boolean;
}> {
  const parsed = McpStatelessEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) {
    return {
      status: 400,
      cacheControl: "no-store",
      body: {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Malformed JSON-RPC 2.0 stateless MCP request." },
      },
    };
  }

  const { id, method, params } = parsed.data;
  const secret =
    options.signingSecret || process.env.MCP_STATE_SIGNING_SECRET || DEFAULT_SIGNING_SECRET;

  // 0. JSON-RPC 2.0 notifications (e.g. `notifications/initialized`, `notifications/cancelled`) & `ping`
  if (method.startsWith("notifications/") || id === undefined) {
    return {
      status: 202,
      cacheControl: "no-store",
      body: {},
      isNotification: true,
    };
  }

  if (method === "ping") {
    return {
      status: 200,
      cacheControl: "no-store",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {},
      },
    };
  }

  // 1. Stateless capability discovery (`initialize` + `server/discover`)
  if (method === "initialize" || method === "server/discover") {
    const negotiatedProtocolVersion =
      method === "initialize"
        ? negotiateInitializeProtocolVersion(
            (params as Record<string, unknown> | undefined)?.protocolVersion
          )
        : MCP_PROTOCOL_VERSION;

    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: negotiatedProtocolVersion,
          stateless: true,
          serverInfo: {
            name: "specprism-mcp",
            version: SPECPRISM_CORE_VERSION,
          },
          instructions:
            "Pre-code Socratic specification & post-code QA co-architect. Call specprism_triage_idea before writing code to lock scope assumptions (ASM-*), specprism_import_spec to upgrade spec-kit/OpenSpec/Markdown PRDs into zero-orphan EARS contracts, specprism_push_surface to attach brownfield repo metadata, specprism_compile_dialect to render LLM-specific prompts, specprism_audit_diff before committing to block Regression Shield tampering or fake tests, and specprism_verify_traceability / specprism_ingest_uat / specprism_compute_delta / specprism_export_issues to enforce zero-orphan REQ-to-TC test coverage.",
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
            elicitation: { statelessMrtr: true },
            extensions: { "ext-skills": { version: "1.0" } },
          },
          cache: { ttlMs: 300_000, cacheScope: "public" },
        },
      },
    };
  }

  // 2. Tools list
  if (method === "tools/list") {
    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          cache: { ttlMs: 300_000, cacheScope: "public" },
          tools: [
            {
              name: "specprism_triage_idea",
              description:
                "Run Stage 1 Socratic Scope & Boundary Triage before writing code. Round 1 takes ideaPrompt and returns 3-4 paired PM/Engineer Decision Cards plus an HMAC-signed requestState handle; Round 2 takes ideaPrompt, draftTriage, requestState, and answers to lock canonical ASM-* scope assumptions.",
              annotations: {
                title: "Stage 1 Socratic Scope Triage",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  ideaPrompt: {
                    type: "string",
                    description: "1-3 sentence feature or product idea (minimum 5 characters).",
                  },
                  draftTriage: {
                    type: "object",
                    description:
                      "Draft SocraticTriage object returned in MRTR Round 1; pass back in Round 2 to lock answers.",
                  },
                  requestState: {
                    type: "object",
                    description:
                      "HMAC-SHA256 signed stateless MRTR state handle returned in Round 1.",
                  },
                  answers: {
                    type: "array",
                    description:
                      "Selected option IDs or custom user overrides for each Socratic question in Round 2.",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        questionId: {
                          type: "string",
                          description: "Question identifier (e.g. Q-1).",
                        },
                        selectedOptionId: {
                          type: "string",
                          description: "Chosen option identifier (e.g. Q1-A).",
                        },
                        customUserOverride: {
                          type: "string",
                          description: "Optional free-text override when none of the preset options fit.",
                        },
                      },
                      required: ["questionId"],
                    },
                  },
                },
                required: ["ideaPrompt"],
              },
            },
            {
              name: "specprism_verify_traceability",
              description:
                "Audit a SpecPrism spec.json document (or synced cloud projectId) read-only for vertical story touchpoints (entrySurface, domainLogic, persistenceOrExternal), canonical EARS SHALL clauses, and zero-orphan REQ-to-TC test coverage. Returns a deterministic pass/fail report with actionable violation messages.",
              annotations: {
                title: "Verify REQ-to-TC Traceability",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description: "Full SpecIterationDocument JSON object to audit locally.",
                  },
                  projectId: {
                    type: "string",
                    description:
                      "Optional synced cloud project UUID when loading the specification from SpecPrism.",
                  },
                },
              },
            },
            {
              name: "specprism_compute_delta",
              description:
                "Compute deterministic Stage 5 ADDED, MODIFIED, and REMOVED requirement deltas (DLT-*) between baseSpec and targetSpec, classifying every TC-* test case as regression_shield, requires_update, new_test_required, or obsolete. Read-only and side-effect free.",
              annotations: {
                title: "Compute Stage 5 Spec Delta & Regression Shields",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  baseSpec: {
                    type: "object",
                    description: "Baseline SpecIterationDocument JSON (e.g. v1).",
                  },
                  targetSpec: {
                    type: "object",
                    description: "Updated SpecIterationDocument JSON (e.g. v2).",
                  },
                  changePrompt: {
                    type: "string",
                    description: "Optional human summary of why the specification evolved.",
                  },
                },
                required: ["baseSpec", "targetSpec"],
              },
            },
            {
              name: "specprism_compile_dialect",
              description:
                "Compile a verified SpecIterationDocument read-only into an implementation handoff prompt tuned for one of the 9 frontier LLM dialects (anthropic-claude, openai-gpt-reasoning, google-gemini, deepseek-reasoning, qwen-coder, xai-grok, mistral-codestral, meta-llama, local-ollama-default).",
              annotations: {
                title: "Compile Dialect-Tuned Agent Handoff Prompt",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description: "Verified SpecIterationDocument JSON to compile.",
                  },
                  projectId: {
                    type: "string",
                    description: "Optional synced cloud project UUID if spec is omitted.",
                  },
                  dialectId: {
                    type: "string",
                    description:
                      "Target dialect profile ID (defaults to spec.targetDialectId or anthropic-claude).",
                  },
                },
              },
            },
            {
              name: "specprism_export_issues",
              description:
                "Convert Vertical User Stories (US-*) from a SpecIterationDocument read-only into Linear/GitHub Issues Markdown tickets and a POSIX-escaped gh issue create shell script preserving REQ-* EARS clauses and TC-* test targets.",
              annotations: {
                title: "Export GitHub & Linear Issue Backlog",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description: "SpecIterationDocument JSON containing US-*, REQ-*, and TC-* items.",
                  },
                  projectId: {
                    type: "string",
                    description: "Optional synced cloud project UUID if spec is omitted.",
                  },
                },
              },
            },
            {
              name: "specprism_ingest_uat",
              description:
                "Ingest a post-code Vitest JSON, Playwright JSON, JUnit XML string, or native test report against a SpecIterationDocument (or cloud projectId). Computes Release Readiness %, Category Breakdown (Happy Path vs Negative Edge Cases vs Guardrails), a dialect-tuned Engineer Repair Prompt, and failing Bug Tickets, optionally persisting the run when projectId is authenticated.",
              annotations: {
                title: "Ingest Post-Code UAT Report & Repair Prompt",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description: "SpecIterationDocument JSON defining REQ-* and TC-* mappings.",
                  },
                  projectId: {
                    type: "string",
                    description:
                      "Optional cloud project UUID to load the spec from and persist the UAT run onto.",
                  },
                  report: {
                    type: ["object", "string"],
                    description:
                      "Vitest JSON object, Playwright JSON object, JUnit XML string, or native { results: [...] } payload.",
                  },
                  dialectId: {
                    type: "string",
                    description:
                      "Optional target LLM dialect ID for formatting the Engineer Repair Prompt.",
                  },
                },
                required: ["report"],
              },
            },
            {
              name: "specprism_push_surface",
              description:
                "Normalize and optionally attach a local .specprism/surface.json brownfield repository scan (detected frameworks, ORMs, testRunners, samplePaths) onto a cloud projectId so Stages 1-4 ground malicious-compliance checks and TC-* file paths in the real codebase without requiring GitHub repo OAuth.",
              annotations: {
                title: "Push Brownfield Repository Surface Scan",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  projectId: {
                    type: "string",
                    description:
                      "Optional cloud project UUID to persist the normalized repoSurface onto.",
                  },
                  surface: {
                    type: "object",
                    description:
                      "JSON object produced by scan-repo.mjs (.specprism/surface.json) with frameworks, orms, testRunners, codeFileCount, and samplePaths.",
                  },
                },
                required: ["surface"],
              },
            },
            {
              name: "specprism_audit_diff",
              description:
                "Audit a unified git diff read-only against a SpecIterationDocument (or synced cloud projectId) before committing or opening a PR. Blocks edits to Stage 5 regression_shield test files, catches skipped/tautological/mock-only fake tests, flags untouched_entry_surface decoy tests that mock or never reference their story route/handler, blocks NODE_ENV test backdoors, and returns a 0-100 contractHonestyScore.",
              annotations: {
                title: "Audit Git Diff Against Spec & Regression Shields",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description:
                      "SpecIterationDocument JSON defining US-* touchpoints, REQ-* criteria, and TC-* Regression Shields.",
                  },
                  projectId: {
                    type: "string",
                    description:
                      "Optional synced cloud project UUID to load the specification from if spec is omitted.",
                  },
                  gitDiff: {
                    type: "string",
                    description:
                      "Unified git diff output (e.g. from git diff or git diff --cached) to audit against the specification.",
                  },
                  baseSpec: {
                    type: "object",
                    description:
                      "Optional baseline SpecIterationDocument JSON used to compute Regression Shields when spec.delta is absent.",
                  },
                  strictScope: {
                    type: "boolean",
                    description:
                      "When true, treats out-of-scope blast-radius file edits as critical blocking violations instead of warnings.",
                  },
                  verifyEntryTouch: {
                    type: "boolean",
                    description:
                      "When true (default), flags newly added TC-* test files that mock or omit all references to their linked story entrySurface.",
                  },
                },
                required: ["gitDiff"],
              },
            },
            {
              name: "specprism_import_spec",
              description:
                "Import an external GitHub spec-kit (.specify/), Fission OpenSpec (openspec/), or generic Markdown PRD document, score its 0-100 Loophole Immunity across SpecPrism's 6 malicious compliance exploit classes, and upgrade it into a schema-valid Stage 4 SpecIterationDocument with synthesized negative/guardrail shields and zero-orphan REQ-to-TC coverage.",
              annotations: {
                title: "Import spec-kit, OpenSpec, or Markdown PRD",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  markdown: {
                    type: "string",
                    description:
                      "Raw Markdown contents of a spec-kit spec.md, OpenSpec spec/change file, or Linear/Notion/GitHub PRD (max 256 KB).",
                  },
                  projectTitle: {
                    type: "string",
                    description:
                      "Optional explicit project title override (defaults to the Markdown H1 heading).",
                  },
                  targetDialectId: {
                    type: "string",
                    description:
                      "Optional target LLM dialect profile ID (defaults to anthropic-claude).",
                  },
                  persistToCloud: {
                    type: "boolean",
                    description:
                      "When true on an authenticated sp_pat_* session, persists the upgraded spec to spec-prism.app and returns workbenchUrl.",
                  },
                },
                required: ["markdown"],
              },
            },
            {
              name: "specprism_reverse_spec",
              description:
                "Reverse-extract a locked baseline SpecIterationDocument from existing brownfield route handlers (Next.js, Express/Hono, FastAPI), Drizzle/Prisma/Zod schemas, and .test.* files (max 60 files / 512 KB). Locks existing tests as Stage 5 regression_shields and reports uncovered 6-class production loopholes.",
              annotations: {
                title: "Reverse-Extract Brownfield Code to Spec",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  files: {
                    type: "array",
                    description:
                      "Array of brownfield { path, content } source, schema, and test files (1 to 60 files, <= 512 KB total).",
                    items: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        path: {
                          type: "string",
                          description: "Repository-relative file path (e.g. src/app/api/webhooks/route.ts).",
                        },
                        content: {
                          type: "string",
                          description: "UTF-8 source or test file contents.",
                        },
                      },
                      required: ["path", "content"],
                    },
                  },
                  projectTitle: {
                    type: "string",
                    description:
                      "Optional baseline project title override (defaults to primary extracted route).",
                  },
                  targetDialectId: {
                    type: "string",
                    description:
                      "Optional target LLM dialect profile ID (defaults to anthropic-claude).",
                  },
                  persistToCloud: {
                    type: "boolean",
                    description:
                      "When true on an authenticated sp_pat_* session, persists the baseline spec to spec-prism.app and returns workbenchUrl.",
                  },
                },
                required: ["files"],
              },
            },
            {
              name: "specprism_redteam_spec",
              description:
                "Run an Adversarial Malicious-Compliance Red-Team Jury against a SpecIterationDocument (or synced cloud projectId). Selects an orthogonal rival LLM dialect family, pairs deterministic 6-class probes with optional rival-model critique to compute a 0-100 loopholeImmunityScore, and optionally compiles 1-click hardening REQ/TC patches preserving Stage 5 Regression Shields.",
              annotations: {
                title: "Adversarial Red-Team Spec Stress-Test",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  spec: {
                    type: "object",
                    description:
                      "SpecIterationDocument JSON to stress-test for literal-agent compliance loopholes.",
                  },
                  projectId: {
                    type: "string",
                    description:
                      "Optional synced cloud project UUID to load the specification from if spec is omitted.",
                  },
                  adversaryDialectOverride: {
                    type: "string",
                    description:
                      "Optional explicit rival dialect profile ID (defaults to orthogonal family via selectRivalAdversaryDialect).",
                  },
                  applyHardeningPatches: {
                    type: "boolean",
                    description:
                      "When true, returns hardenedSpec (vN+1) with proposed REQ-* and TC-* shields merged and Stage 5 Regression Shields preserved.",
                  },
                },
              },
            },
            {
              name: "specprism_board",
              description:
                "Coordinate live SpecPrism Project Boards from your IDE via Bearer sp_pat_*: inspect Architecture & Roadmap (get_overview), list stories with prerequisites & risk tiers (list_cards), claim stories with exclusive file-lease & prerequisite checks (claim_card), fetch full REQ-*/TC-*/Fence contracts (get_contract), stream live build progress onto 3. In Progress cards (report_progress), reconcile parent rule updates (reconcile_delta), submit UAT proofs (submit_uat), log out-of-fence bugs/signals (propose_signal), or spin up fast-track bug/security/hotfix cards (create_fast_track).",
              annotations: {
                title: "Execution Board & File-Lease Coordinator",
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                required: ["action", "workspaceSlug"],
                properties: {
                  action: {
                    type: "string",
                    enum: [
                      "get_overview",
                      "list_cards",
                      "claim_card",
                      "get_contract",
                      "report_progress",
                      "reconcile_delta",
                      "submit_uat",
                      "propose_signal",
                      "create_fast_track",
                    ],
                    description:
                      "Board operation: get_overview, list_cards, claim_card, get_contract, report_progress, reconcile_delta, submit_uat, propose_signal, or create_fast_track.",
                  },
                  workspaceSlug: {
                    type: "string",
                    description: "Project Board slug on spec-prism.app (e.g. 'brainfreeze').",
                  },
                  status: {
                    type: "string",
                    enum: ["scoping", "locked", "in_progress", "review_uat", "shipped"],
                    description: "Optional column filter when action is list_cards.",
                  },
                  queuedOnly: {
                    type: "boolean",
                    description:
                      "When true during list_cards, returns only stories marked 'Build in IDE (MCP)' (queuedForIde=true).",
                  },
                  cardCode: {
                    type: "string",
                    description:
                      "Target story code (e.g. 'US-001') for claim_card, get_contract, report_progress, reconcile_delta, or submit_uat.",
                  },
                  forceAllowOverlap: {
                    type: "boolean",
                    description:
                      "When true during claim_card, acknowledges shared allowedPaths overlap (exclusive lockedPaths still block).",
                  },
                  requestedModelId: {
                    type: "string",
                    description: "Optional catalog model ID for reconcile_delta.",
                  },
                  progressPhase: {
                    type: "string",
                    enum: [
                      "reading_contract",
                      "implementing",
                      "testing",
                      "opening_pr",
                      "repairing_ci",
                      "blocked",
                    ],
                    description:
                      "Live execution phase displayed on the 3. In Progress card when action is report_progress.",
                  },
                  progressPct: {
                    type: "integer",
                    minimum: 5,
                    maximum: 99,
                    description:
                      "Optional 5-99 completion percentage when action is report_progress (auto-derived from progressPhase when omitted).",
                  },
                  branchName: {
                    type: "string",
                    description:
                      "Optional working Git branch name (e.g. 'studio/us-001') for claim_card or report_progress.",
                  },
                  passedTests: {
                    type: "integer",
                    minimum: 0,
                    description: "Passing test count for report_progress or submit_uat.",
                  },
                  totalTests: {
                    type: "integer",
                    minimum: 1,
                    description: "Total test count for report_progress or submit_uat.",
                  },
                  touchedPaths: {
                    type: "array",
                    items: { type: "string" },
                    description:
                      "Modified repository-relative file paths for report_progress telemetry or submit_uat fence verification.",
                  },
                  prUrl: {
                    type: "string",
                    description: "Optional GitHub Pull Request URL for report_progress or submit_uat.",
                  },
                  summary: {
                    type: "string",
                    description:
                      "Live status note for report_progress, verification summary for submit_uat, or details for propose_signal.",
                  },
                  agentHarness: {
                    type: "string",
                    description: "Optional IDE/agent harness attribution label (e.g. 'Antigravity MCP', 'Cursor MCP', 'Claude Code').",
                  },
                  agentModelId: {
                    type: "string",
                    description: "Optional frontier model ID attribution for claim_card, submit_uat, or propose_signal.",
                  },
                  signalKind: {
                    type: "string",
                    enum: ["bug", "security", "feedback", "metric"],
                    description: "Signal category when action is propose_signal.",
                  },
                  signalSeverity: {
                    type: "string",
                    enum: ["low", "medium", "high"],
                    description: "Signal severity when action is propose_signal.",
                  },
                  title: {
                    type: "string",
                    description:
                      "Signal title for propose_signal, or fast-track card title for create_fast_track.",
                  },
                  cardKind: {
                    type: "string",
                    enum: ["bug", "refactor", "security"],
                    description:
                      "Fast-track card type (bug, refactor, or security) when action is create_fast_track.",
                  },
                  startReady: {
                    type: "boolean",
                    description:
                      "When true (default) on create_fast_track, places the fenced card directly into 2. Ready to Build (locked).",
                  },
                  featureCode: {
                    type: "string",
                    description: "Optional FEAT-* code to link evidence onto when action is propose_signal.",
                  },
                  sourceRef: {
                    type: "string",
                    description: "Optional issue URL, commit SHA, or card reference for propose_signal.",
                  },
                },
              },
            },
          ],
        },
      },
    };
  }

  // 3. Tools call
  if (method === "tools/call") {
    const toolName = String((params as Record<string, unknown> | undefined)?.name ?? "");
    const toolArgs = ((params as Record<string, unknown> | undefined)?.arguments ?? {}) as Record<
      string,
      unknown
    >;

    if (toolName === "specprism_triage_idea") {
      const ideaPrompt = String(toolArgs.ideaPrompt ?? "").trim();
      if (ideaPrompt.length < 5) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code: -32602, message: "ideaPrompt must be at least 5 characters." },
          },
        };
      }

      const candidateState = toolArgs.requestState ?? params?.requestState;
      const candidateAnswers = Array.isArray(toolArgs.answers) ? toolArgs.answers : null;

      // MRTR Round 1: Emit Socratic Elicitation + signed requestState (NEVER cached!)
      if (!candidateState || !candidateAnswers) {
        let draftTriage: SocraticTriage;
        if (options.runTriageLlm) {
          try {
            draftTriage = await options.runTriageLlm(ideaPrompt);
          } catch {
            draftTriage = buildDeterministicFallbackTriage(ideaPrompt);
          }
        } else {
          draftTriage = buildDeterministicFallbackTriage(ideaPrompt);
        }
        const projectId = randomUUID();
        const triageHash =
          "sha256:" +
          createHash("sha256").update(JSON.stringify(draftTriage), "utf8").digest("hex").slice(0, 24);

        const signedState = signMcpRequestState(
          {
            protocolVersion: MCP_PROTOCOL_VERSION,
            projectId,
            iterationNumber: 1,
            pendingStage: "stage_1_triage",
            elicitationRound: 1,
            draftTriageHash: triageHash,
            expiresAtEpochMs: Date.now() + 30 * 60 * 1_000,
          },
          secret
        );

        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              status: "elicitation_required",
              elicitation: {
                message:
                  "Confirm or override the Socratic Scope & Boundary Decision Cards to lock ASM-* assumptions.",
                questions: draftTriage.questions,
                explicitOutOfScopeV1: draftTriage.explicitOutOfScopeV1,
              },
              draftTriage,
              requestState: signedState,
              content: [
                {
                  type: "text",
                  text: `Generated ${draftTriage.questions.length} Socratic Scope Cards for '${draftTriage.projectTitle}'. Re-invoke specprism_triage_idea with requestState, draftTriage, and answers to lock ASM-* assumptions.`,
                },
              ],
            },
          },
        };
      }

      // MRTR Round 2: Verify HMAC requestState + lock ASM-* assumptions
      try {
        const verified = verifyMcpRequestState(candidateState, secret);
        const parsedDraft = toolArgs.draftTriage
          ? SocraticTriageSchema.parse(toolArgs.draftTriage)
          : buildDeterministicFallbackTriage(ideaPrompt);
        const lockedTriage = lockStage1Assumptions(
          parsedDraft,
          candidateAnswers as Array<{
            questionId: string;
            selectedOptionId?: string;
            customUserOverride?: string;
          }>
        );

        const doc = SpecIterationDocumentSchema.parse({
          projectId: verified.projectId,
          iterationNumber: 1,
          stage: "stage_1_triage",
          triage: lockedTriage,
          features: [],
          criteria: [],
          testCases: [],
          recommendedMcps: [],
          targetDialectId: "anthropic-claude",
          createdAt: new Date().toISOString(),
        });

        const persisted = options.persistTriageSpec
          ? await options.persistTriageSpec(doc)
          : { projectId: verified.projectId };

        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              status: "triage_locked",
              projectId: persisted.projectId,
              workbenchUrl: persisted.url,
              lockedAssumptions: lockedTriage.lockedAssumptions,
              document: doc,
              content: [
                {
                  type: "text",
                  text: `Locked ${lockedTriage.lockedAssumptions.length} scope assumptions (ASM-*) for project ${persisted.projectId}.`,
                },
              ],
            },
          },
        };
      } catch (err) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: err instanceof Error ? err.message : "Invalid MRTR requestState.",
            },
          },
        };
      }
    }

    if (toolName === "specprism_verify_traceability") {
      let targetSpec: unknown = toolArgs.spec;
      if (!targetSpec && typeof toolArgs.projectId === "string" && options.loadSpecById) {
        targetSpec = await options.loadSpecById(toolArgs.projectId);
      }
      if (!targetSpec) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code: -32602, message: "Provide either 'spec' JSON or a valid 'projectId'." },
          },
        };
      }

      const audit = verifySpecTraceability(targetSpec);
      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            audit,
            content: [
              {
                type: "text",
                text: audit.valid
                  ? `OK: Verified ${audit.storyCount} vertical stories and ${audit.reqCount} REQ-* -> ${audit.testCount} TC-* with 0 orphans.`
                  : `FAILED (${audit.issues.length} issue(s)): ${audit.issues.join("; ")}`,
              },
            ],
          },
        },
      };
    }

    if (toolName === "specprism_compute_delta") {
      const baseParsed = SpecIterationDocumentSchema.safeParse(toolArgs.baseSpec);
      const nextParsed = SpecIterationDocumentSchema.safeParse(toolArgs.targetSpec);
      if (!baseParsed.success || !nextParsed.success) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Both baseSpec and targetSpec must be valid SpecIterationDocument objects.",
            },
          },
        };
      }

      const delta = computeDeterministicSpecDelta(
        baseParsed.data,
        nextParsed.data,
        String(toolArgs.changePrompt ?? "Iterative specification update")
      );
      const shieldCount = delta.testImpacts.filter((t) => t.status === "regression_shield").length;

      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            delta,
            content: [
              {
                type: "text",
                text: `Computed ${delta.requirementDeltas.length} requirement delta(s) across ${delta.impactedStoryIds.length} story(ies) with ${shieldCount} Regression Shield(s).`,
              },
            ],
          },
        },
      };
    }

    if (toolName === "specprism_compile_dialect") {
      let rawSpec: unknown = toolArgs.spec;
      if (!rawSpec && typeof toolArgs.projectId === "string" && options.loadSpecById) {
        rawSpec = await options.loadSpecById(toolArgs.projectId);
      }
      const parsedSpec = SpecIterationDocumentSchema.safeParse(rawSpec);
      if (!parsedSpec.success) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Provide a valid SpecIterationDocument in 'spec' or 'projectId'.",
            },
          },
        };
      }
      const requestedDialect = String(
        toolArgs.dialectId || parsedSpec.data.targetDialectId || "anthropic-claude"
      );
      const dialect =
        BUILTIN_DIALECT_PROFILES.find((d) => d.id === requestedDialect) ??
        BUILTIN_DIALECT_PROFILES[0]!;
      const handoff = compileAgentHandoffPrompt(parsedSpec.data, dialect);
      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            dialectId: dialect.id,
            displayName: dialect.displayName,
            prompt: handoff.prompt,
            appliedAnnotations: handoff.appliedAnnotations,
            content: [{ type: "text", text: handoff.prompt }],
          },
        },
      };
    }

    if (toolName === "specprism_export_issues") {
      let rawSpec: unknown = toolArgs.spec;
      if (!rawSpec && typeof toolArgs.projectId === "string" && options.loadSpecById) {
        rawSpec = await options.loadSpecById(toolArgs.projectId);
      }
      const parsedSpec = SpecIterationDocumentSchema.safeParse(rawSpec);
      if (!parsedSpec.success) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Provide a valid SpecIterationDocument in 'spec' or 'projectId'.",
            },
          },
        };
      }
      const exported = compileIssueTrackerBacklog(parsedSpec.data);
      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            tickets: exported.tickets,
            backlogMarkdown: exported.backlogMarkdown,
            ghCliScript: exported.ghCliScript,
            content: [{ type: "text", text: exported.backlogMarkdown }],
          },
        },
      };
    }

    if (toolName === "specprism_ingest_uat") {
      let rawSpec: unknown = toolArgs.spec;
      const projId = typeof toolArgs.projectId === "string" ? toolArgs.projectId : undefined;
      if (!rawSpec && projId && options.loadSpecById) {
        rawSpec = await options.loadSpecById(projId);
      }
      const parsedSpec = SpecIterationDocumentSchema.safeParse(rawSpec);
      if (!parsedSpec.success || toolArgs.report === undefined) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Provide a valid SpecIterationDocument ('spec' or 'projectId') and 'report'.",
            },
          },
        };
      }

      try {
        const uatRun = ingestUatReport(parsedSpec.data, toolArgs.report);
        if (projId && options.persistUatRun) {
          await options.persistUatRun(projId, uatRun);
        }
        const dialectId = String(
          toolArgs.dialectId || parsedSpec.data.targetDialectId || "anthropic-claude"
        );
        const dialect =
          BUILTIN_DIALECT_PROFILES.find((d) => d.id === dialectId) ?? BUILTIN_DIALECT_PROFILES[0]!;
        const repair = compileUatRepairPrompt(parsedSpec.data, uatRun, dialect);
        const bugs = compileFailingBugTickets(parsedSpec.data, uatRun);

        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              uatRun,
              repairPrompt: repair.prompt,
              bugsMarkdown: bugs.bugsMarkdown,
              ghBugScript: bugs.ghCliScript,
              content: [{ type: "text", text: uatRun.summaryMarkdown }],
            },
          },
        };
      } catch (err) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: err instanceof Error ? err.message : "Failed to parse UAT report.",
            },
          },
        };
      }
    }

    if (toolName === "specprism_push_surface") {
      try {
        const repoSurface = normalizePushedSurfaceJson(toolArgs.surface, "mcp_push");
        const projId = typeof toolArgs.projectId === "string" ? toolArgs.projectId.trim() : "";
        if (projId && options.persistRepoSurface) {
          await options.persistRepoSurface(projId, repoSurface);
        }
        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              status: "surface_synced",
              projectId: projId || null,
              repoSurface,
              content: [
                {
                  type: "text",
                  text: `Normalized brownfield surface (${repoSurface.codeFileCount} files · frameworks=[${repoSurface.frameworks.join(", ")}] · orms=[${repoSurface.orms.join(", ")}] · runners=[${repoSurface.testRunners.join(", ")}]).`,
                },
              ],
            },
          },
        };
      } catch (err) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: err instanceof Error ? err.message : "Invalid surface.json payload.",
            },
          },
        };
      }
    }

    if (toolName === "specprism_audit_diff") {
      let rawSpec: unknown = toolArgs.spec;
      if (!rawSpec && typeof toolArgs.projectId === "string" && options.loadSpecById) {
        rawSpec = await options.loadSpecById(toolArgs.projectId);
      }
      const parsedSpec = SpecIterationDocumentSchema.safeParse(rawSpec);
      if (!parsedSpec.success || typeof toolArgs.gitDiff !== "string") {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message:
                "Provide a valid SpecIterationDocument ('spec' or 'projectId') and string 'gitDiff'.",
            },
          },
        };
      }

      const baseParsed = toolArgs.baseSpec
        ? SpecIterationDocumentSchema.safeParse(toolArgs.baseSpec)
        : null;

      const audit = auditGitDiffAgainstSpec({
        spec: parsedSpec.data,
        gitDiff: toolArgs.gitDiff,
        baseSpec: baseParsed?.success ? baseParsed.data : undefined,
        strictScope: toolArgs.strictScope === true,
        verifyEntryTouch: toolArgs.verifyEntryTouch !== false,
      });
      const markdown = formatDiffAuditMarkdown(audit);

      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            audit,
            markdown,
            content: [{ type: "text", text: markdown }],
          },
        },
      };
    }

    if (toolName === "specprism_import_spec") {
      if (typeof toolArgs.markdown !== "string") {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code: -32602, message: "Provide a string 'markdown' payload to import." },
          },
        };
      }

      try {
        const imported = importExternalMarkdownSpec({
          markdown: toolArgs.markdown,
          projectTitle:
            typeof toolArgs.projectTitle === "string" ? toolArgs.projectTitle : undefined,
          targetDialectId:
            typeof toolArgs.targetDialectId === "string" ? toolArgs.targetDialectId : undefined,
        });

        let workbenchUrl: string | undefined;
        if (toolArgs.persistToCloud === true && options.persistTriageSpec) {
          const saved = await options.persistTriageSpec(imported.spec);
          workbenchUrl = saved.url;
        }

        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              detectedFormat: imported.detectedFormat,
              preImportImmunityScore: imported.preImportImmunityScore,
              postImportImmunityScore: imported.postImportImmunityScore,
              detectedLoopholes: imported.detectedLoopholes,
              synthesizedShieldCount: imported.synthesizedShieldCount,
              spec: imported.spec,
              workbenchUrl,
              auditMarkdown: imported.auditMarkdown,
              content: [{ type: "text", text: imported.auditMarkdown }],
            },
          },
        };
      } catch (err) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: err instanceof Error ? err.message : "Failed to import specification.",
            },
          },
        };
      }
    }

    if (toolName === "specprism_reverse_spec") {
      if (!Array.isArray(toolArgs.files)) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Provide a non-empty 'files' array of { path, content } objects.",
            },
          },
        };
      }

      try {
        const cleanFiles: BrownfieldSourceFile[] = toolArgs.files.map((item) => {
          const rec = (item ?? {}) as Record<string, unknown>;
          return {
            path: String(rec.path ?? ""),
            content: String(rec.content ?? ""),
          };
        });

        const extracted = reverseExtractBrownfieldSpec({
          files: cleanFiles,
          projectTitle:
            typeof toolArgs.projectTitle === "string" ? toolArgs.projectTitle : undefined,
          targetDialectId:
            typeof toolArgs.targetDialectId === "string" ? toolArgs.targetDialectId : undefined,
        });

        let workbenchUrl: string | undefined;
        if (toolArgs.persistToCloud === true && options.persistTriageSpec) {
          const saved = await options.persistTriageSpec(extracted.spec);
          workbenchUrl = saved.url;
        }

        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              extractedEndpoints: extracted.extractedEndpoints,
              extractedTables: extracted.extractedTables,
              existingShieldCount: extracted.existingShieldCount,
              brownfieldHealthScore: extracted.brownfieldHealthScore,
              uncoveredGaps: extracted.uncoveredGaps,
              spec: extracted.spec,
              workbenchUrl,
              summaryMarkdown: extracted.summaryMarkdown,
              content: [{ type: "text", text: extracted.summaryMarkdown }],
            },
          },
        };
      } catch (err) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message:
                err instanceof Error ? err.message : "Failed to reverse-extract brownfield spec.",
            },
          },
        };
      }
    }

    if (toolName === "specprism_redteam_spec") {
      let rawSpec: unknown = toolArgs.spec;
      const projId = typeof toolArgs.projectId === "string" ? toolArgs.projectId.trim() : "";
      if (!rawSpec && projId && options.loadSpecById) {
        rawSpec = await options.loadSpecById(projId);
      }
      const parsedSpec = SpecIterationDocumentSchema.safeParse(rawSpec);
      if (!parsedSpec.success) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: "Provide a valid SpecIterationDocument in 'spec' or 'projectId'.",
            },
          },
        };
      }

      const adversaryDialectId =
        typeof toolArgs.adversaryDialectOverride === "string" &&
        toolArgs.adversaryDialectOverride.trim()
          ? toolArgs.adversaryDialectOverride.trim()
          : selectRivalAdversaryDialect(parsedSpec.data.targetDialectId);

      let resolvedAdversary: { llm: LlmProviderClient; modelId?: string } | undefined;
      if (options.runRedTeamAdversary) {
        try {
          resolvedAdversary = await options.runRedTeamAdversary(
            parsedSpec.data,
            adversaryDialectId
          );
        } catch {
          resolvedAdversary = undefined;
        }
      }

      const report = await redTeamSpecAdversarially({
        spec: parsedSpec.data,
        adversaryLlm: resolvedAdversary?.llm,
        adversaryModelId: resolvedAdversary?.modelId,
        adversaryDialectOverride: adversaryDialectId,
      });

      let hardenedSpec: SpecIterationDocument | undefined;
      let workbenchUrl: string | undefined;
      if (toolArgs.applyHardeningPatches === true) {
        hardenedSpec = applyRedTeamHardeningPatches(parsedSpec.data, report);
        if (projId && options.persistHardenedSpec) {
          const saved = await options.persistHardenedSpec(projId, hardenedSpec);
          workbenchUrl = saved.url;
        }
      }

      return {
        status: 200,
        cacheControl: "no-store",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            report,
            hardenedSpec,
            workbenchUrl,
            content: [{ type: "text", text: report.reportMarkdown }],
          },
        },
      };
    }

    if (toolName === "specprism_board") {
      const BoardArgsSchema = z.object({
        action: z.enum([
          "get_overview",
          "list_cards",
          "claim_card",
          "get_contract",
          "report_progress",
          "reconcile_delta",
          "submit_uat",
          "propose_signal",
          "create_fast_track",
        ]),
        workspaceSlug: z.string().min(2).max(64),
        status: z
          .enum(["scoping", "locked", "in_progress", "review_uat", "shipped"])
          .optional(),
        queuedOnly: z.boolean().optional(),
        cardCode: z.string().min(2).max(24).optional(),
        cardKind: z.enum(["bug", "refactor", "security"]).optional(),
        startReady: z.boolean().optional(),
        forceAllowOverlap: z.boolean().optional(),
        requestedModelId: z.string().max(120).optional(),
        progressPhase: z
          .enum([
            "reading_contract",
            "implementing",
            "testing",
            "opening_pr",
            "repairing_ci",
            "blocked",
          ])
          .optional(),
        progressPct: z.number().int().min(5).max(99).optional(),
        branchName: z.string().max(120).optional(),
        passedTests: z.number().int().min(0).optional(),
        totalTests: z.number().int().min(1).optional(),
        touchedPaths: z.array(z.string().max(260)).max(100).optional(),
        prUrl: z.string().max(300).optional(),
        summary: z.string().max(1500).optional(),
        agentHarness: z.string().max(80).optional(),
        agentModelId: z.string().max(120).optional(),
        signalKind: z.enum(["bug", "security", "feedback", "metric"]).optional(),
        signalSeverity: z.enum(["low", "medium", "high"]).optional(),
        title: z.string().max(200).optional(),
        featureCode: z.string().max(32).optional(),
        sourceRef: z.string().max(300).optional(),
      });

      const parsedBoard = BoardArgsSchema.safeParse(toolArgs);
      if (!parsedBoard.success) {
        return {
          status: 400,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: -32602,
              message: `Invalid specprism_board arguments: ${parsedBoard.error.issues
                .map((i) => i.message)
                .join("; ")}`,
            },
          },
        };
      }

      if (!options.executeBoardAction) {
        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              mode: "local_standalone",
              message:
                "Connect your MCP client to https://spec-prism.app/mcp with Authorization: Bearer sp_pat_* to coordinate cloud Project Boards.",
              content: [
                {
                  type: "text",
                  text: "Connect to https://spec-prism.app/mcp with Authorization: Bearer sp_pat_* to run cloud Project Board actions.",
                },
              ],
            },
          },
        };
      }

      try {
        const outcome = await options.executeBoardAction(parsedBoard.data);
        return {
          status: 200,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              protocolVersion: MCP_PROTOCOL_VERSION,
              ...outcome,
              structuredContent: outcome,
              content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }],
            },
          },
        };
      } catch (err) {
        const errObj = err as { statusCode?: number; code?: string; message?: string };
        const httpStatus =
          errObj.statusCode === 401 ? 401 : errObj.statusCode && errObj.statusCode < 500 ? 200 : 500;
        return {
          status: httpStatus,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: {
              code: httpStatus === 401 ? -32001 : -32002,
              message: errObj.message || "Board action failed.",
              data: errObj.code ? { code: errObj.code } : undefined,
            },
          },
        };
      }
    }

    return {
      status: 404,
      cacheControl: "no-store",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32601, message: `Unknown MCP tool '${toolName}'.` },
      },
    };
  }

  // 4. Resources list & read
  if (method === "resources/list") {
    const userSpecs = options.listUserSpecs ? await options.listUserSpecs() : [];
    const scope = userSpecs.length > 0 ? "private" : "public";
    return {
      status: 200,
      cacheControl: scope === "public" ? "public, max-age=300" : "private, max-age=60",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          cache: { ttlMs: scope === "public" ? 300_000 : 60_000, cacheScope: scope },
          resources: [
            {
              uri: "specprism://dialects",
              name: "SpecPrism Frontier Model Dialect Rulebooks",
              mimeType: "application/json",
            },
            ...userSpecs.flatMap((sp) => [
              {
                uri: `specprism://specs/${sp.id}/spec.json`,
                name: `${sp.title} (spec.json · ${sp.stage})`,
                mimeType: "application/json",
              },
              {
                uri: `specprism://specs/${sp.id}/traceability`,
                name: `${sp.title} (TRACEABILITY.md)`,
                mimeType: "text/markdown",
              },
            ]),
          ],
        },
      },
    };
  }

  if (method === "resources/read") {
    const uri = String((params as Record<string, unknown> | undefined)?.uri ?? "");
    if (uri === "specprism://dialects") {
      return {
        status: 200,
        cacheControl: "public, max-age=300",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            cache: { ttlMs: 300_000, cacheScope: "public" },
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(BUILTIN_DIALECT_PROFILES, null, 2),
              },
            ],
          },
        },
      };
    }

    const specMatch = /^specprism:\/\/specs\/([0-9a-fA-F-]+)\/(spec\.json|traceability)$/.exec(uri);
    if (specMatch && options.loadSpecById) {
      const [, projId, kind] = specMatch;
      const doc = await options.loadSpecById(projId!);
      if (!doc) {
        return {
          status: 404,
          cacheControl: "no-store",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code: -32002, message: "Specification resource not found or unauthorized." },
          },
        };
      }
      if (kind === "spec.json") {
        return {
          status: 200,
          cacheControl: "private, max-age=60",
          body: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              cache: { ttlMs: 60_000, cacheScope: "private" },
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(doc, null, 2) }],
            },
          },
        };
      }
      const dialect =
        BUILTIN_DIALECT_PROFILES.find((d) => d.id === doc.targetDialectId) ??
        BUILTIN_DIALECT_PROFILES[0]!;
      const files = exportSpecBundleFiles(doc, dialect);
      const traceMd =
        files.find((f) => f.path.endsWith("TRACEABILITY.md"))?.content ?? "# Traceability Matrix\n";
      return {
        status: 200,
        cacheControl: "private, max-age=60",
        body: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            cache: { ttlMs: 60_000, cacheScope: "private" },
            contents: [{ uri, mimeType: "text/markdown", text: traceMd }],
          },
        },
      };
    }

    return {
      status: 404,
      cacheControl: "no-store",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: -32002, message: `Unknown resource URI '${uri}'.` },
      },
    };
  }

  // 5. Prompts list & get
  if (method === "prompts/list") {
    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          cache: { ttlMs: 300_000, cacheScope: "public" },
          prompts: [
            {
              name: "socratic-scope-coach",
              description: "Run SpecPrism pre-code Socratic triage before writing implementation code.",
              arguments: [{ name: "idea", description: "Raw feature or product idea", required: true }],
            },
            {
              name: "dialect-handoff-compiler",
              description: "Format a verified spec for Claude XML, GPT Markdown, Gemini, DeepSeek, Qwen, or Ollama.",
              arguments: [{ name: "dialect", description: "Target dialect ID", required: false }],
            },
          ],
        },
      },
    };
  }

  if (method === "prompts/get") {
    const promptName = String((params as Record<string, unknown> | undefined)?.name ?? "");
    const promptArgs = ((params as Record<string, unknown> | undefined)?.arguments ?? {}) as Record<
      string,
      string
    >;
    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          description: `SpecPrism ${promptName}`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text:
                  promptName === "socratic-scope-coach"
                    ? `Act as SpecPrism Co-Architect. Deal 3-4 Socratic Decision Cards across actors, v1 non-goals, failure states, and rate limits before writing code for: ${promptArgs.idea ?? "(specify idea)"}`
                    : `Compile the verified SpecPrism specification using the '${promptArgs.dialect ?? "anthropic-claude"}' dialect profile and enforce Red -> Green -> Refactor TDD.`,
              },
            },
          ],
        },
      },
    };
  }

  // 6. Skills-over-MCP (`ext-skills`: `skills/list` & `skills/read`)
  if (method === "skills/list") {
    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          cache: { ttlMs: 300_000, cacheScope: "public" },
          skills: [
            {
              name: "specprism",
              version: SPECPRISM_CORE_VERSION,
              description:
                "Pre-code Socratic specification & QA co-architect enforcing vertical stories, EARS acceptance criteria, 0-orphan REQ-to-TC traceability, and Stage 5 Regression Shields.",
            },
          ],
        },
      },
    };
  }

  if (method === "skills/read") {
    return {
      status: 200,
      cacheControl: "public, max-age=300",
      body: {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          name: "specprism",
          version: SPECPRISM_CORE_VERSION,
          markdown: options.skillMarkdown ?? DEFAULT_SKILL_SUMMARY_MD,
        },
      },
    };
  }

  return {
    status: 404,
    cacheControl: "no-store",
    body: {
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code: -32601,
        message: `Unknown stateless MCP 2026-07-28 method '${method}'.`,
      },
    },
  };
}

export async function handleStatelessMcpRequest(
  req: Request,
  options: StatelessMcpServerOptions = {}
): Promise<Response> {
  if (req.headers.has("Mcp-Session-Id")) {
    return Response.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message:
            "Mcp-Session-Id is retired in MCP 2026-07-28. Send self-describing stateless requests with _meta and explicit requestState handles.",
        },
      },
      { status: 400 }
    );
  }

  if (req.method === "GET") {
    return Response.json(
      {
        name: "specprism-mcp",
        version: SPECPRISM_CORE_VERSION,
        protocolVersion: MCP_PROTOCOL_VERSION,
        stateless: true,
        toolCount: 12,
        authenticatedActor: Boolean(options.actorUserId),
        capabilities: ["tools", "resources", "prompts", "elicitation", "ext-skills"],
        auth: {
          cimdSupported: true,
          personalAccessTokenPrefix: "sp_pat_",
          authorizationMetadataUrl: "/.well-known/oauth-protected-resource",
        },
        cache: { ttlMs: 300_000, cacheScope: "public" },
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "public, max-age=300",
          "Mcp-Protocol-Version": MCP_PROTOCOL_VERSION,
        },
      }
    );
  }

  const rawBody = await req.json().catch(() => null);
  const headerMethod = req.headers.get("Mcp-Method");
  if (
    headerMethod &&
    rawBody &&
    typeof rawBody === "object" &&
    "method" in rawBody &&
    (rawBody as { method?: unknown }).method !== headerMethod
  ) {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: (rawBody as { id?: string | number | null }).id ?? null,
        error: { code: -32600, message: "Mcp-Method header does not match JSON-RPC method." },
      },
      { status: 400 }
    );
  }

  const dispatched = await dispatchStatelessMcpRpc(rawBody, options);
  if (dispatched.isNotification) {
    return new Response(null, {
      status: 202,
      headers: {
        "Mcp-Protocol-Version": MCP_PROTOCOL_VERSION,
        "Cache-Control": "no-store",
      },
    });
  }
  return Response.json(dispatched.body, {
    status: dispatched.status,
    headers: {
      "Mcp-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Cache-Control": dispatched.cacheControl,
    },
  });
}

export function runStdioMcpServer(options: StatelessMcpServerOptions = {}): Promise<void> {
  process.stdin.resume();
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const out = await dispatchStatelessMcpRpc(parsed, options);
        if (!out.isNotification) {
          process.stdout.write(JSON.stringify(out.body) + "\n");
        }
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON line on MCP stdio stream." },
          }) + "\n"
        );
      }
    })();
  });

  return new Promise<void>((resolveClose) => {
    rl.once("close", () => resolveClose());
  });
}
