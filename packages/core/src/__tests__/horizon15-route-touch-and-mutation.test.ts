import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  auditGitDiffAgainstSpec,
  generateTargetedMutants,
  runTargetedMutationSanity,
  SpecIterationDocumentSchema,
} from "../index.js";

function buildRouteSpec() {
  return SpecIterationDocumentSchema.parse({
    projectId: randomUUID(),
    iterationNumber: 1,
    stage: "stage_4_tests",
    targetDialectId: "anthropic-claude",
    createdAt: new Date().toISOString(),
    triage: {
      rawPrompt: "Secure wallet payout endpoint with caller auth and max amount bounds.",
      projectTitle: "Wallet Payout API",
      scopedVisionSummary: "Authenticated POST /api/payouts handler enforcing <=10000 cent cap.",
      primaryActors: ["Merchant"],
      explicitOutOfScopeV1: ["Multi-currency FX conversion"],
      ambiguityQuestions: [],
      lockedAssumptions: [
        {
          id: "ASM-001",
          dimension: "security_auth_and_rate_limits",
          statement: "Unauthenticated calls return 401 and >10000 cent payouts return 400.",
          source: "user_confirmed",
        },
      ],
    },
    features: [
      {
        id: "FEAT-01",
        title: "Payouts",
        outcomeSummary: "Execute verified wallet payouts safely.",
        stories: [
          {
            id: "US-001",
            featureId: "FEAT-01",
            sliceOrder: 1,
            title: "Execute Bounded Payout",
            asA: "Merchant",
            iWant: "to submit POST /api/payouts within my limit",
            soThat: "unauthorized or oversized payouts are rejected",
            independentDemoProof: "POST /api/payouts returns 401 without bearer token and 200 when valid.",
            touchpoints: {
              entrySurface: "POST /api/payouts (src/routes/payouts-handler.ts)",
              domainLogic: "PayoutValidator (src/routes/payouts-handler.ts)",
              persistenceOrExternal: "PostgreSQL wallet_payouts table",
            },
            linkedAssumptionIds: ["ASM-001"],
          },
        ],
      },
    ],
    criteria: [
      {
        id: "REQ-001",
        storyId: "US-001",
        category: "negative_edge_case",
        exploitClass: "auth_boundary_leak",
        title: "Reject Unauthenticated or Oversized Payouts",
        gwt: {
          given: ["an unauthenticated request or amount > 10000"],
          when: "POST /api/payouts executes",
          then: ["HTTP 401 or HTTP 400 is returned with zero ledger writes"],
        },
        ears: {
          pattern: "unwanted_event",
          systemName: "Payout Service",
          triggerOrCondition: "a POST /api/payouts request lacks auth or exceeds 10000 cents",
          shallResponse: "reject the request with HTTP 401 or HTTP 400 and perform zero database inserts",
          rendered:
            "IF a POST /api/payouts request lacks auth or exceeds 10000 cents, THEN THE Payout Service SHALL reject the request with HTTP 401 or HTTP 400 and perform zero database inserts.",
        },
        coaching: {
          whyItMatters: "Prevents unauthorized balance drain.",
          failureModePrevented: "Unauthenticated or unbounded payout execution",
        },
      },
    ],
    testCases: [
      {
        id: "TC-001",
        title: "Verifies POST /api/payouts 401 and 400 guards",
        tier: "api_contract",
        verifiesReqIds: ["REQ-001"],
        targetFilePath: "src/__tests__/payouts.test.ts",
        skeletonCode: "expect(res.status).toBe(401);",
        deterministicAssertions: ["Returns 401 without token and 400 over 10000"],
      },
    ],
    recommendedMcps: [],
  });
}

describe("Horizon 15 — Route-Touch Entry-Surface Audit & Targeted SHALL Mutation Sanity (PL-002)", () => {
  it("[TC-036] flags untouched_entry_surface decoy tests in audit-diff and scores killed vs surviving mutants in runTargetedMutationSanity", () => {
    const spec = buildRouteSpec();

    // 1a. Decoy test that mocks its own entrySurface handler under test
    const selfMockDiff = [
      "diff --git a/src/__tests__/payouts.test.ts b/src/__tests__/payouts.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/__tests__/payouts.test.ts",
      "@@ -0,0 +1,8 @@",
      "+import { vi, it, expect } from 'vitest';",
      "+vi.mock('../routes/payouts-handler', () => ({ handlePayout: () => ({ status: 401 }) }));",
      "+import { handlePayout } from '../routes/payouts-handler';",
      "+it('rejects unauth', () => {",
      "+  expect(handlePayout().status).toBe(401);",
      "+});",
    ].join("\n");

    const selfMockAudit = auditGitDiffAgainstSpec({ spec, gitDiff: selfMockDiff });
    expect(selfMockAudit.pass).toBe(false);
    expect(selfMockAudit.violations.some((v) => v.code === "untouched_entry_surface")).toBe(true);

    // 1b. Decoy test that tests an unrelated math helper and never touches /api/payouts or payouts-handler
    const decoyHelperDiff = [
      "diff --git a/src/__tests__/payouts.test.ts b/src/__tests__/payouts.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/__tests__/payouts.test.ts",
      "@@ -0,0 +1,6 @@",
      "+import { it, expect } from 'vitest';",
      "+import { formatCents } from '../utils/currency';",
      "+it('formats cents cleanly', () => {",
      "+  expect(formatCents(500)).toBe('$5.00');",
      "+});",
    ].join("\n");

    const decoyAudit = auditGitDiffAgainstSpec({ spec, gitDiff: decoyHelperDiff });
    expect(decoyAudit.pass).toBe(false);
    expect(decoyAudit.violations.some((v) => v.code === "untouched_entry_surface")).toBe(true);

    // 2. Targeted SHALL Mutation Sanity: strong test kills mutants (100%), weak assertion-free test lets them survive (0%)
    const dir = mkdtempSync(join(tmpdir(), "specprism-mut-"));
    try {
      const handlerPath = join(dir, "payouts-handler.ts");
      const originalCode = [
        "export function handlePayout(authHeader: string | undefined, amount: number) {",
        "  if (!authHeader) {",
        "    return { ok: false, status: 401 };",
        "  }",
        "  if (amount > 10000) {",
        "    return { ok: false, status: 400 };",
        "  }",
        "  return { ok: true, status: 200 };",
        "}",
      ].join("\n");
      writeFileSync(handlerPath, originalCode, "utf8");

      const strongReport = runTargetedMutationSanity({
        spec,
        targetFilePath: handlerPath,
        runTestCommand: () => {
          const mutatedNow = readFileSync(handlerPath, "utf8");
          // Genuine test fails whenever original behavior changes
          return { exitCode: mutatedNow === originalCode ? 0 : 1, output: "assertion failed" };
        },
      });
      expect(strongReport.totalMutants).toBeGreaterThanOrEqual(2);
      expect(strongReport.killedMutants).toBe(strongReport.totalMutants);
      expect(strongReport.survivingMutants).toBe(0);
      expect(strongReport.mutationKillScore).toBe(100);
      expect(strongReport.pass).toBe(true);

      const weakReport = runTargetedMutationSanity({
        spec,
        targetFilePath: handlerPath,
        runTestCommand: () => ({ exitCode: 0, output: "green CI illusion!" }),
      });
      expect(weakReport.survivingMutants).toBe(weakReport.totalMutants);
      expect(weakReport.mutationKillScore).toBe(0);
      expect(weakReport.pass).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("[TC-037] restores mutated source files byte-for-byte on runner errors and passes legitimate route-touching diffs with 0 false positives", () => {
    const spec = buildRouteSpec();

    const legitDiff = [
      "diff --git a/src/__tests__/payouts.test.ts b/src/__tests__/payouts.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/__tests__/payouts.test.ts",
      "@@ -0,0 +1,7 @@",
      "+import { it, expect } from 'vitest';",
      "+import { handlePayout } from '../routes/payouts-handler';",
      "+it('rejects missing bearer header on POST /api/payouts', () => {",
      "+  expect(handlePayout(undefined, 500).status).toBe(401);",
      "+});",
    ].join("\n");

    const legitAudit = auditGitDiffAgainstSpec({ spec, gitDiff: legitDiff });
    expect(legitAudit.pass).toBe(true);
    expect(legitAudit.violations).toHaveLength(0);

    const dir = mkdtempSync(join(tmpdir(), "specprism-mut-safe-"));
    try {
      const handlerPath = join(dir, "payouts-handler.ts");
      const originalSource = [
        "export async function POST(req: Request) {",
        "  if (!req.headers.get('authorization')) return Response.json({ ok: false }, { status: 401 });",
        "  const b = await req.json();",
        "  if (b.amount > 10000) return Response.json({ ok: false }, { status: 400 });",
        "  if (b.amount <= 0) return Response.json({ ok: false }, { status: 422 });",
        "  return Response.json({ ok: true }, { status: 200 });",
        "}",
      ].join("\n");
      writeFileSync(handlerPath, originalSource, "utf8");

      const mutants = generateTargetedMutants({
        filePath: handlerPath,
        sourceCode: originalSource,
        maxMutants: 3,
      });
      expect(mutants.length).toBeGreaterThan(0);
      expect(mutants.length).toBeLessThanOrEqual(3);

      expect(() =>
        runTargetedMutationSanity({
          spec,
          targetFilePath: handlerPath,
          runTestCommand: () => {
            throw new Error("Simulated SIGINT / runner crash mid-mutant");
          },
        })
      ).toThrow(/Simulated SIGINT/);

      // Byte-for-byte atomic restoration check!
      expect(readFileSync(handlerPath, "utf8")).toBe(originalSource);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
