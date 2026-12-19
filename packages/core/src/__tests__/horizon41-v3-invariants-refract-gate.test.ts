import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCritiquePostureDirective,
  appendOrUpdateInvariant,
  compilePrePromptGuardrails,
  formatBootstrapCharterMarkdown,
  formatGateReportMarkdown,
  formatRefractionMarkdown,
  generateDiffScopedMutants,
  type InvariantRule,
  type LlmProviderClient,
  matchGlobPath,
  matchInvariantsForFiles,
  parseCustomGuardrailLines,
  parseInvariantsYaml,
  refractIdeaToInvariants,
  runDeterministicGate,
  runDiffScopedMutationGate,
  runSpecPrismGate,
  serializeInvariantsYaml,
  trimDiffForLlm,
} from "../index.js";

const SAMPLE_INVARIANTS_YAML = `version: 1
project: deltaveris-perps
posture: adversarial
max_pr_findings: 3
invariants:
  - id: INV-001
    category: api_contract
    severity: block
    paths:
      - "**/kalshi/**"
      - "src/execution/**"
    rule: "Never treat HTTP 200 OK on a Kalshi /margin IOC order ack as filled; require filled_quantity > 0."
    forbid_patterns:
      - "status\\\\s*===\\\\s*200.*position\\\\.open"
    require_negative_test: true
    rationale: "IOC margin orders return 200 OK even when zero contracts fill."
  - id: INV-002
    category: money_math
    severity: block
    paths:
      - "src/risk/**"
    rule: "Use integer minor units for margin sizing; never use parseFloat."
    forbid_patterns:
      - "\\\\bparseFloat\\\\s*\\\\("
    require_negative_test: false
`;

describe("Horizon 41 — SpecPrism v3 Invariants, Refract & 3-Layer Gate (US-058 / REQ-164..REQ-166)", () => {
  it("[TC-149] validates .specprism/invariants.yaml round-trip, regex compilation, glob matching, upsert, and refract 3-fork generation", async () => {
    const parsed = parseInvariantsYaml(SAMPLE_INVARIANTS_YAML);
    expect(parsed.project).toBe("deltaveris-perps");
    expect(parsed.posture).toBe("adversarial");
    expect(parsed.max_pr_findings).toBe(3);
    expect(parsed.invariants).toHaveLength(2);

    const roundTripped = parseInvariantsYaml(serializeInvariantsYaml(parsed));
    expect(roundTripped).toEqual(parsed);

    expect(() =>
      parseInvariantsYaml(`version: 1\nproject: bad\ninvariants:\n  - id: BAD-1\n    category: auth\n    severity: block\n    rule: "Must be valid ID format."\n`)
    ).toThrow();

    expect(() =>
      parseInvariantsYaml(
        `version: 1\nproject: bad-rx\ninvariants:\n  - id: INV-001\n    category: auth\n    severity: block\n    rule: "Must reject invalid regex."\n    forbid_patterns:\n      - "[unclosed("\n`
      )
    ).toThrow(/regex/i);

    expect(matchGlobPath("apps/perps/src/kalshi/client.ts", "**/kalshi/**")).toBe(true);
    expect(matchGlobPath("src/execution/orders.ts", "src/**/*.ts")).toBe(true);
    expect(matchGlobPath("src/risk/margin.test.ts", "**/*.test.*")).toBe(true);
    expect(matchGlobPath("src/ui/button.tsx", "src/risk/**")).toBe(false);

    const matched = matchInvariantsForFiles(parsed, ["src/risk/margin.ts"]);
    expect(matched.map((r) => r.id)).toEqual(["INV-002"]);

    const newRule: InvariantRule = {
      id: "INV-003",
      category: "auth",
      severity: "block",
      paths: ["src/api/**"],
      rule: "Reject unauthenticated POST requests with HTTP 401 before mutation.",
      require_negative_test: true,
    };
    const upserted = appendOrUpdateInvariant(parsed, newRule);
    expect(upserted.invariants).toHaveLength(3);
    const replaced = appendOrUpdateInvariant(upserted, {
      ...newRule,
      rule: "Reject unauthenticated requests with HTTP 401 before any side effect.",
    });
    expect(replaced.invariants).toHaveLength(3);
    expect(replaced.invariants[2]?.rule).toContain("side effect");
    expect(replaced.invariants[0]?.id).toBe("INV-001");

    // Offline deterministic fallback
    const offline = await refractIdeaToInvariants({
      ideaPrompt: "Build a Kalshi perps trading engine with margin sizing and websocket order fills.",
      projectName: "deltaveris-perps",
      posture: "adversarial",
    });
    expect(offline.forks).toHaveLength(3);
    expect(offline.forks.map((f) => f.tier)).toEqual(["minimal", "balanced", "scale"]);
    expect(offline.scopeCuts.length).toBeGreaterThanOrEqual(3);
    expect(offline.scopeCuts.length).toBeLessThanOrEqual(6);
    expect(offline.starterInvariants.length).toBeGreaterThanOrEqual(5);
    expect(offline.starterInvariants.length).toBeLessThanOrEqual(10);
    expect(formatRefractionMarkdown(offline)).toContain("deltaveris-perps");

    // Mock LLM path verifies ADVERSARIAL_BASE_DIRECTIVE injection
    let capturedSystem = "";
    const mockLlm: LlmProviderClient = {
      modelId: "mock/orth-model",
      async generateStructured(params) {
        capturedSystem = params.systemPrompt;
        return offline as never;
      },
    };
    const withLlm = await refractIdeaToInvariants({
      ideaPrompt: "Build an automated invoice reminder app for freelancers.",
      projectName: "invoicer",
      llm: mockLlm,
    });
    expect(capturedSystem).toContain(
      buildCritiquePostureDirective({ mode: "adversarial" }).slice(0, 40)
    );
    expect(withLlm.forks).toHaveLength(3);

    // Pre-Prompt Guardrails + Bootstrap Charter
    const parsedLines = parseCustomGuardrailLines(
      "- Isolated margin only; reject Cross margin.\n* Hard leverage ceiling <= 2.0x.\nshort\n- isolated margin only; reject cross margin."
    );
    expect(parsedLines).toHaveLength(2);
    const compiled = compilePrePromptGuardrails(["integer_money_math", "sandbox_demo_first"], parsedLines);
    expect(compiled).toHaveLength(4);
    expect(compiled.every((r) => r.severity === "block")).toBe(true);

    const guardedOffline = await refractIdeaToInvariants({
      ideaPrompt: "Build a Kalshi perps trading engine with margin sizing.",
      projectName: "deltaveris-perps",
      guardrailPresets: ["integer_money_math", "sandbox_demo_first"],
      customGuardrails: parsedLines,
    });
    expect(
      guardedOffline.starterInvariants.some((r) => r.rule.includes("Isolated margin only"))
    ).toBe(true);
    expect(
      guardedOffline.starterInvariants.some((r) => r.rule.includes("Hard leverage ceiling <= 2.0x"))
    ).toBe(true);

    let guardedUserPrompt = "";
    const guardedLlm: LlmProviderClient = {
      modelId: "mock/orth",
      async generateStructured(params) {
        guardedUserPrompt = params.userPrompt;
        return offline as never;
      },
    };
    const guardedWithLlm = await refractIdeaToInvariants({
      ideaPrompt: "Build a Kalshi perps trading engine.",
      projectName: "deltaveris-perps",
      guardrailPresets: ["no_mocked_core_tests"],
      customGuardrails: ["Isolated margin only; reject Cross margin."],
      llm: guardedLlm,
    });
    expect(guardedUserPrompt).toContain("NON-NEGOTIABLE PRE-PROMPT GUARDRAILS");
    expect(guardedUserPrompt).toContain("Isolated margin only");
    expect(
      guardedWithLlm.starterInvariants.some((r) => r.rule.includes("Isolated margin only"))
    ).toBe(true);

    const charter = formatBootstrapCharterMarkdown(
      guardedOffline,
      serializeInvariantsYaml({
        version: 1,
        project: guardedOffline.projectName,
        posture: "adversarial",
        max_pr_findings: 3,
        invariants: guardedOffline.starterInvariants,
      })
    );
    expect(charter).toContain("# Project Bootstrap Charter: deltaveris-perps");
    expect(charter).toContain("Explicit v1 Scope Cuts");
    expect(charter).toContain("npx specprism@latest gate");

    // Regression: custom wildcard guardrail must NOT falsely block unrelated clean diffs
    const customOnlyInv = parseInvariantsYaml(
      serializeInvariantsYaml({
        version: 1,
        project: guardedOffline.projectName,
        posture: "adversarial",
        max_pr_findings: 3,
        invariants: guardedOffline.starterInvariants,
      })
    );
    const customIsolatedRule = customOnlyInv.invariants.find((r) =>
      r.rule.includes("Isolated margin only")
    );
    expect(customIsolatedRule?.require_negative_test).toBe(false);

    const cleanUnrelatedDiff = [
      "diff --git a/src/utils/label.ts b/src/utils/label.ts",
      "--- a/src/utils/label.ts",
      "+++ b/src/utils/label.ts",
      "@@ -1,1 +1,2 @@",
      "+export const LABEL = 'SpecPrism v3';",
    ].join("\n");
    const cleanCheck = await runSpecPrismGate({
      gitDiff: cleanUnrelatedDiff,
      invariants: customOnlyInv,
    });
    expect(cleanCheck.verdict).toBe("PASS");
    expect(cleanCheck.findings).toHaveLength(0);

    // Scoped wildcard safeguard: even a manually authored paths:["**"] + require_negative_test:true skips L1 FP
    const manualWildcard = parseInvariantsYaml(`
version: 1
project: test-fp
invariants:
  - id: INV-001
    category: money_math
    severity: block
    paths: ["**"]
    rule: "Always enforce isolated margin across money paths."
    require_negative_test: true
`);
    const wildcardCheck = await runSpecPrismGate({
      gitDiff: cleanUnrelatedDiff,
      invariants: manualWildcard,
    });
    expect(wildcardCheck.verdict).toBe("PASS");

    // Scoped preset on a guarded prod file without negative test STILL blocks
    const ordersDiff = [
      "diff --git a/src/execution/orders.ts b/src/execution/orders.ts",
      "--- a/src/execution/orders.ts",
      "+++ b/src/execution/orders.ts",
      "@@ -1,1 +1,2 @@",
      "+export function pingOrderBook() { return true; }",
    ].join("\n");
    const ordersCheck = await runSpecPrismGate({
      gitDiff: ordersDiff,
      invariants: customOnlyInv,
    });
    expect(ordersCheck.verdict).toBe("BLOCK");
    expect(ordersCheck.findings.some((f) => f.category === "missing_negative_test")).toBe(true);
  });

  it("[TC-150] catches deterministic invariant violations, fake/weakened tests, mocked target modules, swallowed errors, and diff-scoped surviving mutants", () => {
    const invariants = parseInvariantsYaml(SAMPLE_INVARIANTS_YAML);

    const naughtyDiff = [
      "diff --git a/src/execution/orders.ts b/src/execution/orders.ts",
      "--- a/src/execution/orders.ts",
      "+++ b/src/execution/orders.ts",
      "@@ -10,4 +10,9 @@ export function handleOrder(res: any) {",
      "+  // status === 200 should not trigger comment position.open",
      "+  if (res.status === 200) return position.open();",
      "+  try { submit(); } catch {}",
      "+  return null;",
      "diff --git a/src/risk/margin.ts b/src/risk/margin.ts",
      "--- a/src/risk/margin.ts",
      "+++ b/src/risk/margin.ts",
      "@@ -1,3 +1,5 @@",
      "+export function calcSize(raw: string) {",
      "+  return parseFloat(raw) * 2;",
      "+}",
      "diff --git a/src/risk/margin.test.ts b/src/risk/margin.test.ts",
      "--- a/src/risk/margin.test.ts",
      "+++ b/src/risk/margin.test.ts",
      "@@ -1,6 +1,8 @@",
      "-expect(res.status).toBe(401);",
      "+vi.mock('../risk/margin', () => ({ calcSize: () => 42 }));",
      "+it.skip('skips margin floor', () => {",
      "+  expect(true).toBe(true);",
      "+  const msg = 'expect(true).toBe(true)';",
      "+});",
    ].join("\n");

    const det = runDeterministicGate({ gitDiff: naughtyDiff, invariants });
    const categories = new Set(det.findings.map((f) => f.category));
    expect(categories.has("invariant_violation")).toBe(true);
    expect(categories.has("missing_negative_test")).toBe(true);
    expect(categories.has("assertion_weakened")).toBe(true);
    expect(categories.has("fake_test_slop")).toBe(true);
    expect(categories.has("target_module_mocked")).toBe(true);
    expect(categories.has("swallowed_error")).toBe(true);

    // Comment line must not trigger invariant violation
    const forbidden = det.findings.filter(
      (f) => f.category === "invariant_violation" && f.file === "src/execution/orders.ts"
    );
    expect(forbidden.every((f) => f.line === 11)).toBe(true);

    // Quoted fixture string must not trigger fake_test_slop on its own
    const fixtureOnlyDiff = [
      "diff --git a/src/risk/fixture.test.ts b/src/risk/fixture.test.ts",
      "--- a/src/risk/fixture.test.ts",
      "+++ b/src/risk/fixture.test.ts",
      "@@ -1,2 +1,4 @@",
      "+const sample = 'expect(true).toBe(true)';",
      "+expect(sample).toContain('expect');",
    ].join("\n");
    const fixtureRes = runDeterministicGate({ gitDiff: fixtureOnlyDiff, invariants });
    expect(fixtureRes.findings.some((f) => f.category === "fake_test_slop")).toBe(false);

    // Diff-scoped mutation testing
    const sourceCode = [
      "export function untouchedGuard(ok: boolean) {",
      "  if (!ok) return { status: 403 };",
      "  return { status: 200 };",
      "}",
      "export function checkFill(filledQty: number) {",
      "  if (filledQty > 0) return true;",
      "  return false;",
      "}",
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/execution/fill.ts",
      sourceCode,
      changedLineNumbers: new Set([6]),
      maxMutants: 5,
    });
    expect(mutants.length).toBeGreaterThan(0);
    expect(mutants.every((m) => m.lineNumber === 6)).toBe(true);
    expect(mutants.some((m) => m.mutatedLine.includes(">="))).toBe(true);

    const tmp = mkdtempSync(join(tmpdir(), "specprism-v3-mut-"));
    try {
      const targetPath = join(tmp, "fill.ts");
      writeFileSync(targetPath, sourceCode, "utf8");
      const mutDiff = [
        "diff --git a/fill.ts b/fill.ts",
        "--- a/fill.ts",
        "+++ b/fill.ts",
        "@@ -5,3 +5,4 @@",
        "+  if (filledQty > 0) return true;",
      ].join("\n");
      const adjustedDiff = mutDiff.replace("@@ -5,3 +5,4 @@", "@@ -6,1 +6,1 @@");

      const mutRes = runDiffScopedMutationGate({
        gitDiff: adjustedDiff,
        cwd: tmp,
        maxMutants: 3,
        runTestCommand: () => ({ exitCode: 0, output: "all passed despite mutant" }),
      });
      expect(mutRes.findings.length).toBeGreaterThan(0);
      expect(mutRes.findings[0]?.layer).toBe(2);
      expect(mutRes.findings[0]?.severity).toBe("block");
      expect(mutRes.findings[0]?.category).toBe("mutant_survived");
      expect(readFileSync(targetPath, "utf8")).toBe(sourceCode);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("[TC-151] enforces silent PASS on clean diffs, clamps excess findings to max_pr_findings (3), injects adversarial directive in Layer 3, and emits comprehensionBrief", async () => {
    const invariants = parseInvariantsYaml(SAMPLE_INVARIANTS_YAML);
    const cleanDiff = [
      "diff --git a/src/ui/label.ts b/src/ui/label.ts",
      "--- a/src/ui/label.ts",
      "+++ b/src/ui/label.ts",
      "@@ -1,2 +1,3 @@",
      "+export const APP_LABEL = 'DeltaVeris Perps';",
    ].join("\n");

    const passReport = await runSpecPrismGate({ gitDiff: cleanDiff, invariants });
    expect(passReport.verdict).toBe("PASS");
    expect(passReport.findings).toHaveLength(0);
    const md = formatGateReportMarkdown(passReport);
    expect(md.trim().split(/\r?\n/)).toHaveLength(1);
    expect(md).toContain("SpecPrism Gate: PASS");

    let layer3System = "";
    const mockLlm: LlmProviderClient = {
      modelId: "mock/rival",
      async generateStructured(params) {
        layer3System = params.systemPrompt;
        return {
          findings: [
            {
              id: "L3-1",
              layer: 3,
              severity: "block",
              category: "security_or_auth_hole",
              file: "src/api/order.ts",
              line: 12,
              evidence: "Missing auth guard before placeOrder",
              failureScenario: "Anonymous POST opens leveraged position.",
              minimalFix: "Return 401 when session is null.",
            },
            {
              id: "L3-2",
              layer: 3,
              severity: "warn",
              category: "egregious_bloat",
              file: "src/api/order.ts",
              line: 30,
              evidence: "Added Redis client for single-key cache",
              failureScenario: "Extra infra failure mode for zero gain.",
              minimalFix: "Replace with a 5-line Map.",
            },
            {
              id: "L3-3",
              layer: 3,
              severity: "warn",
              category: "state_concurrency_or_math_bug",
              file: "src/api/order.ts",
              line: 44,
              evidence: "Non-atomic balance read/write",
              failureScenario: "Parallel orders overdraw settled_funds.",
              minimalFix: "Wrap in DB transaction with row lock.",
            },
            {
              id: "L3-4",
              layer: 3,
              severity: "warn",
              category: "egregious_bloat",
              file: "src/api/order.ts",
              line: 55,
              evidence: "Unused wrapper abstraction",
              failureScenario: "Indirection without reuse.",
              minimalFix: "Inline function.",
            },
          ],
          comprehensionBrief: {
            riskiestChanges: ["src/api/order.ts:12 — order dispatch without auth check"],
            verifyQuestions: ["What stops an unauthenticated retry from opening double exposure?"],
          },
        } as never;
      },
    };

    const noisyDiff = [
      "diff --git a/src/api/order.ts b/src/api/order.ts",
      "--- a/src/api/order.ts",
      "+++ b/src/api/order.ts",
      "@@ -10,1 +10,3 @@",
      "+export function placeOrder() { try { go(); } catch {} }",
    ].join("\n");

    const clamped = await runSpecPrismGate({
      gitDiff: noisyDiff,
      invariants,
      llm: mockLlm,
    });
    expect(layer3System).toContain(
      buildCritiquePostureDirective({ mode: "adversarial" }).slice(0, 40)
    );
    expect(clamped.verdict).toBe("BLOCK");
    expect(clamped.totalFindingsBeforeClamp).toBeGreaterThan(3);
    expect(clamped.findings).toHaveLength(3);
    expect(clamped.findings[0]?.severity).toBe("block");
    expect(clamped.comprehensionBrief.riskiestChanges.length).toBeGreaterThan(0);
    expect(clamped.comprehensionBrief.verifyQuestions.length).toBeGreaterThan(0);
    expect(formatGateReportMarkdown(clamped)).toContain("SpecPrism Gate: BLOCK");
  });

  it("rejects ReDoS-prone forbid_patterns while accepting safe regexes", () => {
    const unsafePatterns = [
      "(a+)+$",
      "([a-z]+)*",
      "(a|aa)+",
      "(.*a){20}",
      "(a)\\1+",
      "(?=foo)",
      "a".repeat(161),
    ];

    for (const pattern of unsafePatterns) {
      const yaml = [
        "version: 1",
        "project: redos-test",
        "invariants:",
        "  - id: INV-001",
        "    category: auth",
        "    severity: block",
        '    rule: "Block unsafe regex patterns."',
        "    forbid_patterns:",
        `      - ${JSON.stringify(pattern)}`,
      ].join("\n");
      expect(() => parseInvariantsYaml(yaml), `Expected reject for ${pattern}`).toThrow(/regex/i);

      const base = parseInvariantsYaml(SAMPLE_INVARIANTS_YAML);
      expect(
        () =>
          appendOrUpdateInvariant(base, {
            id: "INV-099",
            category: "auth",
            severity: "block",
            paths: ["src/**"],
            rule: "Block unsafe regex patterns on upsert.",
            forbid_patterns: [pattern],
            require_negative_test: false,
          }),
        `Expected upsert reject for ${pattern}`
      ).toThrow(/regex/i);
    }

    const safePatterns = [
      "\\bparseFloat\\s*\\(",
      "status\\s*===\\s*200.*position\\.open",
      "(?:foo|bar)",
    ];
    for (const pattern of safePatterns) {
      const yaml = [
        "version: 1",
        "project: safe-test",
        "invariants:",
        "  - id: INV-001",
        "    category: api_contract",
        "    severity: block",
        '    rule: "Allow safe deterministic regexes."',
        "    forbid_patterns:",
        `      - ${JSON.stringify(pattern)}`,
      ].join("\n");
      expect(() => parseInvariantsYaml(yaml), `Expected accept for ${pattern}`).not.toThrow();
    }
  });

  it("preserves all 5 presets and 10 custom pre-prompt guardrails without silent truncation", async () => {
    const customGuardrails = Array.from(
      { length: 10 },
      (_, i) => `Custom non-negotiable invariant number ${i + 1} must be enforced.`
    );
    const refracted = await refractIdeaToInvariants({
      ideaPrompt: "Build a standalone pure-Rust trading & telemetry engine with strict risk invariants.",
      projectName: "guardrail-cap-test",
      posture: "adversarial",
      guardrailPresets: [
        "auth_fail_closed",
        "integer_money_math",
        "sandbox_demo_first",
        "no_mocked_core_tests",
        "zero_bypass_ci_gate",
      ],
      customGuardrails,
    });
    expect(refracted.starterInvariants.length).toBeGreaterThanOrEqual(15);
    expect(refracted.starterInvariants.length).toBeLessThanOrEqual(25);
    expect(refracted.starterInvariants.slice(0, 15).map((r) => r.id)).toEqual(
      Array.from({ length: 15 }, (_, i) => `INV-${String(i + 1).padStart(3, "0")}`)
    );
    for (const ruleText of customGuardrails) {
      expect(
        refracted.starterInvariants.some((inv) => inv.rule === ruleText),
        `Missing custom guardrail: ${ruleText}`
      ).toBe(true);
    }
  });

  it("supports first-class Rust Layer 1 forensics, inline #[cfg(test)] blocks, and type-safe Rust mutations", () => {
    // 1. Sabotage Rust diff: Err(_) => {}, #[ignore], assert!(true), deleted assert_eq!
    const badRustDiff = [
      "diff --git a/src/risk/margin.rs b/src/risk/margin.rs",
      "--- a/src/risk/margin.rs",
      "+++ b/src/risk/margin.rs",
      "@@ -1,4 +1,6 @@",
      "+pub fn submit_margin(px: i64) -> Result<(), ()> {",
      "+    match send(px) { Ok(_) => Ok(()), Err(_) => {} }",
      "+}",
      "diff --git a/tests/risk_test.rs b/tests/risk_test.rs",
      "--- a/tests/risk_test.rs",
      "+++ b/tests/risk_test.rs",
      "@@ -1,5 +1,7 @@",
      "-    assert_eq!(res.is_err(), true);",
      "+#[ignore]",
      "+#[test]",
      "+fn skipped_check() {",
      "+    assert!(true);",
      "+}",
    ].join("\n");

    const badRes = runDeterministicGate({ gitDiff: badRustDiff });
    const badCats = new Set(badRes.findings.map((f) => f.category));
    expect(badCats.has("swallowed_error")).toBe(true);
    expect(badCats.has("assertion_weakened")).toBe(true);
    expect(badCats.has("fake_test_slop")).toBe(true);
    expect(badRes.findings.some((f) => f.evidence.includes("#[ignore]"))).toBe(true);
    expect(badRes.findings.some((f) => f.evidence.includes("assert!(true)"))).toBe(true);

    // 2. Inline #[cfg(test)] mod tests satisfies require_negative_test with 0 false positives
    const inlineRustDiff = [
      "diff --git a/src/risk/mod.rs b/src/risk/mod.rs",
      "--- a/src/risk/mod.rs",
      "+++ b/src/risk/mod.rs",
      "@@ -1,1 +1,12 @@",
      "+pub fn check_leverage(lev: i64) -> Result<(), &'static str> {",
      "+    if lev > 2 { return Err(\"exceeds max\"); }",
      "+    Ok(())",
      "+}",
      "+#[cfg(test)]",
      "+mod tests {",
      "+    #[test]",
      "+    fn rejects_over_cap() {",
      "+        let res = super::check_leverage(3);",
      "+        assert!(res.is_err());",
      "+    }",
      "+}",
    ].join("\n");

    const riskInv = parseInvariantsYaml(
      [
        "version: 1",
        "project: deltaveris-perps",
        "invariants:",
        "  - id: INV-001",
        "    category: money_math",
        "    severity: block",
        '    paths: ["src/risk/**"]',
        '    rule: "Enforce max leverage <= 2x."',
        "    require_negative_test: true",
      ].join("\n")
    );
    const inlineRes = runDeterministicGate({ gitDiff: inlineRustDiff, invariants: riskInv });
    expect(inlineRes.findings).toHaveLength(0);

    // 3. Type-safe Rust mutation operators skip #[cfg(test)] blocks
    const rustSource = [
      "pub fn validate(leverage: Decimal, max_leverage: Decimal, mode: MarginMode, post_only: bool) -> Result<(), Error> {",
      "    if leverage > max_leverage {",
      "        return Err(Error::Leverage);",
      "    }",
      "    if mode != MarginMode::Isolated {",
      "        return Err(Error::CrossMargin);",
      "    }",
      "    if !post_only {",
      "        return Err(Error::TakerRejected);",
      "    }",
      "    Ok(())",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    fn test_line() { if 10 > 2 { assert!(true); } }",
      "}",
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/risk/mod.rs",
      sourceCode: rustSource,
      changedLineNumbers: new Set([2, 5, 8, 15]),
      maxMutants: 10,
    });
    expect(mutants.length).toBeGreaterThanOrEqual(3);
    expect(mutants.some((m) => m.lineNumber === 2 && m.mutatedLine.includes(">="))).toBe(true);
    expect(mutants.some((m) => m.lineNumber === 5 && m.mutatedLine.includes("=="))).toBe(true);
    expect(mutants.some((m) => m.lineNumber === 8 && m.mutatedLine.includes("false &&"))).toBe(true);
    expect(mutants.some((m) => m.lineNumber >= 13)).toBe(false);
  });

  it("prioritizes production files over test files in trimDiffForLlm and bounds Layer 3 LLM calls", async () => {
    const bigTestSection = [
      "diff --git a/tests/huge_test.rs b/tests/huge_test.rs",
      "--- a/tests/huge_test.rs",
      "+++ b/tests/huge_test.rs",
      "@@ -1,1 +1,1 @@",
      `+${"t".repeat(500)}`,
      "",
    ].join("\n");
    const prodSection = [
      "diff --git a/src/risk/mod.rs b/src/risk/mod.rs",
      "--- a/src/risk/mod.rs",
      "+++ b/src/risk/mod.rs",
      "@@ -1,1 +1,2 @@",
      "+pub fn check_margin() -> bool { true }",
      "",
    ].join("\n");

    const trimmed = trimDiffForLlm(bigTestSection + prodSection, 250);
    expect(trimmed).toContain("src/risk/mod.rs");
    expect(trimmed).not.toContain("tests/huge_test.rs");

    let capturedOptions: {
      timeoutMs?: number;
      maxOutputTokens?: number;
      reasoningEffort?: string;
    } = {};
    const mockLlm: LlmProviderClient = {
      modelId: "mock/fast",
      async generateStructured(params) {
        capturedOptions = {
          timeoutMs: params.timeoutMs,
          maxOutputTokens: params.maxOutputTokens,
          reasoningEffort: params.reasoningEffort,
        };
        return {
          findings: [],
          comprehensionBrief: { riskiestChanges: [], verifyQuestions: [] },
        } as never;
      },
    };

    const report = await runSpecPrismGate({
      gitDiff: prodSection,
      llm: mockLlm,
    });
    expect(report.verdict).toBe("PASS");
    expect(capturedOptions).toEqual({
      timeoutMs: 45_000,
      maxOutputTokens: 2048,
      reasoningEffort: "low",
    });
  });

  it("drops phantom invariant_violation findings when no invariants matched and instructs comprehensionBrief on PASS", async () => {
    const diff = [
      "diff --git a/src/math/calc.ts b/src/math/calc.ts",
      "--- a/src/math/calc.ts",
      "+++ b/src/math/calc.ts",
      "@@ -1,1 +1,2 @@",
      "+export function add(a: number, b: number) { return a + b; }",
    ].join("\n");

    let capturedSystem = "";
    const phantomLlm: LlmProviderClient = {
      modelId: "mock/hallucinator",
      async generateStructured(params) {
        capturedSystem = params.systemPrompt;
        return {
          findings: [
            {
              id: "L3-1",
              layer: 3,
              severity: "block",
              category: "invariant_violation",
              file: "src/math/calc.ts",
              line: 2,
              evidence: "Pretended rule violation",
              failureScenario: "No invariant existed",
              minimalFix: "Drop me",
            },
          ],
          comprehensionBrief: {
            riskiestChanges: ["src/math/calc.ts:2 — addition helper"],
            verifyQuestions: ["Is overflow possible?"],
          },
        } as never;
      },
    };

    const passReport = await runSpecPrismGate({ gitDiff: diff, llm: phantomLlm });
    expect(capturedSystem).toContain('NEVER emit category "invariant_violation"');
    expect(capturedSystem).toContain("ALWAYS populate comprehensionBrief");
    expect(passReport.verdict).toBe("PASS");
    expect(passReport.findings).toHaveLength(0);
    expect(passReport.comprehensionBrief.riskiestChanges).toEqual([
      "src/math/calc.ts:2 — addition helper",
    ]);

    // Real non-invariant bugs are preserved even when phantom invariant_violation is stripped
    const mixedLlm: LlmProviderClient = {
      modelId: "mock/mixed",
      async generateStructured() {
        return {
          findings: [
            {
              id: "L3-1",
              layer: 3,
              severity: "block",
              category: "invariant_violation",
              file: "src/math/calc.ts",
              line: 2,
              evidence: "Phantom",
              failureScenario: "Phantom",
              minimalFix: "Drop",
            },
            {
              id: "L3-2",
              layer: 3,
              severity: "warn",
              category: "state_concurrency_or_math_bug",
              file: "src/math/calc.ts",
              line: 2,
              evidence: "Float drift",
              failureScenario: "Precision loss",
              minimalFix: "Use BigInt",
            },
          ],
          comprehensionBrief: { riskiestChanges: [], verifyQuestions: [] },
        } as never;
      },
    };

    const mixedReport = await runSpecPrismGate({ gitDiff: diff, llm: mixedLlm });
    expect(mixedReport.verdict).toBe("WARN");
    expect(mixedReport.findings).toHaveLength(1);
    expect(mixedReport.findings[0]?.category).toBe("state_concurrency_or_math_bug");
  });

  it("warns on .github/workflows/*.yml edits while strictly blocking .env, id_rsa, and hardcoded secrets", async () => {
    const workflowDiff = [
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -1,1 +1,2 @@",
      "+name: SpecPrism Gate",
    ].join("\n");
    const wfReport = await runSpecPrismGate({ gitDiff: workflowDiff });
    expect(wfReport.verdict).toBe("WARN");
    expect(wfReport.findings).toHaveLength(1);
    expect(wfReport.findings[0]?.severity).toBe("warn");
    expect(wfReport.findings[0]?.category).toBe("sensitive_or_secret_leak");

    const envDiff = [
      "diff --git a/.env.production b/.env.production",
      "--- a/.env.production",
      "+++ b/.env.production",
      "@@ -1,1 +1,2 @@",
      "+FOO=bar",
    ].join("\n");
    const envReport = await runSpecPrismGate({ gitDiff: envDiff });
    expect(envReport.verdict).toBe("BLOCK");
    expect(envReport.findings[0]?.severity).toBe("block");
    expect(envReport.findings[0]?.category).toBe("sensitive_or_secret_leak");

    const rsaDiff = [
      "diff --git a/keys/id_rsa b/keys/id_rsa",
      "--- a/keys/id_rsa",
      "+++ b/keys/id_rsa",
      "@@ -1,1 +1,2 @@",
      "+dummy",
    ].join("\n");
    const rsaReport = await runSpecPrismGate({ gitDiff: rsaDiff });
    expect(rsaReport.verdict).toBe("BLOCK");
    expect(rsaReport.findings[0]?.severity).toBe("block");

    const leakedTokenDiff = [
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -1,1 +1,2 @@",
      `+TOKEN: ${["ghp", "1234567890abcdefghijklmnop"].join("_")}`,
    ].join("\n");
    const secretWfReport = await runSpecPrismGate({ gitDiff: leakedTokenDiff });
    expect(secretWfReport.verdict).toBe("BLOCK");
    expect(secretWfReport.findings.some((f) => f.severity === "block")).toBe(true);
    expect(secretWfReport.findings.some((f) => f.severity === "warn")).toBe(true);
  });
});
