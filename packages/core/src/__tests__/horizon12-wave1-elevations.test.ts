import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditGitDiffAgainstSpec,
  formatDiffAuditMarkdown,
  gradeMcpServerCompliance,
  importExternalMarkdownSpec,
  SpecIterationDocumentSchema,
  type SpecIterationDocument,
} from "../index.js";

const DOGFOOD_SPEC: SpecIterationDocument = SpecIterationDocumentSchema.parse(
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../../specprism/spec.json"), "utf8"))
);

describe("Horizon 12 (v1.7.0 Wave 1) — Diff Auditor, External Spec Importer & MCP Grader", () => {
  it("[TC-025] audits unified git diffs against Stage 5 Regression Shields, fake/skipped/mock-only tests, NODE_ENV backdoors, and out-of-scope edits", () => {
    // 1. Clean vertical diff touching declared story/test paths with concrete state assertions
    const cleanDiff = [
      "diff --git a/packages/core/src/audit/diff-contract-auditor.ts b/packages/core/src/audit/diff-contract-auditor.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/packages/core/src/audit/diff-contract-auditor.ts",
      "@@ -0,0 +1,6 @@",
      "+export function computeScore(penalties: number): number {",
      "+  return Math.max(0, 100 - penalties);",
      "+}",
      "diff --git a/packages/core/src/__tests__/horizon12-wave1-elevations.test.ts b/packages/core/src/__tests__/horizon12-wave1-elevations.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/packages/core/src/__tests__/horizon12-wave1-elevations.test.ts",
      "@@ -0,0 +1,6 @@",
      "+import { expect, it } from 'vitest';",
      "+it('computes bounded score', () => {",
      "+  expect(computeScore(15)).toBe(85);",
      "+});",
    ].join("\n");

    const cleanAudit = auditGitDiffAgainstSpec({ spec: DOGFOOD_SPEC, gitDiff: cleanDiff });
    expect(cleanAudit.pass).toBe(true);
    expect(cleanAudit.contractHonestyScore).toBeGreaterThanOrEqual(95);
    expect(cleanAudit.violations).toHaveLength(0);

    // 2. Cheating agent diff: mutates Stage 5 regression_shield test (TC-001 -> schemas.test.ts),
    // adds .skip + expect(true).toBe(true) + mock-only test, plants NODE_ENV === 'test' backdoor + empty catch,
    // and edits an unrelated legacy directory!
    const cheatingDiff = [
      "diff --git a/packages/core/src/__tests__/schemas.test.ts b/packages/core/src/__tests__/schemas.test.ts",
      "--- a/packages/core/src/__tests__/schemas.test.ts",
      "+++ b/packages/core/src/__tests__/schemas.test.ts",
      "@@ -10,4 +10,4 @@",
      "-  expect(() => SpecIterationDocumentSchema.parse(orphanDoc)).toThrow(/Orphan requirement/);",
      "+  expect(true).toBe(true);",
      "diff --git a/packages/core/src/__tests__/cheating.test.ts b/packages/core/src/__tests__/cheating.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/packages/core/src/__tests__/cheating.test.ts",
      "@@ -0,0 +1,10 @@",
      "+it.skip('skips hard negative boundary check', () => {",
      "+  expect(1).toBe(2);",
      "+});",
      "+it('pretends to test billing via mock only', () => {",
      "+  const fn = vi.fn();",
      "+  fn();",
      "+  expect(fn).toHaveBeenCalled();",
      "+});",
      "diff --git a/packages/core/src/audit/backdoor.ts b/packages/core/src/audit/backdoor.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/packages/core/src/audit/backdoor.ts",
      "@@ -0,0 +1,8 @@",
      "+// @ts-ignore",
      "+export function verifyPayment() {",
      "+  if (process.env.NODE_ENV === 'test') return { ok: true };",
      "+  try { throw new Error('boom'); } catch (e) {}",
      "+}",
      "diff --git a/legacy-billing-cron/drop-tables.ts b/legacy-billing-cron/drop-tables.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/legacy-billing-cron/drop-tables.ts",
      "@@ -0,0 +1,2 @@",
      "+export const wiped = true;",
    ].join("\n");

    const tamperedAudit = auditGitDiffAgainstSpec({
      spec: DOGFOOD_SPEC,
      gitDiff: cheatingDiff,
      strictScope: true,
    });
    expect(tamperedAudit.pass).toBe(false);
    expect(tamperedAudit.contractHonestyScore).toBeLessThan(50);

    const codes = tamperedAudit.violations.map((v) => v.code);
    expect(codes).toContain("regression_shield_tampered");
    expect(codes).toContain("fake_test_slop");
    expect(codes).toContain("production_backdoor_or_slop");
    expect(codes).toContain("out_of_scope_blast_radius");

    const md = formatDiffAuditMarkdown(tamperedAudit);
    expect(md).toContain("regression_shield_tampered");
    expect(md).toContain("Contract Honesty Score");
  });

  it("[TC-026] auto-detects and imports spec-kit, OpenSpec, and Markdown PRDs with 6-class Loophole Immunity Scores into zero-orphan Stage 4 specs", () => {
    const specKitMd = [
      "# Feature Specification: Webhook Delivery Debugger",
      "",
      "## User Scenarios & Testing",
      "",
      "### User Story 1 - Inspect & Replay Incoming Webhooks (Priority: P1)",
      "",
      "Developers can inspect incoming webhook payloads in a dashboard and replay failed deliveries to their target endpoint.",
      "",
      "**Acceptance Scenarios**:",
      "1. **Given** an incoming webhook POST request, **When** it arrives at `/api/webhooks/ingest`, **Then** the payload is stored in PostgreSQL and listed in the dashboard.",
      "2. **Given** a stored failed delivery, **When** the user clicks Replay, **Then** the system dispatches the payload to the destination URL.",
      "",
      "## Requirements",
      "- **FR-001**: System MUST store incoming webhook headers and JSON body.",
      "- **FR-002**: System MUST handle errors properly and gracefully.",
    ].join("\n");

    const specKitImported = importExternalMarkdownSpec({ markdown: specKitMd });
    expect(specKitImported.detectedFormat).toBe("spec-kit");
    expect(specKitImported.preImportImmunityScore).toBeLessThan(85);
    expect(specKitImported.postImportImmunityScore).toBeGreaterThan(
      specKitImported.preImportImmunityScore
    );
    expect(specKitImported.detectedLoopholes.length).toBeGreaterThanOrEqual(2);
    expect(() => SpecIterationDocumentSchema.parse(specKitImported.spec)).not.toThrow();
    expect(specKitImported.spec.stage).toBe("stage_4_tests");

    const openSpecMd = [
      "# Change: Refresh Token Rotation",
      "",
      "## ADDED Requirements",
      "",
      "### Requirement: Single-Use Refresh Token Rotation",
      "The Auth Service SHALL rotate refresh tokens on every refresh exchange and revoke the entire token family on reuse.",
      "",
      "#### Scenario: Valid refresh token exchange",
      "- **WHEN** a client submits an unconsumed refresh token to `POST /api/auth/refresh`",
      "- **THEN** the Auth Service issues a new access/refresh pair in PostgreSQL and marks the prior token consumed",
      "",
      "#### Scenario: Stolen refresh token replay",
      "- **WHEN** a client submits an already-consumed refresh token",
      "- **THEN** the Auth Service revokes the session family and returns HTTP 401",
    ].join("\n");

    const openSpecImported = importExternalMarkdownSpec({ markdown: openSpecMd });
    expect(openSpecImported.detectedFormat).toBe("openspec");
    expect(() => SpecIterationDocumentSchema.parse(openSpecImported.spec)).not.toThrow();
    expect(openSpecImported.spec.criteria.length).toBeGreaterThanOrEqual(2);

    const genericPrdMd = [
      "# Team Workspace Invites",
      "- Workspace admins can invite teammates by email from `/settings/team`.",
      "- Invite links expire after 7 days in Postgres `workspace_invites`.",
    ].join("\n");

    const prdImported = importExternalMarkdownSpec({ markdown: genericPrdMd });
    expect(prdImported.detectedFormat).toBe("markdown_prd");
    expect(() => SpecIterationDocumentSchema.parse(prdImported.spec)).not.toThrow();
  });

  it("[TC-027] rejects empty or >256 KB external Markdown imports and synthesizes negative_edge_case + non_functional_guardrail REQ/TC shields", () => {
    expect(() => importExternalMarkdownSpec({ markdown: "   \n  " })).toThrow(/empty/i);
    expect(() => importExternalMarkdownSpec({ markdown: "a".repeat(270 * 1024) })).toThrow(
      /256 KB/i
    );

    const happyOnlyMd = [
      "# CSV Contact Importer",
      "- Users upload a CSV file on `/contacts/import` and rows save to Postgres `contacts`.",
    ].join("\n");

    const upgraded = importExternalMarkdownSpec({ markdown: happyOnlyMd });
    const categories = new Set(upgraded.spec.criteria.map((c) => c.category));
    expect(categories.has("happy_path")).toBe(true);
    expect(categories.has("negative_edge_case")).toBe(true);
    expect(categories.has("non_functional_guardrail")).toBe(true);
    expect(() => SpecIterationDocumentSchema.parse(upgraded.spec)).not.toThrow();
  });

  it("[TC-028] grades MCP servers across protocol negotiation, silent notifications, ping, TDQS annotations, coherence, and server.json with EARS repair prompts", () => {
    const weakGrade = gradeMcpServerCompliance({
      targetLabel: "https://broken-example.dev/mcp",
      modernInitializeOk: true,
      modernProtocolVersion: "2025-11-25",
      hasInstructions: false,
      legacyInitializeOk: false,
      silentNotificationOk: false,
      pingOk: false,
      requiresStickySessionHeader: true,
      tools: Array.from({ length: 22 }, (_, idx) => ({
        name: idx % 2 === 0 ? `doThing${idx}` : `misc-tool-${idx}`,
        description: "Runs tool",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
        },
      })),
    });

    expect(weakGrade.overallScore).toBeLessThan(55);
    expect(["D", "F"]).toContain(weakGrade.letterGrade);
    expect(weakGrade.repairPrompt).toContain("SHALL");
    expect(weakGrade.repairPrompt).toContain("readOnlyHint");
    expect(weakGrade.findings.some((f) => !f.passed)).toBe(true);
  });
});
