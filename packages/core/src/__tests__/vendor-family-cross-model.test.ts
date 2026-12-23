import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCrossFamilySkipReason,
  detectModelVendorFamily,
  dialectIdToVendorFamily,
  evaluateCrossFamilyReview,
  isSameVendorFamily,
  type LlmProviderClient,
  loadDialectProfiles,
  normalizeVendorFamily,
  runSpecPrismGate,
  runWholeRepoAudit,
} from "../index.js";

const REPO_DIALECTS_DIR = resolve(import.meta.dirname, "../../../../dialects");

const SAMPLE_DIFF = [
  "diff --git a/src/billing/charge.ts b/src/billing/charge.ts",
  "--- a/src/billing/charge.ts",
  "+++ b/src/billing/charge.ts",
  "@@ -1,1 +1,3 @@",
  "+export function computeCharge(cents: number): number {",
  "+  return Math.max(0, Math.trunc(cents));",
  "+}",
].join("\n");

function makeSpyLlm(modelId: string, onCall: () => void): LlmProviderClient {
  return {
    modelId,
    async generateStructured<T>(params: { schema: { parse: (v: unknown) => T } }): Promise<T> {
      onCall();
      return params.schema.parse({
        findings: [
          {
            id: "L3-1",
            layer: 3,
            severity: "warn",
            category: "state_concurrency_or_math_bug",
            file: "src/billing/charge.ts",
            line: 2,
            evidence: "No upper bound guard on charge cents.",
            failureScenario: "Overflow or extreme integer input passes unvalidated.",
            minimalFix: "Check Number.isSafeInteger(cents) before truncating.",
          },
        ],
        comprehensionBrief: {
          riskiestChanges: ["src/billing/charge.ts:2 — charge truncation"],
          verifyQuestions: ["Should non-integer inputs throw instead of silently truncating?"],
        },
      });
    },
  };
}

describe("@specprism/core — Shared Vendor-Family Detector & Cross-Family Gate Guard", () => {
  it("normalizes vendor aliases and detects families aligned with repo dialects/*.yaml", () => {
    const repoProfiles = loadDialectProfiles(REPO_DIALECTS_DIR);
    expect(repoProfiles.length).toBeGreaterThanOrEqual(9);

    expect(normalizeVendorFamily("anthropic")).toBe("anthropic");
    expect(normalizeVendorFamily("X-AI")).toBe("xai");
    expect(normalizeVendorFamily("meta-llama")).toBe("meta");
    expect(normalizeVendorFamily("mistralai")).toBe("mistral");
    expect(normalizeVendorFamily("alibaba")).toBe("qwen");
    expect(normalizeVendorFamily("unknown-vendor")).toBeNull();
    // Object.prototype keys must not read as known vendors and pass cross-family verification
    expect(normalizeVendorFamily("constructor")).toBeNull();
    expect(
      evaluateCrossFamilyReview({
        authorModel: "constructor",
        reviewerModel: "google/gemini-2.5-pro",
      }).crossFamilyVerified
    ).toBe(false);

    expect(dialectIdToVendorFamily("anthropic-claude")).toBe("anthropic");
    expect(dialectIdToVendorFamily("google-gemini")).toBe("google");
    expect(dialectIdToVendorFamily("openai-gpt-reasoning")).toBe("openai");
    expect(dialectIdToVendorFamily("deepseek-reasoning")).toBe("deepseek");
    expect(dialectIdToVendorFamily("meta-llama")).toBe("meta");
    expect(dialectIdToVendorFamily("xai-grok")).toBe("xai");
    expect(dialectIdToVendorFamily("mistral-codestral")).toBe("mistral");
    expect(dialectIdToVendorFamily("qwen-coder")).toBe("qwen");
    expect(dialectIdToVendorFamily("local-ollama-default")).toBeNull();

    const cases: Array<[string, string | null]> = [
      // Anthropic
      ["anthropic/claude-sonnet-4.5", "anthropic"],
      ["anthropic/claude-opus-4-6:thinking", "anthropic"],
      ["claude-sonnet-4-5-20250929", "anthropic"],
      ["Claude Opus 4.6", "anthropic"],
      ["Anthropic Claude Sonnet 4.5", "anthropic"],
      ["openrouter/anthropic/claude-haiku-4.5", "anthropic"],
      ["bedrock/us.anthropic.claude-3-7-sonnet-20250219-v1:0", "anthropic"],
      ["vertex_ai/claude-sonnet-4-5@20250929", "anthropic"],
      ["corp-gateway/claude-sonnet-4.5", "anthropic"],

      // Google
      ["google/gemini-2.5-pro", "google"],
      ["google/gemini-3-flash-preview:free", "google"],
      ["google/gemma-3-27b-it", "google"],
      ["gemini-2.5-flash", "google"],
      ["Google Gemini 2.5 Pro", "google"],
      ["ollama/gemma3:27b", "google"],

      // OpenAI
      ["openai/gpt-4.1", "openai"],
      ["openai/gpt-5", "openai"],
      ["openai/o3-mini", "openai"],
      ["openai/o4-mini", "openai"],
      ["gpt-4.1-mini", "openai"],
      ["o3", "openai"],
      ["o3-mini", "openai"],
      ["o4-mini-high", "openai"],
      ["azure/gpt-4o", "openai"],
      ["azure-openai/prod-deployment", "openai"],
      ["chatgpt-4o-latest", "openai"],
      ["codex-mini-latest", "openai"],

      // DeepSeek
      ["deepseek/deepseek-r1", "deepseek"],
      ["deepseek-reasoner", "deepseek"],
      ["deepseek-chat", "deepseek"],
      ["ollama/deepseek-r1:32b", "deepseek"],

      // Meta
      ["meta-llama/llama-3.3-70b-instruct", "meta"],
      ["meta/llama-4-maverick", "meta"],
      ["llama-3.3-70b", "meta"],
      ["llama3.3:70b", "meta"],
      ["ollama/llama3.3:70b", "meta"],
      ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "meta"],

      // xAI
      ["x-ai/grok-4", "xai"],
      ["xai/grok-3-mini", "xai"],
      ["x.ai/grok-2", "xai"],
      ["grok-code-fast-1", "xai"],

      // Mistral
      ["mistralai/codestral-2501", "mistral"],
      ["mistralai/devstral-small", "mistral"],
      ["mistral/mistral-large-2411", "mistral"],
      ["codestral-latest", "mistral"],
      ["devstral-medium", "mistral"],
      ["mixtral-8x22b", "mistral"],

      // Qwen
      ["qwen/qwen-2.5-coder-32b-instruct", "qwen"],
      ["qwen/qwen3-coder", "qwen"],
      ["alibaba/qwen-max", "qwen"],
      ["qwen2.5-coder:32b", "qwen"],
      ["qwq-32b", "qwen"],
      ["ollama/qwen2.5-coder:32b", "qwen"],

      // Additional frontier vendors
      ["cohere/command-a", "cohere"],
      ["z-ai/glm-4.5", "zhipu"],
      ["moonshotai/kimi-k2", "moonshot"],
      ["minimax/minimax-m1", "minimax"],
      ["amazon/nova-pro-v1", "amazon"],

      // Local unrecognized Ollama fallback
      ["ollama/my-private-finetune:latest", "ollama"],

      // Unknown / negative cases (must NOT false-positive)
      ["", null],
      ["   ", null],
      ["unknown-model-v9", null],
      ["custom-corp/mystery-7b", null],
      ["o365-assistant", null],
      ["o1000-custom", null],
    ];

    for (const [modelId, expected] of cases) {
      expect(
        detectModelVendorFamily(modelId, repoProfiles),
        `detectModelVendorFamily(${JSON.stringify(modelId)})`
      ).toBe(expected);
    }

    expect(detectModelVendorFamily(undefined, repoProfiles)).toBeNull();
    expect(detectModelVendorFamily(null, repoProfiles)).toBeNull();
  });

  it("picks up newly added hot-reloadable dialects/*.yaml profiles dynamically without hardcoded dropdowns", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "specprism-vendor-dialect-"));
    try {
      writeFileSync(
        join(tempDir, "acme-spark.yaml"),
        [
          "id: acme-spark",
          'displayName: "Acme Spark Family"',
          'version: "2026.12.1"',
          'lastVerifiedAt: "2026-12-22T00:00:00.000Z"',
          "modelMatchers:",
          '  - "acme/*"',
          '  - "acmespark-*"',
          "structuralFormat: markdown_headings",
          "reasoningStrategy: native_reasoning_no_manual_cot",
          "rules:",
          "  avoidPhrases: []",
          '  systemFramingTemplate: "Follow the contract."',
          "  handoffSectionOrder:",
          '    - "## Contract"',
          '  toolUseGuidance: "Run tests."',
          "coachAnnotations: []",
        ].join("\n"),
        "utf8"
      );

      const profiles = loadDialectProfiles(tempDir);
      expect(detectModelVendorFamily("acmespark-70b", profiles)).toBe("acme");
      expect(detectModelVendorFamily("acme/spark-v2", profiles)).toBe("acme");
      expect(isSameVendorFamily("acme/spark-v2", "acmespark-70b", profiles)).toBe(true);
      expect(isSameVendorFamily("acme/spark-v2", "anthropic/claude-sonnet-4.5", profiles)).toBe(
        false
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("evaluates cross-family verification and sanitizes skip reasons", () => {
    expect(
      evaluateCrossFamilyReview({
        authorModel: "anthropic/claude-sonnet-4.5",
        reviewerModel: "openai/gpt-4.1",
      })
    ).toEqual({
      authorFamily: "anthropic",
      reviewerFamily: "openai",
      sameFamily: false,
      crossFamilyVerified: true,
    });

    expect(
      evaluateCrossFamilyReview({
        authorModel: "x-ai/grok-4",
        reviewerModel: "grok-3-mini",
      })
    ).toEqual({
      authorFamily: "xai",
      reviewerFamily: "xai",
      sameFamily: true,
      crossFamilyVerified: false,
    });

    expect(
      evaluateCrossFamilyReview({
        authorModel: "mystery-model",
        reviewerModel: "google/gemini-2.5-pro",
      })
    ).toEqual({
      authorFamily: null,
      reviewerFamily: "google",
      sameFamily: false,
      crossFamilyVerified: false,
    });

    const redacted = buildCrossFamilySkipReason({
      reason: "unknown_author_model",
      authorModel: "sk-ant-TEST_FIXTURE_999999999999",
    });
    expect(redacted).not.toContain("sk-ant-TEST_FIXTURE");
    expect(redacted).toContain("[REDACTED]");
  });

  it("enforces fail-closed differentFamilyOnly guard directly inside runSpecPrismGate and runWholeRepoAudit", async () => {
    let sameFamilyCalls = 0;
    const sameFamilyLlm = makeSpyLlm("claude-haiku-4-5", () => {
      sameFamilyCalls += 1;
    });

    // 1. Same family + differentFamilyOnly=true -> skips Layer 3 LLM completely
    const skippedSame = await runSpecPrismGate({
      gitDiff: SAMPLE_DIFF,
      llm: sameFamilyLlm,
      authorModel: "anthropic/claude-sonnet-4.5",
      differentFamilyOnly: true,
    });
    expect(sameFamilyCalls).toBe(0);
    expect(skippedSame.verdict).toBe("PASS");

    // 2. Unknown authorModel + differentFamilyOnly=true -> skips Layer 3 LLM completely
    let unknownCalls = 0;
    const googleLlm = makeSpyLlm("google/gemini-2.5-flash", () => {
      unknownCalls += 1;
    });
    const skippedUnknown = await runSpecPrismGate({
      gitDiff: SAMPLE_DIFF,
      llm: googleLlm,
      authorModel: "custom/mystery-llm",
      differentFamilyOnly: true,
    });
    expect(unknownCalls).toBe(0);
    expect(skippedUnknown.verdict).toBe("PASS");

    // 3. Cross-family + differentFamilyOnly=true -> invokes Layer 3 LLM
    let crossCalls = 0;
    const crossLlm = makeSpyLlm("openai/gpt-4.1", () => {
      crossCalls += 1;
    });
    const crossReport = await runSpecPrismGate({
      gitDiff: SAMPLE_DIFF,
      llm: crossLlm,
      authorModel: "anthropic/claude-sonnet-4.5",
      differentFamilyOnly: true,
    });
    expect(crossCalls).toBe(1);
    expect(crossReport.findings.some((f) => f.layer === 3)).toBe(true);

    // 4. Whole-repo audit enforces the same fail-closed guard
    let auditSameCalls = 0;
    const auditSameLlm = makeSpyLlm("anthropic/claude-haiku-4.5", () => {
      auditSameCalls += 1;
    });
    const auditSkipped = await runWholeRepoAudit({
      files: [{ filePath: "src/billing/charge.ts", content: "export const ok = true;\n" }],
      llm: auditSameLlm,
      authorModel: "claude-opus-4-6",
      differentFamilyOnly: true,
    });
    expect(auditSameCalls).toBe(0);
    expect(auditSkipped.verdict).toBe("PASS");

    // 5. differentFamilyOnly=false (default) allows same-family review
    const allowedDefault = await runSpecPrismGate({
      gitDiff: SAMPLE_DIFF,
      llm: sameFamilyLlm,
      authorModel: "anthropic/claude-sonnet-4.5",
      differentFamilyOnly: false,
    });
    expect(sameFamilyCalls).toBe(1);
    expect(allowedDefault.findings.some((f) => f.layer === 3)).toBe(true);
  });
});
