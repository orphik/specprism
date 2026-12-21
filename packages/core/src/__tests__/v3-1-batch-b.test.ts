import { describe, expect, it, vi } from "vitest";
import type { LlmProviderClient } from "../llm/provider-router.js";
import { formatBootstrapCharterMarkdown, formatRefractionMarkdown } from "../v3/formatters.js";
import { runSpecPrismGate } from "../v3/gate-adversarial.js";
import { runWholeRepoAudit } from "../v3/gate-audit.js";
import { runDeterministicGate } from "../v3/gate-deterministic.js";
import {
  matchAssumptionsForFiles,
  parseInvariantsYaml,
  serializeInvariantsYaml,
} from "../v3/invariants-schema.js";
import { refractIdeaToInvariants } from "../v3/refract.js";

describe("SpecPrism v3.1 Batch B — Path-Scoped Assumptions & Anti-Gaming Guard", () => {
  it("blocks modified prod files matching an unverified assumption", () => {
    const invariants = parseInvariantsYaml(`
version: 1
project: perps-test
assumptions:
  - id: ASM-001
    paths: ["src/fees/**"]
    claim: Verify Tier-0 maker and taker fee bps from live exchange docs.
    status: unverified
invariants:
  - id: INV-001
    category: money_math
    severity: block
    paths: ["src/fees/**"]
    rule: Use integer basis points for all fee math.
`);

    expect(matchAssumptionsForFiles(invariants, ["src/fees/calc.ts"])).toHaveLength(1);
    const diff = [
      "diff --git a/src/fees/calc.ts b/src/fees/calc.ts",
      "--- a/src/fees/calc.ts",
      "+++ b/src/fees/calc.ts",
      "@@ -1,1 +1,1 @@",
      "+export const takerBps = 12;",
    ].join("\n");

    const res = runDeterministicGate({ gitDiff: diff, invariants });
    const hits = res.findings.filter((f) => f.category === "unverified_assumption");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.severity).toBe("block");
    expect(hits[0]!.invariantId).toBe("ASM-001");
  });

  it("blocks status: verified when observed_value or source is missing (anti-gaming)", () => {
    const missingSource = parseInvariantsYaml(`
version: 1
project: perps-test
assumptions:
  - id: ASM-001
    paths: ["src/fees/**"]
    claim: Verify Tier-0 maker and taker fee bps from live exchange docs.
    status: verified
    observed_value: "2 bps maker / 12 bps taker"
invariants: []
`);
    const res = runDeterministicGate({ gitDiff: "", invariants: missingSource });
    const hits = res.findings.filter((f) => f.category === "unverified_assumption");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.severity).toBe("block");
    expect(hits[0]!.evidence).toContain("source");

    const properlyVerified = parseInvariantsYaml(`
version: 1
project: perps-test
assumptions:
  - id: ASM-001
    paths: ["src/fees/**"]
    claim: Verify Tier-0 maker and taker fee bps from live exchange docs.
    status: verified
    observed_value: "2 bps maker / 12 bps taker"
    source: "GET /trade-api/v2/margin/fee-schedule (2026-12-19)"
invariants: []
`);
    const cleanDiff = [
      "diff --git a/src/fees/calc.ts b/src/fees/calc.ts",
      "--- a/src/fees/calc.ts",
      "+++ b/src/fees/calc.ts",
      "@@ -1,1 +1,1 @@",
      "+export const takerBps = 12;",
    ].join("\n");
    const cleanRes = runDeterministicGate({ gitDiff: cleanDiff, invariants: properlyVerified });
    expect(cleanRes.findings.filter((f) => f.category === "unverified_assumption")).toHaveLength(0);
  });

  it("activates Layer 3 anti-gaming check on unverified -> verified flips", async () => {
    let capturedPrompt = "";
    const fakeLlm: LlmProviderClient = {
      providerId: "openrouter",
      modelId: "test-model",
      generateStructured: vi.fn(async (req) => {
        capturedPrompt = req.systemPrompt;
        return {
          findings: [
            {
              id: "L3-1",
              layer: 3 as const,
              severity: "block" as const,
              category: "unverified_assumption" as const,
              file: ".specprism/invariants.yaml",
              line: 5,
              evidence: "Flipped ASM-001 to verified with 'looks right' instead of measurement.",
              failureScenario: "Rubber-stamped assumption bypasses live fee verification.",
              minimalFix: "Cite actual API output or test log in source.",
            },
          ],
          comprehensionBrief: { riskiestChanges: [], verifyQuestions: [] },
        } as never;
      }),
    };

    const flipDiff = [
      "diff --git a/.specprism/invariants.yaml b/.specprism/invariants.yaml",
      "--- a/.specprism/invariants.yaml",
      "+++ b/.specprism/invariants.yaml",
      "@@ -4,3 +4,5 @@",
      "-    status: unverified",
      "+    status: verified",
      "+    observed_value: \"12 bps\"",
      "+    source: \"looks right\"",
    ].join("\n");

    const report = await runSpecPrismGate({ gitDiff: flipDiff, llm: fakeLlm });
    expect(capturedPrompt).toContain("ANTI-GAMING CHECK");
    expect(report.verdict).toBe("BLOCK");
    expect(report.findings.some((f) => f.category === "unverified_assumption")).toBe(true);
  });

  it("emits assumptionsToVerify for trading/billing ideas and renders them in charter", async () => {
    const res = await refractIdeaToInvariants({
      ideaPrompt: "Build a Kalshi perps trading engine with funding carry and margin risk.",
      projectName: "perps-demo",
    });
    expect(res.assumptionsToVerify.length).toBeGreaterThanOrEqual(2);
    expect(res.assumptionsToVerify[0]!.status).toBe("unverified");
    const yaml = serializeInvariantsYaml({
      version: 1,
      project: res.projectName,
      posture: "adversarial",
      max_pr_findings: 3,
      assumptions: res.assumptionsToVerify,
      invariants: res.starterInvariants,
    });
    expect(formatRefractionMarkdown(res)).toContain("Assumptions to Verify Live");
    expect(formatBootstrapCharterMarkdown(res, yaml)).toContain("ASM-001");
  });
});

describe("SpecPrism v3.1 Batch B — Whole-Repo Audit Mode", () => {
  it("catches cross-file Demo/Prod mixing and unbounded tape INSERT while allowing append-only tables", async () => {
    const invariants = parseInvariantsYaml(`
version: 1
project: audit-sample
append_only_tables:
  - custom_metrics_archive
invariants: []
`);
    const report = await runWholeRepoAudit({
      invariants,
      files: [
        {
          filePath: "src/config.rs",
          content: 'pub const DEMO_REST: &str = "https://demo-api.kalshi.co/trade-api/v2";',
        },
        {
          filePath: "src/spot/feed.rs",
          content: 'pub const PROD_WS: &str = "wss://stream.binance.com:9443/ws";',
        },
        {
          filePath: "src/recorder.rs",
          content: `
pub fn write_rows(conn: &rusqlite::Connection) {
  conn.execute("INSERT INTO users (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO orders (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO audit_log (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO fills_ledger (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO migrations (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO custom_metrics_archive (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO pruned_ticks (id) VALUES (1)", []).ok();
  conn.execute("INSERT INTO market_ticks (ts, px) VALUES (1, 100)", []).ok();
  conn.execute("INSERT INTO market_tape (ts, px) VALUES (1, 100)", []).ok();
}
pub fn clear_tape(conn: &rusqlite::Connection) {
  conn.execute_batch("DELETE FROM market_ticks; DELETE FROM market_tape;").ok();
}
pub fn prune(conn: &rusqlite::Connection) {
  conn.execute("DELETE FROM pruned_ticks WHERE ts < 10", []).ok();
}
`,
        },
      ],
    });

    const envHits = report.findings.filter((f) => f.category === "cross_env_mixing");
    const unboundedHits = report.findings.filter((f) => f.category === "unbounded_persistence");
    expect(envHits).toHaveLength(1);
    expect(unboundedHits).toHaveLength(1);
    expect(unboundedHits[0]!.evidence).toContain("market_ticks");
    expect(unboundedHits[0]!.evidence).toContain("market_tape");
    expect(unboundedHits[0]!.evidence).not.toContain("pruned_ticks");
    expect(report.verdict).toBe("WARN");
  });

  it("caps Layer 3 audit manifest at 36 KB and returns structured findings", async () => {
    let manifestLen = 0;
    const fakeLlm: LlmProviderClient = {
      providerId: "openrouter",
      modelId: "test-model",
      generateStructured: vi.fn(async (req) => {
        manifestLen = req.userPrompt.length;
        return {
          findings: [],
          comprehensionBrief: {
            riskiestChanges: ["src/config.ts — big file"],
            verifyQuestions: ["Verify env isolation?"],
          },
        } as never;
      }),
    };
    const bigFiles = Array.from({ length: 40 }, (_, i) => ({
      filePath: `src/config_${i}.ts`,
      content: "export const x = 'a';\n".repeat(200),
    }));
    const report = await runWholeRepoAudit({ files: bigFiles, llm: fakeLlm });
    expect(manifestLen).toBeLessThanOrEqual(37_000);
    expect(report.verdict).toBe("PASS");
  });

  it("ignores JSX/HTML comments on forbid_patterns and uses token boundaries for high-freq tables", async () => {
    const invariants = parseInvariantsYaml(`
version: 1
project: brainfreeze-sample
invariants:
  - id: INV-003
    category: api_contract
    severity: block
    paths: ["src/host/**"]
    rule: Never apply backdrop-filter blur on 60fps Smart TV stages.
    forbid_patterns:
      - backdrop-blur
`);
    const report = await runWholeRepoAudit({
      invariants,
      files: [
        {
          filePath: "src/host/SafeModal.tsx",
          content: [
            "export function SafeModal() {",
            "  {/* zero backdrop-blur for 60fps TV */}",
            "  <!-- no backdrop-blur -->",
            "  return <div>ok</div>;",
            "}",
          ].join("\n"),
        },
        {
          filePath: "src/host/BadModal.tsx",
          content: 'export const BadModal = () => <div className="backdrop-blur" />;',
        },
        {
          filePath: "src/db/tickets.ts",
          content: [
            'db.exec("INSERT INTO support_tickets (id) VALUES (1)");',
            'db.exec("INSERT INTO support_ticket_messages (id) VALUES (1)");',
            'db.exec("INSERT INTO room_telemetry (id) VALUES (1)");',
          ].join("\n"),
        },
      ],
    });

    const invHits = report.findings.filter((f) => f.category === "invariant_violation");
    expect(invHits).toHaveLength(1);
    expect(invHits[0]!.file).toBe("src/host/BadModal.tsx");

    const unboundedHits = report.findings.filter((f) => f.category === "unbounded_persistence");
    expect(unboundedHits).toHaveLength(1);
    expect(unboundedHits[0]!.evidence).toContain("room_telemetry");
    expect(unboundedHits[0]!.evidence).not.toContain("support_tickets");
    expect(unboundedHits[0]!.evidence).not.toContain("support_ticket_messages");
  });
});
