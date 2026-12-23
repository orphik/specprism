import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SPECPRISM_CORE_VERSION } from "@specprism/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatCliBanner,
  formatCliHelp,
  isDirectCliExecution,
  resolveLocalGitDiff,
  runCli,
  runCliAsync,
  syncUatReportToCloud,
} from "../index.js";
import { scaffoldHooks } from "../hook-templates.js";

function buildSampleSpecJson() {
  return {
    projectId: "11111111-1111-4111-8111-111111111111",
    iterationNumber: 1,
    stage: "stage_4_tests",
    targetDialectId: "anthropic-claude",
    createdAt: "2026-11-26T19:00:00.000Z",
    triage: {
      rawPrompt: "Build webhook dispatcher",
      projectTitle: "Webhook Dispatcher",
      scopedVisionSummary: "Reliable signed webhook delivery with retries.",
      primaryActors: ["Merchant Developer"],
      explicitOutOfScopeV1: ["Custom scripting"],
      questions: [],
      lockedAssumptions: [
        {
          id: "ASM-001",
          dimension: "failure_and_recovery_states",
          statement: "Retry failed webhook deliveries 3 times with exponential backoff.",
          source: "user_confirmed",
        },
      ],
    },
    features: [
      {
        id: "FEAT-01",
        title: "Signed Delivery",
        outcomeSummary: "Delivers HMAC-signed webhooks end-to-end.",
        stories: [
          {
            id: "US-001",
            featureId: "FEAT-01",
            sliceOrder: 1,
            title: "Dispatch signed webhook",
            asA: "Merchant Developer",
            iWant: "events signed with HMAC-SHA256",
            soThat: "receivers verify authenticity",
            touchpoints: {
              entrySurface: "POST /api/webhooks/dispatch",
              domainLogic: "signPayloadHmacSha256",
              persistenceOrExternal: "PostgreSQL webhook_deliveries table",
            },
            independentDemoProof: "POST /api/webhooks/dispatch stores delivery row and header.",
            linkedAssumptionIds: ["ASM-001"],
          },
        ],
      },
    ],
    recommendedMcps: [],
    criteria: [
      {
        id: "REQ-001",
        storyId: "US-001",
        category: "happy_path",
        title: "Attach HMAC signature header",
        gwt: {
          given: ["an active webhook endpoint"],
          when: "an event is dispatched",
          then: ["X-Webhook-Signature header is attached"],
        },
        ears: {
          pattern: "event_driven",
          triggerOrCondition: "an event is dispatched",
          systemName: "Webhook Dispatcher",
          shallResponse: "attach an HMAC-SHA256 X-Webhook-Signature header",
          rendered:
            "WHEN an event is dispatched, THE Webhook Dispatcher SHALL attach an HMAC-SHA256 X-Webhook-Signature header.",
        },
        coaching: {
          whyItMatters: "Prevents forged webhook payloads.",
          failureModePrevented: "Spoofed event injection.",
        },
      },
    ],
    testCases: [
      {
        id: "TC-001",
        title: "Verifies HMAC signature header on dispatch",
        tier: "api_contract",
        verifiesReqIds: ["REQ-001"],
        targetFilePath: "tests/webhooks.contract.test.ts",
        deterministicAssertions: ["Asserts X-Webhook-Signature header is present"],
        skeletonCode: "expect(res.headers['x-webhook-signature']).toBeDefined();",
      },
    ],
  };
}

describe("specprism CLI", () => {
  it("prints v2.0.x banner, audit-diff, mutate-check, import, adopt, redteam, audit-mcp, verify-run, sync-surface, ci-guard, issues & edit-req help, and MCP 2026-07-28 readiness", async () => {
    expect(formatCliBanner()).toContain("3.2.3");
    expect(formatCliBanner()).toContain("2026-07-28");
    expect(formatCliHelp()).toContain("specprism audit-diff");
    expect(formatCliHelp()).toContain("specprism mutate-check");
    expect(formatCliHelp()).toContain("specprism import");
    expect(formatCliHelp()).toContain("specprism adopt");
    expect(formatCliHelp()).toContain("specprism redteam");
    expect(formatCliHelp()).toContain("specprism audit-mcp");
    expect(formatCliHelp()).toContain("specprism ci-guard");
    expect(formatCliHelp()).toContain("specprism verify-run");
    expect(formatCliHelp()).toContain("specprism sync-surface");
    expect(formatCliHelp()).toContain("specprism issues");
    expect(formatCliHelp()).toContain("specprism edit-req");
    expect(runCli(["--version"])).toBe(0);
    expect(runCli(["--help"])).toBe(0);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const timeoutSync = await syncUatReportToCloud({
      apiUrl: "https://spec-prism.app",
      projectId: "11111111-1111-4111-8111-111111111111",
      token: "sp_pat_test_123",
      rawReport: "{}",
      fetchImpl: (async () => {
        throw new Error("connect ETIMEDOUT");
      }) as unknown as typeof fetch,
    });
    expect(timeoutSync.synced).toBe(false);
    expect(timeoutSync.warning).toContain("ETIMEDOUT");
    warnSpy.mockRestore();
  });

  it("ingests post-code Vitest JSON via verify-run and emits UAT scorecard, repair prompt, and bug backlog", () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-cli-uat-"));
    try {
      const specPath = join(dir, "spec.json");
      const repPath = join(dir, "vitest.json");
      const outMd = join(dir, "UAT.md");
      const repairMd = join(dir, "REPAIR.md");
      const bugsMd = join(dir, "BUGS.md");
      writeFileSync(specPath, JSON.stringify(buildSampleSpecJson(), null, 2), "utf8");
      writeFileSync(
        repPath,
        JSON.stringify({
          testResults: [
            {
              name: "tests/webhooks.contract.test.ts",
              assertionResults: [
                {
                  fullName: "[TC-001] Verifies HMAC signature header on dispatch",
                  status: "failed",
                  failureMessages: ["Expected header x-webhook-signature to be defined"],
                },
              ],
            },
          ],
        }),
        "utf8"
      );

      expect(
        runCli([
          "verify-run",
          specPath,
          repPath,
          "--out",
          outMd,
          "--repair-out",
          repairMd,
          "--bugs-out",
          bugsMd,
        ])
      ).toBe(0);
      expect(readFileSync(outMd, "utf8")).toContain("<!-- specprism-uat-report -->");
      expect(readFileSync(repairMd, "utf8")).toContain("REQ-001");
      expect(readFileSync(bugsMd, "utf8")).toContain("[UAT Bug] REQ-001");

      // --strict exits 1 when releaseReady is false
      expect(runCli(["verify-run", specPath, repPath, "--strict"])).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports vertical story issues backlog and gh issue create script", () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-cli-issues-"));
    try {
      const specPath = join(dir, "spec.json");
      const outMd = join(dir, "ISSUES.md");
      const outSh = join(dir, "create-issues.sh");
      writeFileSync(specPath, JSON.stringify(buildSampleSpecJson(), null, 2), "utf8");

      expect(runCli(["issues", specPath, "--out", outMd, "--gh-script", outSh])).toBe(0);
      expect(readFileSync(outMd, "utf8")).toContain("US-001");
      expect(readFileSync(outSh, "utf8")).toContain("gh issue create");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs ci-guard Markdown generation and blocks drifted orphan REQs", () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-cli-ciguard-"));
    try {
      const specPath = join(dir, "spec.json");
      const outMd = join(dir, "PR_GUARD.md");
      const sample = buildSampleSpecJson();
      writeFileSync(specPath, JSON.stringify(sample, null, 2), "utf8");

      expect(runCli(["ci-guard", specPath, "--out", outMd])).toBe(0);
      expect(readFileSync(outMd, "utf8")).toContain("<!-- specprism-pr-guard -->");

      // Introduce an orphan REQ-002
      sample.criteria.push({
        ...sample.criteria[0]!,
        id: "REQ-002",
        title: "Orphan requirement",
      });
      writeFileSync(specPath, JSON.stringify(sample, null, 2), "utf8");
      expect(runCli(["ci-guard", specPath, "--out", outMd])).toBe(1);
      expect(readFileSync(outMd, "utf8")).toContain("BLOCKED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surgically edits REQ-* EARS clauses and ASM-* assumptions while rejecting invalid SHALL edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-cli-110-"));
    try {
      const specPath = join(dir, "spec.json");
      writeFileSync(specPath, JSON.stringify(buildSampleSpecJson(), null, 2), "utf8");

      // Reject missing uppercase SHALL
      expect(
        runCli([
          "edit-req",
          specPath,
          "REQ-001",
          "When an event is dispatched, the system should maybe sign it.",
        ])
      ).toBe(1);

      // Valid EARS edit
      expect(
        runCli([
          "edit-req",
          specPath,
          "REQ-001",
          "WHEN an event is dispatched, THE Webhook Dispatcher SHALL attach X-Webhook-Signature and X-Webhook-Timestamp headers.",
        ])
      ).toBe(0);

      // Valid ASM edit
      expect(
        runCli([
          "edit-asm",
          specPath,
          "ASM-001",
          "Retry failed webhook deliveries 5 times with jittered exponential backoff.",
        ])
      ).toBe(0);

      const saved = JSON.parse(readFileSync(specPath, "utf8"));
      expect(saved.criteria[0].ears.rendered).toContain("X-Webhook-Timestamp");
      expect(saved.triage.lockedAssumptions[0].statement).toContain("5 times with jittered");
      expect(saved.triage.lockedAssumptions[0].source).toBe("user_edited");
      expect(runCli(["validate", specPath])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("[TC-022] resolves POSIX global/npx symlinked bin paths (/usr/bin/specprism -> realpath) when invoked directly", () => {
    const realTarget = resolve("/usr/lib/node_modules/specprism/dist/index.js");
    const otherTarget = resolve("/usr/lib/node_modules/other-cli/dist/index.js");
    const metaUrl = pathToFileURL(realTarget).href;
    expect(isDirectCliExecution(metaUrl, "/usr/bin/specprism", () => realTarget)).toBe(true);
    expect(isDirectCliExecution(metaUrl, "/usr/bin/other-cli", () => otherTarget)).toBe(false);
  });

  it("executes audit-diff, import (.specify / OpenSpec), and audit-mcp CLI subcommands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-cli-wave1-"));
    try {
      const mdPath = join(dir, "spec.md");
      const importedSpecPath = join(dir, "imported-spec.json");
      const auditMdPath = join(dir, "LOOPHOLE_AUDIT.md");
      writeFileSync(
        mdPath,
        [
          "# Feature Specification:Billing Export",
          "### User Story 1 - CSV Export (Priority: P1)",
          "**Acceptance Scenarios**:",
          "1. **Given** an admin user, **When** they click Export on `/billing`, **Then** invoices download as CSV.",
        ].join("\n"),
        "utf8"
      );

      expect(
        runCli(["import", mdPath, "--out", importedSpecPath, "--audit-out", auditMdPath])
      ).toBe(0);
      expect(readFileSync(auditMdPath, "utf8")).toContain("spec-kit");
      expect(runCli(["validate", importedSpecPath])).toBe(0);

      // Test audit-diff blocking fake .skip test
      const fakeDiffPath = join(dir, "fake.diff");
      const diffAuditMd = join(dir, "DIFF_AUDIT.md");
      writeFileSync(
        fakeDiffPath,
        [
          "diff --git a/src/__tests__/csv-export.specprism.test.ts b/src/__tests__/csv-export.specprism.test.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/__tests__/csv-export.specprism.test.ts",
          "@@ -0,0 +1,3 @@",
          "+it.skip('skips real check', () => {",
          "+  expect(true).toBe(true);",
          "+});",
        ].join("\n"),
        "utf8"
      );
      expect(runCli(["audit-diff", importedSpecPath, fakeDiffPath, "--out", diffAuditMd])).toBe(1);
      expect(readFileSync(diffAuditMd, "utf8")).toContain("fake_test_slop");

      // Test audit-mcp against offline snapshot JSON
      const snapPath = join(dir, "mcp-snapshot.json");
      const mcpAuditOut = join(dir, "MCP_AUDIT.md");
      writeFileSync(
        snapPath,
        JSON.stringify({
          targetLabel: "https://demo.example.com/mcp",
          modernInitializeOk: true,
          modernProtocolVersion: "2026-07-28",
          hasInstructions: true,
          legacyInitializeOk: true,
          silentNotificationOk: true,
          pingOk: true,
          requiresStickySessionHeader: false,
          tools: [
            {
              name: "demo_verify_contract",
              description:
                "Verify software specification contract deterministically with zero side effects.",
              annotations: {
                title: "Verify Contract",
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  specId: { type: "string", description: "Specification UUID to audit." },
                },
              },
            },
          ],
        }),
        "utf8"
      );

      expect(
        await runCliAsync([
          "audit-mcp",
          snapPath,
          "--server-json",
          resolve(import.meta.dirname, "../../../public-skill/server.json"),
          "--out",
          mcpAuditOut,
          "--strict",
        ])
      ).toBe(0);
      expect(readFileSync(mcpAuditOut, "utf8")).toContain("100/100");

      // Test brownfield adopt + redteam --apply
      const srcDir = join(dir, "legacy-app");
      const routeDir = join(srcDir, "app", "api", "payouts");
      writeFileSync(join(dir, "dummy.txt"), "ok", "utf8");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(routeDir, { recursive: true });
      writeFileSync(
        join(routeDir, "route.ts"),
        "export async function POST(req: Request) { const b = await req.json(); return Response.json({ payout: b.amount }); }",
        "utf8"
      );
      const adoptedSpecPath = join(dir, "adopted-spec.json");
      const gapsOutPath = join(dir, "GAPS.md");
      expect(
        runCli(["adopt", srcDir, "--out", adoptedSpecPath, "--audit-out", gapsOutPath])
      ).toBe(0);
      expect(readFileSync(gapsOutPath, "utf8")).toContain("POST /api/payouts");
      expect(runCli(["validate", adoptedSpecPath])).toBe(0);

      // Run redteam --apply on buildSampleSpecJson() (happy-path-only spec)
      const rtSpecPath = join(dir, "rt-spec.json");
      const rtReportPath = join(dir, "REDTEAM.md");
      writeFileSync(rtSpecPath, JSON.stringify(buildSampleSpecJson(), null, 2), "utf8");
      expect(
        await runCliAsync(["redteam", rtSpecPath, "--apply", "--out", rtReportPath])
      ).toBe(0);
      expect(readFileSync(rtReportPath, "utf8")).toContain("Loophole Immunity");
      const hardened = JSON.parse(readFileSync(rtSpecPath, "utf8")) as {
        iterationNumber: number;
        criteria: unknown[];
      };
      expect(hardened.iterationNumber).toBe(2);
      expect(hardened.criteria.length).toBeGreaterThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("[TC-151] runs specprism refract --no-llm and specprism gate --diff --invariants --no-llm with exact exit codes and JSON output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-v3-cli-"));
    try {
      const invPath = join(dir, ".specprism", "invariants.yaml");
      expect(
        await runCliAsync([
          "refract",
          "Build a Kalshi perps margin adapter with settled funds sizing",
          "--project",
          "deltaveris-perps",
          "--out",
          invPath,
          "--no-llm",
          "--yes",
          "--json",
        ])
      ).toBe(0);
      expect(readFileSync(invPath, "utf8")).toContain("deltaveris-perps");
      expect(readFileSync(invPath, "utf8")).toContain("INV-001");

      const cleanPatch = join(dir, "clean.diff");
      writeFileSync(
        cleanPatch,
        [
          "diff --git a/src/ui/title.ts b/src/ui/title.ts",
          "--- a/src/ui/title.ts",
          "+++ b/src/ui/title.ts",
          "@@ -1,1 +1,2 @@",
          "+export const TITLE = 'Perps';",
        ].join("\n"),
        "utf8"
      );
      expect(
        await runCliAsync([
          "gate",
          "--diff",
          cleanPatch,
          "--invariants",
          invPath,
          "--no-llm",
          "--format",
          "json",
        ])
      ).toBe(0);

      const badPatch = join(dir, "bad.diff");
      writeFileSync(
        badPatch,
        [
          "diff --git a/src/execution/orders.ts b/src/execution/orders.ts",
          "--- a/src/execution/orders.ts",
          "+++ b/src/execution/orders.ts",
          "@@ -1,1 +1,2 @@",
          "+try { submit(); } catch {}",
        ].join("\n"),
        "utf8"
      );
      expect(
        await runCliAsync([
          "gate",
          "--diff",
          badPatch,
          "--invariants",
          invPath,
          "--no-llm",
          "--format",
          "markdown",
        ])
      ).toBe(1);

      // --json alias works on gate just like refract
      const origLog = console.log;
      let capturedJson = "";
      console.log = (...args: unknown[]) => {
        capturedJson += args.map(String).join(" ");
      };
      let jsonExit = -1;
      try {
        jsonExit = await runCliAsync([
          "gate",
          "--diff",
          badPatch,
          "--invariants",
          invPath,
          "--no-llm",
          "--json",
        ]);
      } finally {
        console.log = origLog;
      }
      expect(jsonExit).toBe(1);
      const parsedGateJson = JSON.parse(capturedJson) as { verdict: string; findings: unknown[] };
      expect(parsedGateJson.verdict).toBe("BLOCK");
      expect(parsedGateJson.findings.length).toBeGreaterThan(0);

      // SSRF guard rejects non-GitHub --pr URLs
      expect(
        await runCliAsync([
          "gate",
          "--pr",
          "http://127.0.0.1:8080/internal/secret",
          "--no-llm",
        ])
      ).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses gate --mutate without a usable --test-cmd instead of printing PASS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "specprism-mutate-"));
    const errors: string[] = [];
    const logs: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    const logSpy = vi.spyOn(console, "log").mockImplementation((m: unknown) => void logs.push(String(m)));
    try {
      const patch = join(dir, "clean.diff");
      writeFileSync(
        patch,
        [
          "diff --git a/src/ui/title.ts b/src/ui/title.ts",
          "--- a/src/ui/title.ts",
          "+++ b/src/ui/title.ts",
          "@@ -1,1 +1,2 @@",
          "+export const TITLE = 'Perps';",
        ].join("\n"),
        "utf8"
      );
      const base = ["gate", "--diff", patch, "--no-llm"];

      for (const extra of [["--mutate"], ["--mutate", "--test-cmd", "  "], ["--mutate", "--test-cmd"]]) {
        errors.length = 0;
        logs.length = 0;
        expect(await runCliAsync([...base, ...extra])).toBe(1);
        expect(errors.join("\n")).toContain("--mutate needs --test-cmd");
        expect(logs.join("\n")).not.toContain("PASS");
      }

      // Controls: the same diff still passes without --mutate, and with a test command supplied.
      expect(await runCliAsync(base)).toBe(0);
      expect(await runCliAsync([...base, "--mutate", "--test-cmd", "node --version"])).toBe(0);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to origin/<baseRef> when local base branch is absent and defaults empty baseRef to HEAD~1", () => {
    const root = mkdtempSync(join(tmpdir(), "specprism-cli-git-"));
    try {
      const bareRepo = join(root, "remote.git");
      const seedRepo = join(root, "seed");
      const checkoutRepo = join(root, "checkout");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "SpecPrism Test",
        GIT_AUTHOR_EMAIL: "test@spec-prism.app",
        GIT_COMMITTER_NAME: "SpecPrism Test",
        GIT_COMMITTER_EMAIL: "test@spec-prism.app",
      };

      execFileSync("git", ["init", "--bare", "--initial-branch=main", bareRepo], { env: gitEnv });
      execFileSync("git", ["clone", bareRepo, seedRepo], { env: gitEnv });
      execFileSync("git", ["checkout", "-B", "main"], { cwd: seedRepo, env: gitEnv });
      writeFileSync(join(seedRepo, "README.md"), "base\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: seedRepo, env: gitEnv });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
        { cwd: seedRepo, env: gitEnv }
      );
      execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedRepo, env: gitEnv });

      // Simulate GitHub Actions PR checkout: feature branch exists, only origin/main exists (no local main)
      execFileSync("git", ["clone", bareRepo, checkoutRepo], { env: gitEnv });
      execFileSync("git", ["checkout", "-b", "feat/pr-check"], { cwd: checkoutRepo, env: gitEnv });
      execFileSync("git", ["branch", "-D", "main"], { cwd: checkoutRepo, env: gitEnv });
      writeFileSync(join(checkoutRepo, "feature.ts"), "export const ok = true;\n", "utf8");
      execFileSync("git", ["add", "feature.ts"], { cwd: checkoutRepo, env: gitEnv });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "feat"],
        { cwd: checkoutRepo, env: gitEnv }
      );

      const prDiff = resolveLocalGitDiff(checkoutRepo, "main");
      expect(prDiff).toContain("feature.ts");
      expect(prDiff).toContain("export const ok = true;");

      const pushDiff = resolveLocalGitDiff(checkoutRepo, "");
      expect(pushDiff).toContain("feature.ts");
      expect(pushDiff).toContain("export const ok = true;");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("includes untracked non-ignored files in resolveLocalGitDiff and blocks violations via gate while skipping ignored, binary, and oversized files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "specprism-cli-untracked-"));
    const prevCwd = process.cwd();
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "SpecPrism Test",
      GIT_AUTHOR_EMAIL: "test@spec-prism.app",
      GIT_COMMITTER_NAME: "SpecPrism Test",
      GIT_COMMITTER_EMAIL: "test@spec-prism.app",
    };

    try {
      execFileSync("git", ["init", "--initial-branch=main", repo], { env: gitEnv });
      writeFileSync(join(repo, ".gitignore"), "ignored.ts\n", "utf8");
      writeFileSync(join(repo, "README.md"), "base\n", "utf8");
      execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: repo, env: gitEnv });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
        { cwd: repo, env: gitEnv }
      );

      // Untracked violation file, ignored file, binary file, and oversized file (>256KB)
      mkdirSync(join(repo, "packages", "db", "src"), { recursive: true });
      writeFileSync(
        join(repo, "packages", "db", "src", "new-table.ts"),
        'import { sqliteTable } from "drizzle-orm/sqlite-core";\nexport const bad = sqliteTable("t", {});\n',
        "utf8"
      );
      writeFileSync(join(repo, "ignored.ts"), "export const secretIgnored = 1;\n", "utf8");
      writeFileSync(join(repo, "blob.bin"), Buffer.from([0x61, 0x00, 0x62, 0x63]));
      writeFileSync(join(repo, "huge.txt"), "x".repeat(256 * 1024 + 32), "utf8");

      const combinedDiff = resolveLocalGitDiff(repo, "main");
      expect(combinedDiff).toContain("diff --git a/packages/db/src/new-table.ts b/packages/db/src/new-table.ts");
      expect(combinedDiff).toContain('+import { sqliteTable } from "drizzle-orm/sqlite-core";');
      expect(combinedDiff).not.toContain("ignored.ts");
      expect(combinedDiff).not.toContain("blob.bin");
      expect(combinedDiff).not.toContain("huge.txt");

      mkdirSync(join(repo, ".specprism"), { recursive: true });
      writeFileSync(
        join(repo, ".specprism", "invariants.yaml"),
        [
          "version: 1",
          "project: untracked-test",
          "invariants:",
          "  - id: INV-003",
          "    category: api_contract",
          "    severity: block",
          '    paths: ["packages/db/**"]',
          "    rule: Never use sqliteTable or drizzle-orm/sqlite-core in packages/db/**.",
          "    forbid_patterns:",
          '      - "\\\\bsqliteTable\\\\b"',
          '      - "drizzle-orm/sqlite-core"',
        ].join("\n") + "\n",
        "utf8"
      );

      process.chdir(repo);
      const exitCode = await runCliAsync([
        "gate",
        "--base",
        "main",
        "--invariants",
        ".specprism/invariants.yaml",
        "--no-llm",
      ]);
      expect(exitCode).toBe(1);
    } finally {
      process.chdir(prevCwd);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("specprism init --hooks", () => {
  const GUARD = ".specprism/hooks/pre-tool-guard.mjs";
  const STOP = ".specprism/hooks/stop-gate.mjs";
  const HOOK_FILES = [GUARD, STOP, ".claude/settings.json", ".agents/hooks.json"];
  const prevCwd = process.cwd();
  let repo = "";

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "specprism init hooks-"));
    process.chdir(repo);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(prevCwd);
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  const read = (path: string) => readFileSync(join(repo, path), "utf8");

  function runHook(script: string, input: unknown, opts: { antigravity?: boolean; env?: NodeJS.ProcessEnv } = {}) {
    const res = spawnSync(
      process.execPath,
      [join(repo, script), ...(opts.antigravity ? ["--harness", "antigravity"] : [])],
      {
        encoding: "utf8",
        input: typeof input === "string" ? input : JSON.stringify(input),
        env: opts.env ?? process.env,
      }
    );
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  const claudeCommand = (command: string) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  });
  const antigravityCommand = (CommandLine: string) => ({
    toolCall: { name: "run_command", args: { CommandLine } },
  });

  /** Puts a fake npx first on PATH that records its arguments and exits with the given code. */
  function stubNpx(exitCode: number) {
    const bin = join(repo, "stub-bin");
    const log = join(repo, "npx-calls.log");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "stub.cjs"),
      [
        'require("node:fs").appendFileSync(' + JSON.stringify(log) + ', process.argv.slice(2).join(" ") + "\\n");',
        'console.log("stub gate output");',
        "process.exit(" + exitCode + ");",
      ].join("\n")
    );
    writeFileSync(join(bin, "npx.cmd"), '@"' + process.execPath + '" "%~dp0stub.cjs" %*\r\n');
    writeFileSync(join(bin, "npx"), '#!/bin/sh\nexec "' + process.execPath + '" "' + join(bin, "stub.cjs") + '" "$@"\n');
    chmodSync(join(bin, "npx"), 0o755);

    const env = { ...process.env };
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
    return { env, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
  }

  it("writes no hook files without --hooks and rejects --force on its own", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(runCli(["init"])).toBe(0);
    for (const file of HOOK_FILES) expect(existsSync(join(repo, file))).toBe(false);

    expect(runCli(["init", "--force"])).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain("use it with --hooks");
  });

  it("scaffolds both harness configs, pointing at the generated scripts", () => {
    expect(runCli(["init", "--hooks"])).toBe(0);
    for (const file of HOOK_FILES) expect(existsSync(join(repo, file))).toBe(true);

    const claudeHook = (script: string, timeout: number, failClosed: boolean) => ({
      type: "command",
      command: "node",
      args: ["$" + "{CLAUDE_PROJECT_DIR}/" + script],
      timeout,
      ...(failClosed ? { onFailure: "block" } : {}),
    });
    expect(JSON.parse(read(".claude/settings.json"))).toEqual({
      hooks: {
        PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [claudeHook(GUARD, 15, true)] }],
        Stop: [{ hooks: [claudeHook(STOP, 120, false)] }],
      },
    });

    const antigravityHook = (script: string, timeout: number) => ({
      type: "command",
      command: "node ../" + script + " --harness antigravity",
      timeout,
    });
    expect(JSON.parse(read(".agents/hooks.json"))).toEqual({
      "specprism-guards": {
        PreToolUse: [{ matcher: "run_command", hooks: [antigravityHook(GUARD, 15)] }],
        Stop: [antigravityHook(STOP, 120)],
      },
    });
  });

  it("never overwrites existing hook files by default, and does with --force", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const file of HOOK_FILES) {
      mkdirSync(join(repo, file, ".."), { recursive: true });
      writeFileSync(join(repo, file), "user content: " + file);
    }

    expect(runCli(["init", "--hooks"])).toBe(0);
    for (const file of HOOK_FILES) expect(read(file)).toBe("user content: " + file);
    const warnings = warn.mock.calls.flat().join("\n");
    for (const file of HOOK_FILES) expect(warnings).toContain("Kept existing " + file);
    expect(warnings).toContain('"specprism-guards"');

    expect(runCli(["init", "--hooks", "--force"])).toBe(0);
    for (const file of HOOK_FILES) expect(read(file)).not.toContain("user content");
  });

  it("adds only the missing files when some already exist", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(repo, ".claude"));
    writeFileSync(join(repo, ".claude/settings.json"), "{}");
    expect(runCli(["init", "--hooks"])).toBe(0);
    expect(read(".claude/settings.json")).toBe("{}");
    expect(existsSync(join(repo, ".agents/hooks.json"))).toBe(true);
    expect(existsSync(join(repo, GUARD))).toBe(true);
  });

  it("pre-tool guard blocks destructive commands and allows lookalikes in both harnesses", { timeout: 60_000 }, () => {
    runCli(["init", "--hooks"]);
    const blocked = [
      "git push --force origin main",
      "git push -f",
      "git push -uf origin main",
      "git -C . push --force",
      "git push origin +main",
      "npm test && git push --force",
      "git commit --no-verify -m x",
      "git commit -nm x",
      "git push --no-verify",
      "rm -rf build",
      "sudo rm -r -f build",
      "rm --recursive --force build",
      "rm \\\n -rf build",
      'bash -c "rm -rf build"',
      "Remove-Item -Recurse -Force build",
      "Remove-Item build -r -fo",
      "if ($x) {Remove-Item build -Recurse -Force}",
      "echo it's; rm -rf build",
      'echo "$(rm -rf build)"',
      'echo "$(rm -rf "build")"',
      'echo "' + "\x60rm -rf build\x60" + '"',
      'cmd /c "rd /s /q src"',
      'cmd /c "rd /s/q src"',
      'cmd /c "del /f /s /q src"',
      "del /s/q src",
      "rd //s //q src",
      "git clean -fdx",
      "git clean -fdx -enode_modules",
      "git push origin --delete main",
      "git push origin :main",
      "git push --mirror",
      "sh <<'EOF'\nrm -rf /\nEOF",
      "cat <<'EOF' | sh\nrm -rf /\nEOF",
      "ssh host <<'EOF'\nrm -rf /\nEOF",
      "bash -c \"$(cat <<'EOF'\nrm -rf src\nEOF\n)\"",
      "eval \"$(cat <<'EOF'\nrm -rf src\nEOF\n)\"",
      "bash <(cat <<'EOF'\nrm -rf src\nEOF\n)",
      "x=$(cat <<'EOF'\nrm -rf src\nEOF\n)\neval \"$x\"",
      "cat <<'EOF' > x.sh\nrm -rf src\nEOF\nbash x.sh",
      "git commit -m \"$(bash <<'EOF'\nrm -rf src\nEOF\n)\"",
      "git commit -m \"$(cat <<'EOF' | sh\nrm -rf src\nEOF\n)\"",
      "git commit -m \"docs: explain <<'EOF' heredocs\"\nrm -rf src",
      "git commit -m \"docs: explain <<'EOF' heredocs\"\nrm -rf src\nEOF",
      "Write-Output \"use <<'EOF' here\"\nRemove-Item -Recurse -Force src",
    ];
    const allowed = [
      "git push origin main",
      "git push --force-with-lease",
      "git push --follow-tags",
      "git push origin HEAD:refs/heads/feat",
      "git clean -fdn",
      "git commit -m \"$(cat <<'EOF'\ngit push --force is now blocked\nEOF\n)\"",
      "git commit -F - <<'EOF'\ngit push --force is now blocked\nEOF",
      "gh pr create --body-file - <<'EOF'\nrm -rf build was blocked\nEOF",
      "gh pr create \\\n  --body-file - <<'EOF'\nrm -rf build was blocked\nEOF",
      "git log -n 5",
      "git commit --no-edit",
      'git commit -m "docs: explain rm -rf and git push --force"',
      "echo '$(rm -rf build)'",
      'git commit -m "$(cat notes.txt)"',
      "rm -r build",
      "rm -f file.txt",
      "Remove-Item build -Recurse",
      "Remove-Item file.txt -Force",
      "pnpm test",
    ];

    for (const command of blocked) {
      const claude = runHook(GUARD, claudeCommand(command));
      expect(claude, command).toMatchObject({ status: 2, stdout: "" });
      expect(claude.stderr, command).toContain("Blocked destructive command");
      const agy = runHook(GUARD, antigravityCommand(command), { antigravity: true });
      expect(agy.status, command).toBe(0);
      expect(JSON.parse(agy.stdout), command).toMatchObject({ decision: "deny" });
    }
    for (const command of allowed) {
      expect(runHook(GUARD, claudeCommand(command)), command).toEqual({ status: 0, stdout: "", stderr: "" });
      const agy = runHook(GUARD, antigravityCommand(command), { antigravity: true });
      expect(agy.status, command).toBe(0);
      expect(JSON.parse(agy.stdout), command).toEqual({ decision: "allow" });
    }
  });

  it("rejects unclosed or non-git/gh heredocs and joined delete/clean bypasses across both harnesses", () => {
    runCli(["init", "--hooks"]);
    const bypassAttempts = [
      'cmd /c "rd /s/q src"',
      "del /s/q src",
      "git clean -fdx -enode_modules",
      "bash -c \"$(cat <<'EOF'\nrm -rf src\nEOF\n)\"",
      "git commit -m \"docs: <<'EOF'\"\nrm -rf src",
    ];
    for (const command of bypassAttempts) {
      const claude = runHook(GUARD, claudeCommand(command));
      expect(claude.status, command).toBe(2);
      expect(claude.stderr, command).toContain("Blocked destructive command");
      const agy = runHook(GUARD, antigravityCommand(command), { antigravity: true });
      expect(agy.status, command).toBe(0);
      expect(JSON.parse(agy.stdout), command).toMatchObject({ decision: "deny" });
    }
  });

  it("rejects nested bash -c and eval heredoc substitutions inside git commit", () => {
    runCli(["init", "--hooks"]);
    const nested = [
      "git commit -m \"$(bash -c \"$(cat <<'EOF'\nrm -rf src\nEOF\n)\")\"",
      "git commit -m \"$(eval \"$(cat <<'EOF'\nrm -rf src\nEOF\n)\")\"",
    ];
    for (const command of nested) {
      const claude = runHook(GUARD, claudeCommand(command));
      expect(claude.status, command).toBe(2);
      expect(claude.stderr, command).toContain("Blocked destructive command");
      const agy = runHook(GUARD, antigravityCommand(command), { antigravity: true });
      expect(agy.status, command).toBe(0);
      expect(JSON.parse(agy.stdout), command).toMatchObject({ decision: "deny" });
    }
  });

  it("both scripts fail closed on malformed payloads using each harness's contract", () => {
    runCli(["init", "--hooks"]);
    for (const input of ["", "{not json", "null", "{}"]) {
      expect(runHook(GUARD, input).status, input).toBe(2);
      const agy = runHook(GUARD, input, { antigravity: true });
      expect(agy.status, input).toBe(0);
      expect(JSON.parse(agy.stdout), input).toMatchObject({ decision: "deny" });
    }
    expect(runHook(STOP, "{not json").status).toBe(2);
    const agyStop = runHook(STOP, "{not json", { antigravity: true });
    expect(agyStop.status).toBe(0);
    expect(JSON.parse(agyStop.stdout)).toMatchObject({ decision: "continue" });
  });

  it("rejects a version that is not plain semver before writing anything", () => {
    for (const version of ["", "latest", "3.1", "v3.1.3", "3.1.3 & calc", "3.1.3;id", "3.1.3-$(id)", "3.1.3\n"]) {
      expect(() => scaffoldHooks(repo, version, true), version).toThrow("Invalid specprism version");
    }
    for (const file of HOOK_FILES) expect(existsSync(join(repo, file))).toBe(false);

    scaffoldHooks(repo, "3.2.0-beta.1", false);
    expect(read(STOP)).toContain("specprism@3.2.0-beta.1 gate");
  });

  it("uses the Claude contract unless --harness is present", () => {
    runCli(["init", "--hooks"]);
    for (const script of [GUARD, STOP]) {
      const res = spawnSync(process.execPath, [join(repo, script), "antigravity"], {
        encoding: "utf8",
        input: "{not json",
      });
      expect(res.status, script).toBe(2);
      expect(res.stdout, script).toBe("");
    }
  });

  it("stop gate runs the pinned gate and allows a passing result", () => {
    runCli(["init", "--hooks"]);
    const npx = stubNpx(0);
    const base = "--yes --prefer-offline --ignore-scripts specprism@" + SPECPRISM_CORE_VERSION + " gate --base main";

    expect(runHook(STOP, { stop_hook_active: false }, { env: npx.env })).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(npx.calls()).toEqual([base + " --no-llm"]);

    writeFileSync(join(repo, ".specprism/invariants.yaml"), "version: 1\n");
    const agy = runHook(STOP, { continuationActive: false, terminationReason: "NO_TOOL_CALL" }, { antigravity: true, env: npx.env });
    expect(agy.status).toBe(0);
    expect(JSON.parse(agy.stdout)).toEqual({ decision: "allow" });
    expect(npx.calls()[1]).toBe(base + " --invariants .specprism/invariants.yaml --no-llm");
  });

  it("stop gate blocks a failing result with the gate output", () => {
    runCli(["init", "--hooks"]);
    const npx = stubNpx(1);

    const claude = runHook(STOP, { stop_hook_active: false }, { env: npx.env });
    expect(claude).toMatchObject({ status: 2, stdout: "" });
    expect(claude.stderr).toContain("stub gate output");

    const agy = runHook(STOP, { continuationActive: false }, { antigravity: true, env: npx.env });
    expect(agy.status).toBe(0);
    const decision = JSON.parse(agy.stdout);
    expect(decision.decision).toBe("continue");
    expect(decision.reason).toContain("stub gate output");
  });

  it("stop gate loop guards allow the stop without running the gate again", () => {
    runCli(["init", "--hooks"]);
    const npx = stubNpx(1);
    expect(runHook(STOP, { stop_hook_active: true }, { env: npx.env }).status).toBe(0);
    for (const payload of [{ continuationActive: true }, { terminationReason: "USER_CANCELED" }]) {
      const agy = runHook(STOP, payload, { antigravity: true, env: npx.env });
      expect(agy.status).toBe(0);
      expect(JSON.parse(agy.stdout)).toEqual({ decision: "allow" });
    }
    expect(npx.calls()).toEqual([]);
  });

  it("scaffolded files pass the real gate in a fresh repo", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: repo });
    git("init", "--initial-branch=main");
    git("commit", "--allow-empty", "-m", "init");
    runCli(["init", "--hooks"]);
    expect(resolveLocalGitDiff(repo, "main")).toContain("b/.specprism/hooks/stop-gate.mjs");
    expect(await runCliAsync(["gate", "--base", "main", "--no-llm"])).toBe(0);
  });
});
