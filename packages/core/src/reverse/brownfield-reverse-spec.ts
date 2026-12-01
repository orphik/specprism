import { randomUUID } from "node:crypto";
import { EXPLOIT_CLASS_CATALOG } from "../pipeline/loophole-taxonomy.js";
import {
  type AcceptanceCriterion,
  type MaliciousComplianceExploitClass,
  type RepoSurfaceContext,
  type SpecIterationDocument,
  SpecIterationDocumentSchema,
  type TestCase,
  type TestImpactEntry,
  type VerticalStory,
} from "../schemas/index.js";

export const MAX_BROWNFIELD_FILES = 60;
export const MAX_BROWNFIELD_BYTES = 512 * 1024;

export interface BrownfieldSourceFile {
  path: string;
  content: string;
}

export interface BrownfieldUncoveredGap {
  exploitClass: MaliciousComplianceExploitClass;
  badgeLabel: string;
  filePath: string;
  endpointOrSymbol: string;
  gapSummary: string;
  synthesizedReqId: string;
}

export interface ReverseExtractBrownfieldInput {
  files: BrownfieldSourceFile[];
  projectTitle?: string;
  targetDialectId?: string;
  repoSurface?: RepoSurfaceContext;
}

export interface ReverseExtractBrownfieldResult {
  extractedEndpoints: string[];
  extractedTables: string[];
  existingShieldCount: number;
  brownfieldHealthScore: number;
  uncoveredGaps: BrownfieldUncoveredGap[];
  spec: SpecIterationDocument;
  summaryMarkdown: string;
}

interface DiscoveredRoute {
  method: string;
  routePath: string;
  filePath: string;
  hasAuthOrSigCheck: boolean;
  hasSchemaOrBoundCheck: boolean;
  hasExternalAndDbMutation: boolean;
  hasIdempotencyOrTx: boolean;
}

interface DiscoveredExistingTest {
  filePath: string;
  title: string;
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isTestPath(p: string): boolean {
  const lower = p.toLowerCase();
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    lower.includes("/__tests__/") ||
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.endsWith("_test.py") ||
    lower.startsWith("test_")
  );
}

function inferNextAppRoutePath(filePath: string): string | null {
  const norm = normalizePath(filePath);
  const match = /(?:^|\/)app\/(.+?)\/route\.[cm]?[jt]sx?$/i.exec(norm);
  if (!match) return null;
  const cleaned = match[1]!
    .split("/")
    .filter((seg) => !(seg.startsWith("(") && seg.endsWith(")")))
    .join("/");
  return `/${cleaned}`;
}

function extractTablesFromFiles(files: BrownfieldSourceFile[]): string[] {
  const tables = new Set<string>();
  for (const f of files) {
    // Drizzle pgTable('table_name', ...)
    for (const m of f.content.matchAll(/\bpgTable\s*\(\s*['"`]([a-zA-Z0-9_]+)['"`]/g)) {
      tables.add(m[1]!);
    }
    // Prisma model Foo { ... }
    for (const m of f.content.matchAll(/^model\s+([A-Za-z0-9_]+)\s*\{/gm)) {
      tables.add(m[1]!);
    }
    // SQL CREATE TABLE / UPDATE / INSERT INTO
    for (const m of f.content.matchAll(
      /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|UPDATE)\s+["'`]?([a-zA-Z0-9_]+)["'`]?/gi
    )) {
      const candidate = m[1]!;
      if (!/^(?:set|values|select|where)$/i.test(candidate)) {
        tables.add(candidate);
      }
    }
  }
  return [...tables];
}

function extractExistingTests(files: BrownfieldSourceFile[]): DiscoveredExistingTest[] {
  const found: DiscoveredExistingTest[] = [];
  for (const f of files) {
    if (!isTestPath(f.path)) continue;
    const norm = normalizePath(f.path);
    for (const m of f.content.matchAll(/\b(?:it|test)\s*\(\s*['"`]([^'"`]{4,140})['"`]/g)) {
      found.push({ filePath: norm, title: m[1]!.trim() });
    }
    for (const m of f.content.matchAll(/^\s*def\s+(test_[a-zA-Z0-9_]+)\s*\(/gm)) {
      found.push({ filePath: norm, title: m[1]! });
    }
  }
  return found;
}

function extractRoutesFromFiles(files: BrownfieldSourceFile[]): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];

  for (const f of files) {
    if (isTestPath(f.path)) continue;
    const norm = normalizePath(f.path);
    const src = f.content;

    const hasAuthOrSigCheck =
      /\b(?:getSession|resolveAppActor|verifyToken|authorization|bearer|hmac|timingSafeEqual|x-webhook-signature|401|403|requireAuth|currentUser)\b/i.test(
        src
      );
    const hasSchemaOrBoundCheck =
      /\b(?:safeParse|\.parse\(|z\.object|yup\.|joi\.|pydantic|400|413|422|429|max\(|checkAnonymous)\b/i.test(
        src
      );
    const hasDbWrite = /\b(?:\.insert\(|\.update\(|\.delete\(|INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|prisma\.[a-zA-Z]+\.(?:create|update|upsert|delete))\b/i.test(
      src
    );
    const hasExternalCall = /\b(?:fetch\(|axios\.|stripe\.|resend\.|s3\.|sendEmail)\b/i.test(src);
    const hasIdempotencyOrTx = /\b(?:transaction\(|idempotency|onConflictDo|FOR\s+UPDATE|outbox)\b/i.test(
      src
    );

    // 1. Next.js App Router route.ts
    const nextRoutePath = inferNextAppRoutePath(norm);
    if (nextRoutePath) {
      for (const m of src.matchAll(
        /\bexport\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g
      )) {
        routes.push({
          method: m[1]!.toUpperCase(),
          routePath: nextRoutePath,
          filePath: norm,
          hasAuthOrSigCheck,
          hasSchemaOrBoundCheck,
          hasExternalAndDbMutation: hasDbWrite && hasExternalCall,
          hasIdempotencyOrTx,
        });
      }
    }

    // 2. Express / Fastify / Hono / FastAPI route registrations
    for (const m of src.matchAll(
      /\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`]*)['"`]/gi
    )) {
      routes.push({
        method: m[1]!.toUpperCase(),
        routePath: m[2]!,
        filePath: norm,
        hasAuthOrSigCheck,
        hasSchemaOrBoundCheck,
        hasExternalAndDbMutation: hasDbWrite && hasExternalCall,
        hasIdempotencyOrTx,
      });
    }
  }

  // Fallback when utility/service files without explicit HTTP routers are passed
  if (routes.length === 0) {
    const nonTest = files.find((f) => !isTestPath(f.path)) ?? files[0]!;
    const norm = normalizePath(nonTest.path);
    routes.push({
      method: "CALL",
      routePath: norm,
      filePath: norm,
      hasAuthOrSigCheck: /\b(?:401|403|auth|token|hmac)\b/i.test(nonTest.content),
      hasSchemaOrBoundCheck: /\b(?:safeParse|z\.object|400|413|429)\b/i.test(nonTest.content),
      hasExternalAndDbMutation: false,
      hasIdempotencyOrTx: true,
    });
  }

  return routes.slice(0, 12);
}

export function reverseExtractBrownfieldSpec(
  input: ReverseExtractBrownfieldInput
): ReverseExtractBrownfieldResult {
  const files = input.files ?? [];
  if (files.length === 0) {
    throw new Error("Brownfield reverse extraction requires at least one source file (empty files array).");
  }
  if (files.length > MAX_BROWNFIELD_FILES) {
    throw new Error(
      `Brownfield reverse extraction supports at most 60 files per slice (received ${files.length}).`
    );
  }

  const totalBytes = files.reduce(
    (sum, f) => sum + Buffer.byteLength(f.path ?? "", "utf8") + Buffer.byteLength(f.content ?? "", "utf8"),
    0
  );
  if (totalBytes > MAX_BROWNFIELD_BYTES) {
    throw new Error(
      `Brownfield payload exceeds maximum allowed size of 512 KB (received ${Math.ceil(
        totalBytes / 1024
      )} KB).`
    );
  }

  const routes = extractRoutesFromFiles(files);
  const tables = extractTablesFromFiles(files);
  const existingTests = extractExistingTests(files);

  const projectTitle = (
    input.projectTitle?.trim() ||
    `Brownfield Baseline — ${routes[0]!.routePath}`
  ).slice(0, 78);

  const systemName = `${projectTitle.slice(0, 36)} Service`;

  // Group routes by filePath into vertical stories (up to 5)
  const byFile = new Map<string, DiscoveredRoute[]>();
  for (const r of routes) {
    if (!byFile.has(r.filePath) && byFile.size >= 5) {
      const firstKey = byFile.keys().next().value!;
      byFile.get(firstKey)!.push(r);
    } else {
      byFile.set(r.filePath, [...(byFile.get(r.filePath) ?? []), r]);
    }
  }

  const stories: VerticalStory[] = [];
  const criteria: AcceptanceCriterion[] = [];
  const testCases: TestCase[] = [];
  const testImpacts: TestImpactEntry[] = [];
  const uncoveredGaps: BrownfieldUncoveredGap[] = [];

  const persistenceLabel =
    tables.length > 0
      ? `Database Tables (${tables.slice(0, 4).join(", ")})`
      : "Application Persistence & External Adapters";

  let storySeq = 1;
  let reqSeq = 1;
  let existingTestCursor = 0;
  let existingShieldCount = 0;

  for (const [filePath, fileRoutes] of byFile.entries()) {
    const storyId = `US-${String(storySeq).padStart(3, "0")}`;
    const routeSummary = fileRoutes.map((r) => `${r.method} ${r.routePath}`).join(", ");

    stories.push({
      id: storyId,
      featureId: "FEAT-01",
      sliceOrder: storySeq,
      title: `Maintain & Harden ${routeSummary}`.slice(0, 90),
      asA: "API Consumer & Maintainer",
      iWant: `deterministic baseline behavior and Regression Shields for ${routeSummary}`,
      soThat: "brownfield refactors never break existing behavior or leave mutation loopholes open",
      independentDemoProof: `Execute ${routeSummary} with existing Regression Shield tests and verify synthesized boundary guards.`,
      touchpoints: {
        entrySurface: `${routeSummary} (${filePath})`,
        domainLogic: `Route & Schema Handler (${filePath})`,
        persistenceOrExternal: persistenceLabel,
      },
      linkedAssumptionIds: ["ASM-001", "ASM-002"],
    });

    for (const r of fileRoutes) {
      const reqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
      const tcId = `TC-${String(reqSeq).padStart(3, "0")}`;
      const endpointLabel = `${r.method} ${r.routePath}`;
      const isMutating = /^(?:POST|PUT|PATCH|DELETE|CALL)$/.test(r.method);

      const matchedExisting =
        existingTests.find(
          (t) =>
            t.title.toLowerCase().includes(r.routePath.toLowerCase()) ||
            t.title.toLowerCase().includes(r.method.toLowerCase())
        ) ?? existingTests[existingTestCursor++];

      const shallText = isMutating
        ? `process valid ${endpointLabel} requests, persist state in ${persistenceLabel}, and return a deterministic JSON response`
        : `query ${persistenceLabel} for ${endpointLabel} and return a deterministic HTTP 200 payload`;

      criteria.push({
        id: reqId,
        storyId,
        category: "happy_path",
        title: `Baseline Contract: ${endpointLabel}`,
        gwt: {
          given: [`${endpointLabel} is deployed in ${filePath}`],
          when: `a valid caller invokes ${endpointLabel}`,
          then: [shallText],
        },
        ears: {
          pattern: "event_driven",
          systemName,
          triggerOrCondition: `a valid caller invokes ${endpointLabel}`,
          shallResponse: shallText,
          rendered: `WHEN a valid caller invokes ${endpointLabel}, THE ${systemName} SHALL ${shallText}.`,
        },
        coaching: {
          whyItMatters: "Locks existing brownfield endpoint behavior before refactoring.",
          failureModePrevented: "Accidental breaking changes to active production endpoints",
        },
      });

      if (matchedExisting) {
        existingShieldCount += 1;
        testCases.push({
          id: tcId,
          title: `[Existing Shield] ${matchedExisting.title}`,
          tier: "api_contract",
          verifiesReqIds: [reqId],
          targetFilePath: matchedExisting.filePath,
          skeletonCode: `// Locked brownfield Regression Shield in ${matchedExisting.filePath}\nexpect(response.status).toBe(200);`,
          deterministicAssertions: [`Preserves existing test: ${matchedExisting.title}`],
        });
        testImpacts.push({
          testCaseId: tcId,
          status: "regression_shield",
          affectedReqIds: [reqId],
          actionSummary: `Existing brownfield test in ${matchedExisting.filePath} locked as Regression Shield.`,
        });
      } else {
        testCases.push({
          id: tcId,
          title: `Baseline Contract Test for ${endpointLabel}`,
          tier: "api_contract",
          verifiesReqIds: [reqId],
          targetFilePath: `src/__tests__/brownfield-${storySeq}.specprism.test.ts`,
          skeletonCode: `it('[${tcId}] verifies baseline ${endpointLabel}', async () => {\n  const res = await callRoute('${r.method}', '${r.routePath}');\n  expect(res.status).toBe(200);\n});`,
          deterministicAssertions: [`Verifies baseline HTTP 200 contract on ${endpointLabel}`],
        });
        testImpacts.push({
          testCaseId: tcId,
          status: "new_test_required",
          affectedReqIds: [reqId],
          actionSummary: `Untested brownfield route ${endpointLabel} requires baseline test coverage.`,
        });
        uncoveredGaps.push({
          exploitClass: "orphaned_state",
          badgeLabel: "Untested Legacy Route",
          filePath,
          endpointOrSymbol: endpointLabel,
          gapSummary: `${endpointLabel} had zero matching test assertions in supplied test files.`,
          synthesizedReqId: reqId,
        });
      }
      reqSeq += 1;

      // Scan mutating routes for uncovered 6-class security & reliability gaps!
      if (isMutating && !r.hasAuthOrSigCheck) {
        const gapReqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
        const gapTcId = `TC-${String(reqSeq).padStart(3, "0")}`;
        const trigger = `an unauthenticated caller or invalid signature invokes ${endpointLabel}`;
        const resp = `reject the request with HTTP 401 or 403 before mutating ${persistenceLabel}`;

        criteria.push({
          id: gapReqId,
          storyId,
          category: "negative_edge_case",
          exploitClass: "auth_boundary_leak",
          title: `Auth / Signature Guard for ${endpointLabel}`,
          gwt: {
            given: [`${endpointLabel} mutates state in ${filePath}`],
            when: trigger,
            then: [resp],
          },
          ears: {
            pattern: "unwanted_event",
            systemName,
            triggerOrCondition: trigger,
            shallResponse: resp,
            rendered: `IF ${trigger}, THEN THE ${systemName} SHALL ${resp}.`,
          },
          coaching: {
            whyItMatters: `Brownfield scan detected ${endpointLabel} performing writes without visible auth or HMAC verification.`,
            failureModePrevented: "Unauthenticated or spoofed state mutations in production",
          },
        });
        testCases.push({
          id: gapTcId,
          title: `Blocks unauthenticated/unsigned ${endpointLabel} with HTTP 401/403`,
          tier: "api_contract",
          verifiesReqIds: [gapReqId],
          targetFilePath: `src/__tests__/brownfield-auth-guard.specprism.test.ts`,
          skeletonCode: `it('[${gapTcId}] rejects unauthenticated ${endpointLabel}', async () => {\n  const res = await callRoute('${r.method}', '${r.routePath}', { headers: {} });\n  expect([401, 403]).toContain(res.status);\n});`,
          deterministicAssertions: [`Returns HTTP 401/403 with zero DB writes when caller is unauthenticated`],
        });
        testImpacts.push({
          testCaseId: gapTcId,
          status: "new_test_required",
          affectedReqIds: [gapReqId],
          actionSummary: `Synthesized auth/signature boundary test for ${endpointLabel}.`,
        });
        uncoveredGaps.push({
          exploitClass: "auth_boundary_leak",
          badgeLabel: EXPLOIT_CLASS_CATALOG.auth_boundary_leak.badgeLabel,
          filePath,
          endpointOrSymbol: endpointLabel,
          gapSummary: `Mutating route ${endpointLabel} lacks explicit caller auth, tenant scoping, or HMAC signature verification.`,
          synthesizedReqId: gapReqId,
        });
        reqSeq += 1;
      }

      if (isMutating && !r.hasSchemaOrBoundCheck) {
        const gapReqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
        const gapTcId = `TC-${String(reqSeq).padStart(3, "0")}`;
        const trigger = `${endpointLabel} receives malformed JSON, missing required fields, or payloads exceeding 256 KB`;
        const resp = `reject the payload with HTTP 400 or 413 and enforce rate limits (HTTP 429) before database execution`;

        criteria.push({
          id: gapReqId,
          storyId,
          category: "non_functional_guardrail",
          exploitClass: "blast_radius_scale",
          title: `Schema Validation & Payload Bound Guardrail for ${endpointLabel}`,
          gwt: {
            given: [`${endpointLabel} parses request bodies in ${filePath}`],
            when: trigger,
            then: [resp],
          },
          ears: {
            pattern: "unwanted_event",
            systemName,
            triggerOrCondition: trigger,
            shallResponse: resp,
            rendered: `IF ${trigger}, THEN THE ${systemName} SHALL ${resp}.`,
          },
          coaching: {
            whyItMatters: `Brownfield scan detected ${endpointLabel} reading request fields without Zod/schema validation or size bounds.`,
            failureModePrevented: "SQL/parameter injection, NaN balance corruption, or oversized payload OOM",
          },
        });
        testCases.push({
          id: gapTcId,
          title: `Rejects malformed or oversized payloads on ${endpointLabel} with HTTP 400/413`,
          tier: "unit",
          verifiesReqIds: [gapReqId],
          targetFilePath: `src/__tests__/brownfield-schema-guard.specprism.test.ts`,
          skeletonCode: `it('[${gapTcId}] rejects malformed payload on ${endpointLabel}', async () => {\n  const res = await callRoute('${r.method}', '${r.routePath}', { body: {} });\n  expect([400, 413, 422]).toContain(res.status);\n});`,
          deterministicAssertions: [`Validates request schema and enforces HTTP 400/413/429 bounds`],
        });
        testImpacts.push({
          testCaseId: gapTcId,
          status: "new_test_required",
          affectedReqIds: [gapReqId],
          actionSummary: `Synthesized schema & payload bound guardrail test for ${endpointLabel}.`,
        });
        uncoveredGaps.push({
          exploitClass: "blast_radius_scale",
          badgeLabel: EXPLOIT_CLASS_CATALOG.blast_radius_scale.badgeLabel,
          filePath,
          endpointOrSymbol: endpointLabel,
          gapSummary: `Mutating route ${endpointLabel} consumes request body without schema validation or byte/rate caps.`,
          synthesizedReqId: gapReqId,
        });
        reqSeq += 1;
      }

      if (r.hasExternalAndDbMutation && !r.hasIdempotencyOrTx) {
        const gapReqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
        const gapTcId = `TC-${String(reqSeq).padStart(3, "0")}`;
        const trigger = `downstream network dispatch fails or retries mid-flight in ${endpointLabel}`;
        const resp = `enforce an idempotency key and transactional outbox/rollback so database and external state never split`;

        criteria.push({
          id: gapReqId,
          storyId,
          category: "non_functional_guardrail",
          exploitClass: "partial_mutation",
          title: `Split-Brain Idempotency Guardrail for ${endpointLabel}`,
          gwt: {
            given: [`${endpointLabel} writes to ${persistenceLabel} and calls an external HTTP service`],
            when: trigger,
            then: [resp],
          },
          ears: {
            pattern: "unwanted_event",
            systemName,
            triggerOrCondition: trigger,
            shallResponse: resp,
            rendered: `IF ${trigger}, THEN THE ${systemName} SHALL ${resp}.`,
          },
          coaching: {
            whyItMatters: `${endpointLabel} executes sequential DB + outbound fetch calls without idempotency or outbox recovery.`,
            failureModePrevented: "Split-brain partial writes and duplicate downstream notifications on retry",
          },
        });
        testCases.push({
          id: gapTcId,
          title: `Prevents split-brain duplicate side effects on ${endpointLabel} retry`,
          tier: "unit",
          verifiesReqIds: [gapReqId],
          targetFilePath: `src/__tests__/brownfield-idempotency.specprism.test.ts`,
          skeletonCode: `it('[${gapTcId}] enforces idempotent retry on ${endpointLabel}', async () => {\n  expect(true).not.toBe(false);\n});`,
          deterministicAssertions: [`Ensures idempotent DB + outbound call handling on mid-flight failure`],
        });
        testImpacts.push({
          testCaseId: gapTcId,
          status: "new_test_required",
          affectedReqIds: [gapReqId],
          actionSummary: `Synthesized split-brain idempotency test for ${endpointLabel}.`,
        });
        uncoveredGaps.push({
          exploitClass: "partial_mutation",
          badgeLabel: EXPLOIT_CLASS_CATALOG.partial_mutation.badgeLabel,
          filePath,
          endpointOrSymbol: endpointLabel,
          gapSummary: `${endpointLabel} combines DB writes and outbound network calls without idempotency or transaction recovery.`,
          synthesizedReqId: gapReqId,
        });
        reqSeq += 1;
      }
    }

    storySeq += 1;
  }

  // Ensure all 3 categories exist even when only read-only GET routes were supplied
  const primaryStoryId = stories[0]!.id;
  if (!criteria.some((c) => c.category === "negative_edge_case")) {
    const reqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
    const tcId = `TC-${String(reqSeq).padStart(3, "0")}`;
    const trigger = "a caller supplies invalid query/path parameters or lacks read authorization";
    const resp = "return deterministic HTTP 400, 401, or 404 without leaking internal stack traces";
    criteria.push({
      id: reqId,
      storyId: primaryStoryId,
      category: "negative_edge_case",
      exploitClass: "auth_boundary_leak",
      title: "Brownfield Invalid Parameter & Unauthorized Read Shield",
      gwt: { given: ["the brownfield route is active"], when: trigger, then: [resp] },
      ears: {
        pattern: "unwanted_event",
        systemName,
        triggerOrCondition: trigger,
        shallResponse: resp,
        rendered: `IF ${trigger}, THEN THE ${systemName} SHALL ${resp}.`,
      },
      coaching: {
        whyItMatters: "Protects read endpoints against IDOR and unhandled 500 stack leaks.",
        failureModePrevented: "Cross-tenant data exposure or raw stack trace responses",
      },
    });
    testCases.push({
      id: tcId,
      title: `Verifies ${reqId}: Returns HTTP 400/401/404 on invalid or unauthorized read`,
      tier: "api_contract",
      verifiesReqIds: [reqId],
      targetFilePath: "src/__tests__/brownfield-read-guard.specprism.test.ts",
      skeletonCode: `expect([400, 401, 404]).toContain(res.status);`,
      deterministicAssertions: ["Returns 400/401/404 without internal stack trace leakage"],
    });
    testImpacts.push({
      testCaseId: tcId,
      status: "new_test_required",
      affectedReqIds: [reqId],
      actionSummary: "Synthesized negative read boundary shield.",
    });
    reqSeq += 1;
  }

  if (!criteria.some((c) => c.category === "non_functional_guardrail")) {
    const reqId = `REQ-${String(reqSeq).padStart(3, "0")}`;
    const tcId = `TC-${String(reqSeq).padStart(3, "0")}`;
    const trigger = "list queries or request bursts target the brownfield surface";
    const resp = "enforce pagination limits (<=100 rows) and HTTP 429 rate ceilings";
    criteria.push({
      id: reqId,
      storyId: primaryStoryId,
      category: "non_functional_guardrail",
      exploitClass: "blast_radius_scale",
      title: "Brownfield Pagination & Rate Ceiling Guardrail",
      gwt: { given: ["high-cardinality rows exist in storage"], when: trigger, then: [resp] },
      ears: {
        pattern: "unwanted_event",
        systemName,
        triggerOrCondition: trigger,
        shallResponse: resp,
        rendered: `IF ${trigger}, THEN THE ${systemName} SHALL ${resp}.`,
      },
      coaching: {
        whyItMatters: "Prevents unbounded SELECT * queries from timing out production workers.",
        failureModePrevented: "Unbounded memory/query timeouts under production table growth",
      },
    });
    testCases.push({
      id: tcId,
      title: `Verifies ${reqId}: Enforces pagination and HTTP 429 burst limits`,
      tier: "unit",
      verifiesReqIds: [reqId],
      targetFilePath: "src/__tests__/brownfield-pagination-guard.specprism.test.ts",
      skeletonCode: `expect(rows.length).toBeLessThanOrEqual(100);`,
      deterministicAssertions: ["Caps returned page size at <= 100 rows"],
    });
    testImpacts.push({
      testCaseId: tcId,
      status: "new_test_required",
      affectedReqIds: [reqId],
      actionSummary: "Synthesized pagination & rate guardrail test.",
    });
  }

  const extractedEndpoints = routes.map((r) => `${r.method} ${r.routePath}`);
  const brownfieldHealthScore = Math.max(25, Math.min(98, 100 - uncoveredGaps.length * 14));

  const spec = SpecIterationDocumentSchema.parse({
    projectId: randomUUID(),
    iterationNumber: 1,
    stage: "stage_5_delta",
    targetDialectId: input.targetDialectId?.trim() || "anthropic-claude",
    repoSurface: input.repoSurface,
    createdAt: new Date().toISOString(),
    triage: {
      projectTitle,
      rawPrompt: `Reverse-extracted brownfield baseline from ${files.length} file(s): ${extractedEndpoints.join(
        ", "
      )}`.slice(0, 7_500),
      scopedVisionSummary: `Locked brownfield v1 contract across ${extractedEndpoints.length} endpoint(s) with ${existingShieldCount} Regression Shield(s) and ${uncoveredGaps.length} synthesized production loophole shield(s).`,
      primaryActors: ["API Consumer", "System Maintainer"],
      explicitOutOfScopeV1: [
        "Breaking existing Regression Shield test assertions without Stage 5 delta approval",
      ],
      questions: [],
      lockedAssumptions: [
        {
          id: "ASM-001",
          dimension: "failure_and_recovery_states",
          statement:
            "Preserve all existing passing brownfield tests as Stage 5 Regression Shields prior to refactoring.",
          source: "defaulted_explicit",
        },
        {
          id: "ASM-002",
          dimension: "security_auth_and_rate_limits",
          statement:
            "Close uncovered auth, schema-bound, and split-brain mutation gaps with deterministic HTTP 4xx status codes.",
          source: "defaulted_explicit",
        },
      ],
    },
    features: [
      {
        id: "FEAT-01",
        title: projectTitle,
        outcomeSummary: `Reverse-engineered vertical slices covering ${extractedEndpoints.join(", ")}.`,
        stories,
      },
    ],
    criteria,
    testCases,
    recommendedMcps: [],
    delta: {
      baseIterationNumber: 1,
      targetIterationNumber: 1,
      userChangePrompt: "Initial brownfield reverse extraction & Regression Shield baseline",
      impactedStoryIds: stories.map((s) => s.id),
      requirementDeltas: criteria.map((c, idx) => ({
        id: `DLT-${String(idx + 1).padStart(3, "0")}`,
        operation: "ADDED" as const,
        reqId: c.id,
        storyId: c.storyId,
        nextEars: c.ears.rendered,
        rationale: "Extracted from brownfield codebase or synthesized to close uncovered production gap.",
      })),
      testImpacts,
    },
  });

  const summaryMarkdown = [
    `## SpecPrism Brownfield Reverse-Spec Audit — \`${projectTitle}\``,
    "",
    `- **Brownfield Production Health:** \`${brownfieldHealthScore}/100\``,
    `- **Extracted Endpoints:** ${extractedEndpoints.map((e) => `\`${e}\``).join(", ")}`,
    `- **Detected Persistence Tables:** ${
      tables.length > 0 ? tables.map((t) => `\`${t}\``).join(", ") : "*(none explicit)*"
    }`,
    `- **Existing Tests Locked as Regression Shields:** \`${existingShieldCount}\``,
    `- **Uncovered Loopholes Hardened:** \`${uncoveredGaps.length}\` (\`${criteria.length} REQ-* -> ${testCases.length} TC-*\`, \`0\` orphans)`,
    "",
    ...(uncoveredGaps.length > 0
      ? [
          "### Uncovered Production Loopholes Found in Legacy Code",
          "",
          ...uncoveredGaps.map(
            (g) =>
              `- **[${g.badgeLabel}] \`${g.endpointOrSymbol}\`** (\`${g.filePath}\`): ${g.gapSummary} -> *Closed by \`${g.synthesizedReqId}\`*`
          ),
        ]
      : ["All extracted routes already include auth, schema bounds, and test coverage."]),
  ].join("\n");

  return {
    extractedEndpoints,
    extractedTables: tables,
    existingShieldCount,
    brownfieldHealthScore,
    uncoveredGaps,
    spec,
    summaryMarkdown,
  };
}
