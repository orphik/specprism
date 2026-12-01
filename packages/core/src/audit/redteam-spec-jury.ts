import { z } from "zod";
import type { LlmProviderClient } from "../llm/provider-router.js";
import { detectAntiSlopViolation, EXPLOIT_CLASS_CATALOG } from "../pipeline/loophole-taxonomy.js";
import { computeDeterministicSpecDelta } from "../pipeline/stage5-iterative-delta.js";
import {
  type AcceptanceCriterion,
  type MaliciousComplianceExploitClass,
  MaliciousComplianceExploitClassSchema,
  type SpecIterationDocument,
  SpecIterationDocumentSchema,
  type TestCase,
} from "../schemas/index.js";

export interface RedTeamExploitFinding {
  id: string;
  storyId: string;
  exploitClass: MaliciousComplianceExploitClass;
  badgeLabel: string;
  source: "deterministic_probe" | "rival_model_jury";
  attackTitle: string;
  literalAgentCheatDiff: string;
  productionImpact: string;
  proposedEarsTrigger: string;
  proposedEarsResponse: string;
  proposedEarsPatch: string;
  proposedTestAssertion: string;
}

export interface RedTeamSpecInput {
  spec: SpecIterationDocument;
  adversaryLlm?: LlmProviderClient;
  adversaryModelId?: string;
  adversaryDialectOverride?: string;
}

export interface RedTeamSpecReport {
  architectDialectId: string;
  adversaryDialectId: string;
  adversaryModelId?: string;
  evaluationMode: "deterministic" | "hybrid_cross_model";
  loopholeImmunityScore: number;
  exploits: RedTeamExploitFinding[];
  reportMarkdown: string;
}

const RivalExploitListSchema = z.object({
  exploits: z
    .array(
      z.object({
        storyId: z.string(),
        exploitClass: MaliciousComplianceExploitClassSchema,
        attackTitle: z.string().min(5).max(120),
        literalAgentCheatDiff: z.string().min(10).max(400),
        productionImpact: z.string().min(10).max(400),
        proposedEarsTrigger: z.string().min(8).max(260),
        proposedEarsResponse: z.string().min(10).max(320),
        proposedTestAssertion: z.string().min(10).max(320),
      })
    )
    .max(5),
});

/**
 * Deterministically picks an orthogonal rival model dialect family so the
 * Red-Team critic never shares the drafting model's blind spots.
 */
export function selectRivalAdversaryDialect(architectDialectId: string): string {
  const norm = (architectDialectId ?? "").trim().toLowerCase();
  if (norm.includes("claude") || norm.includes("anthropic")) {
    return "openai-gpt-reasoning";
  }
  if (norm.includes("openai") || norm.includes("gpt")) {
    return "anthropic-claude";
  }
  if (norm.includes("gemini") || norm.includes("google")) {
    return "anthropic-claude";
  }
  if (norm.includes("deepseek")) {
    return "anthropic-claude";
  }
  return "anthropic-claude";
}

function sanitizeResponseAgainstAntiSlop(rawResponse: string): string {
  const cleaned = rawResponse
    .trim()
    .replace(/^(?:the\s+\S+\s+shall\s+|shall\s+)/i, "")
    .replace(/\.$/, "");
  if (!detectAntiSlopViolation(cleaned)) {
    return cleaned;
  }
  return "reject the request with deterministic HTTP 400/409 status codes and roll back all partial writes";
}

function buildRenderedEars(systemName: string, trigger: string, response: string): string {
  const safeResp = sanitizeResponseAgainstAntiSlop(response);
  const cleanTrig = trigger.trim().replace(/^(?:if|when)\s+/i, "").replace(/,$/, "");
  return `IF ${cleanTrig}, THEN THE ${systemName} SHALL ${safeResp}.`;
}

function runDeterministicExploitProbes(spec: SpecIterationDocument): RedTeamExploitFinding[] {
  const findings: RedTeamExploitFinding[] = [];
  const stories = spec.features.flatMap((f) => f.stories);
  if (stories.length === 0) return findings;

  const systemName =
    spec.criteria[0]?.ears.systemName ||
    `${(spec.triage.projectTitle || "Application").slice(0, 36)} Service`;

  const allCriteriaText = spec.criteria.map((c) => c.ears.rendered).join(" \n ");
  let seq = 1;

  // Probe 1: Stories lacking any negative_edge_case REQ-*
  for (const story of stories) {
    const storyReqs = spec.criteria.filter((c) => c.storyId === story.id);
    const hasNegative = storyReqs.some((c) => c.category === "negative_edge_case");
    if (!hasNegative) {
      const trigger = `an unauthorized caller, cross-tenant ID, or malformed input invokes ${story.title}`;
      const response =
        "return deterministic HTTP 400, 401, or 403 and abort before mutating any state";
      findings.push({
        id: `RT-${String(seq++).padStart(2, "0")}`,
        storyId: story.id,
        exploitClass: "auth_boundary_leak",
        badgeLabel: EXPLOIT_CLASS_CATALOG.auth_boundary_leak.badgeLabel,
        source: "deterministic_probe",
        attackTitle: `Unconstrained Negative Path on ${story.id} (${story.title.slice(0, 48)})`,
        literalAgentCheatDiff:
          "Story has zero negative_edge_case REQ-* criteria; a literal coding agent skips tenant/role checks and passes all happy-path tests.",
        productionImpact:
          "Cross-tenant IDOR reads/writes or unhandled 500 crashes on invalid inputs.",
        proposedEarsTrigger: trigger,
        proposedEarsResponse: response,
        proposedEarsPatch: buildRenderedEars(systemName, trigger, response),
        proposedTestAssertion: `Calls ${story.id} entry surface with unauthenticated/cross-tenant credentials and asserts HTTP 401/403 with zero DB mutations.`,
      });
      if (findings.length >= 3) break;
    }
  }

  // Probe 2: Financial / token / webhook / payout / state-mutation keywords without concurrency/idempotency lock
  const touchBlob = `${spec.triage.rawPrompt} ${allCriteriaText}`;
  if (
    /\b(?:payout|wallet|balance|stripe|payment|transfer|webhook|redeem|claim|invite|seat|quota)\b/i.test(
      touchBlob
    ) &&
    !/\b(?:FOR\s+UPDATE|idempoten|unique\s+constraint|optimistic|CAS|409|atomic)\b/i.test(
      allCriteriaText
    )
  ) {
    const targetStory = stories[0]!;
    const trigger = `parallel duplicate or double-submitted requests target ${targetStory.title} simultaneously`;
    const response =
      "enforce a unique idempotency key or row-level lock and reject concurrent duplicates with HTTP 409";
    findings.push({
      id: `RT-${String(seq++).padStart(2, "0")}`,
      storyId: targetStory.id,
      exploitClass: "concurrency_race",
      badgeLabel: EXPLOIT_CLASS_CATALOG.concurrency_race.badgeLabel,
      source: "deterministic_probe",
      attackTitle: "Check-Then-Act Double-Spend / Replay Race Window",
      literalAgentCheatDiff:
        "Agent checks balance/status with a plain SELECT before writing, passing sequential unit tests while failing under parallel requests.",
      productionImpact:
        "Double payouts, duplicate webhook dispatches, or quota bypass under parallel retries.",
      proposedEarsTrigger: trigger,
      proposedEarsResponse: response,
      proposedEarsPatch: buildRenderedEars(systemName, trigger, response),
      proposedTestAssertion:
        "Dispatches two concurrent identical requests via Promise.all and asserts at most one mutates state while the duplicate returns HTTP 409.",
    });
  }

  // Probe 3: Missing non_functional_guardrail (rate/payload ceiling) across the entire spec
  if (!spec.criteria.some((c) => c.category === "non_functional_guardrail")) {
    const targetStory = stories[0]!;
    const trigger = `payloads exceed 256 KB, list queries exceed 100 rows, or burst rate limits are exceeded on ${targetStory.title}`;
    const response =
      "reject oversized payloads with HTTP 413, enforce HTTP 429 rate limits, and cap query pages at <=100 rows";
    findings.push({
      id: `RT-${String(seq++).padStart(2, "0")}`,
      storyId: targetStory.id,
      exploitClass: "blast_radius_scale",
      badgeLabel: EXPLOIT_CLASS_CATALOG.blast_radius_scale.badgeLabel,
      source: "deterministic_probe",
      attackTitle: "Unbounded Payload & Query Blast Radius",
      literalAgentCheatDiff:
        "Spec has zero non_functional_guardrail REQ-* clauses; agent uses unbounded SELECT * and unthrottled JSON parsing.",
      productionImpact: "Worker OOM or database CPU saturation from a single oversized request.",
      proposedEarsTrigger: trigger,
      proposedEarsResponse: response,
      proposedEarsPatch: buildRenderedEars(systemName, trigger, response),
      proposedTestAssertion:
        "Submits >256 KB payload and asserts deterministic HTTP 413/429 rejection.",
    });
  }

  // Probe 4: Weak placeholder TC-* assertions (only toBeDefined() with no status/value assertions)
  const weakTcs = spec.testCases.filter(
    (tc) =>
      /\btoBeDefined\s*\(\s*\)/.test(tc.skeletonCode) &&
      !/\b(?:toBe|toEqual|toContain|toThrow|toHaveLength|toBeGreaterThan)\b/.test(tc.skeletonCode)
  );
  if (weakTcs.length > 0 && findings.length < 4) {
    const targetReq = spec.criteria.find((c) => weakTcs[0]!.verifiesReqIds.includes(c.id));
    const storyId = targetReq?.storyId ?? stories[0]!.id;
    const trigger = `an implementation returns an error object or stubbed HTTP 200 empty payload for ${
      targetReq?.id ?? storyId
    }`;
    const response =
      "verify exact response schema fields, persisted row counts, and HTTP status codes instead of non-null existence checks";
    findings.push({
      id: `RT-${String(seq++).padStart(2, "0")}`,
      storyId,
      exploitClass: "silent_fallback",
      badgeLabel: EXPLOIT_CLASS_CATALOG.silent_fallback.badgeLabel,
      source: "deterministic_probe",
      attackTitle: `Stubbed Return Bypassing Weak ${weakTcs[0]!.id} Existence Check`,
      literalAgentCheatDiff: `${weakTcs[0]!.id} only asserts toBeDefined(), allowing an agent to return { ok: false } and still pass CI.`,
      productionImpact: "Stubbed or broken handler ships green in CI without mutating real state.",
      proposedEarsTrigger: trigger,
      proposedEarsResponse: response,
      proposedEarsPatch: buildRenderedEars(systemName, trigger, response),
      proposedTestAssertion: `Replaces toBeDefined() in ${weakTcs[0]!.id} with exact status code and persisted database field assertions.`,
    });
  }

  return findings;
}

export async function redTeamSpecAdversarially(
  input: RedTeamSpecInput
): Promise<RedTeamSpecReport> {
  const { spec, adversaryLlm, adversaryModelId, adversaryDialectOverride } = input;
  const architectDialectId = spec.targetDialectId || "anthropic-claude";
  const adversaryDialectId =
    adversaryDialectOverride?.trim() || selectRivalAdversaryDialect(architectDialectId);

  const validStoryIds = new Set(spec.features.flatMap((f) => f.stories.map((s) => s.id)));
  const fallbackStoryId = spec.features[0]?.stories[0]?.id ?? "US-001";
  const systemName =
    spec.criteria[0]?.ears.systemName ||
    `${(spec.triage.projectTitle || "Application").slice(0, 36)} Service`;

  const exploits: RedTeamExploitFinding[] = [...runDeterministicExploitProbes(spec)];
  let evaluationMode: RedTeamSpecReport["evaluationMode"] = "deterministic";

  if (adversaryLlm && validStoryIds.size > 0) {
    try {
      const compactSpecSummary = JSON.stringify({
        title: spec.triage.projectTitle,
        stories: spec.features.flatMap((f) =>
          f.stories.map((s) => ({ id: s.id, title: s.title, touchpoints: s.touchpoints }))
        ),
        criteria: spec.criteria.map((c) => ({
          id: c.id,
          storyId: c.storyId,
          category: c.category,
          ears: c.ears.rendered,
        })),
      });

      const llmRes = await adversaryLlm.generateStructured({
        schemaName: "RedTeamAdversarialJury",
        schema: RivalExploitListSchema,
        jsonStructureHint:
          '{ "exploits": [{ "storyId": "US-001", "exploitClass": "concurrency_race", "attackTitle": "...", "literalAgentCheatDiff": "...", "productionImpact": "...", "proposedEarsTrigger": "...", "proposedEarsResponse": "...", "proposedTestAssertion": "..." }] }',
        temperature: 0.2,
        systemPrompt:
          "You are SpecPrism's Adversarial Malicious-Compliance Red-Team Jury (" +
          adversaryDialectId +
          "). Act as a literal-minded coding agent trying to pass every stated REQ-* while still breaking production across orphaned_state, partial_mutation, auth_boundary_leak, concurrency_race, blast_radius_scale, or silent_fallback. Never propose vague filler ('add proper error handling'); specify exact HTTP status codes, row locks, idempotency keys, or byte caps.",
        userPrompt: `Find up to 3 concrete literal-agent loopholes in this specification:\n${compactSpecSummary}`,
      });

      evaluationMode = "hybrid_cross_model";
      for (const item of llmRes.exploits) {
        const storyId = validStoryIds.has(item.storyId) ? item.storyId : fallbackStoryId;
        const alreadyCovered = exploits.some(
          (e) =>
            e.storyId === storyId &&
            e.exploitClass === item.exploitClass &&
            e.attackTitle.toLowerCase() === item.attackTitle.toLowerCase()
        );
        if (alreadyCovered) continue;

        const safeResp = sanitizeResponseAgainstAntiSlop(item.proposedEarsResponse);
        exploits.push({
          id: `RT-${String(exploits.length + 1).padStart(2, "0")}`,
          storyId,
          exploitClass: item.exploitClass,
          badgeLabel: EXPLOIT_CLASS_CATALOG[item.exploitClass].badgeLabel,
          source: "rival_model_jury",
          attackTitle: item.attackTitle,
          literalAgentCheatDiff: item.literalAgentCheatDiff,
          productionImpact: item.productionImpact,
          proposedEarsTrigger: item.proposedEarsTrigger,
          proposedEarsResponse: safeResp,
          proposedEarsPatch: buildRenderedEars(systemName, item.proposedEarsTrigger, safeResp),
          proposedTestAssertion: item.proposedTestAssertion,
        });
      }
    } catch {
      // Graceful fallback to deterministic 6-class exploit jury (REQ-033)
      evaluationMode = "deterministic";
    }
  }

  // Re-number sequentially RT-01..RT-N (cap at 6 concise high-signal exploits)
  const cappedExploits = exploits.slice(0, 6).map((ex, idx) => ({
    ...ex,
    id: `RT-${String(idx + 1).padStart(2, "0")}`,
  }));

  const penalty = cappedExploits.reduce(
    (sum, ex) => sum + (ex.source === "rival_model_jury" ? 14 : 15),
    0
  );
  const loopholeImmunityScore = Math.max(20, Math.min(99, 100 - penalty));

  const reportMarkdown = [
    `## SpecPrism Adversarial Red-Team Jury — Loophole Immunity \`${loopholeImmunityScore}/100\``,
    "",
    `- **Architect Dialect:** \`${architectDialectId}\``,
    `- **Adversary Critic Dialect:** \`${adversaryDialectId}\`${
      adversaryModelId ? ` (\`${adversaryModelId}\`)` : ""
    }`,
    `- **Evaluation Mode:** \`${evaluationMode}\``,
    `- **Exploit Vectors Uncovered:** \`${cappedExploits.length}\``,
    "",
    ...(cappedExploits.length > 0
      ? [
          "### Literal-Agent Exploit Vectors & 1-Click EARS Shields",
          "",
          ...cappedExploits.map(
            (ex) =>
              `- **${ex.id} [${ex.badgeLabel}] ${ex.attackTitle}** *(Story \`${ex.storyId}\` · \`${ex.source}\`)*\n  - *Agent Cheat:* ${ex.literalAgentCheatDiff}\n  - *Impact:* ${ex.productionImpact}\n  - *EARS Shield:* \`${ex.proposedEarsPatch}\``
          ),
        ]
      : ["Zero literal-agent loopholes uncovered — specification immunity verified."]),
  ].join("\n");

  return {
    architectDialectId,
    adversaryDialectId,
    adversaryModelId,
    evaluationMode,
    loopholeImmunityScore,
    exploits: cappedExploits,
    reportMarkdown,
  };
}

export function applyRedTeamHardeningPatches(
  baseSpec: SpecIterationDocument,
  report: RedTeamSpecReport
): SpecIterationDocument {
  if (report.exploits.length === 0) {
    return baseSpec;
  }

  const maxReqNum = baseSpec.criteria.reduce((max, c) => {
    const n = Number(c.id.replace(/^REQ-/, "")) || 0;
    return Math.max(max, n);
  }, 0);

  const maxTcNum = baseSpec.testCases.reduce((max, tc) => {
    const n = Number(tc.id.replace(/^TC-/, "")) || 0;
    return Math.max(max, n);
  }, 0);

  const systemName =
    baseSpec.criteria[0]?.ears.systemName ||
    `${(baseSpec.triage.projectTitle || "Application").slice(0, 36)} Service`;
  const validStoryIds = new Set(baseSpec.features.flatMap((f) => f.stories.map((s) => s.id)));
  const fallbackStoryId = baseSpec.features[0]?.stories[0]?.id ?? "US-001";

  const addedCriteria: AcceptanceCriterion[] = [];
  const addedTests: TestCase[] = [];

  report.exploits.forEach((ex, idx) => {
    const reqId = `REQ-${String(maxReqNum + idx + 1).padStart(3, "0")}`;
    const tcId = `TC-${String(maxTcNum + idx + 1).padStart(3, "0")}`;
    const storyId = validStoryIds.has(ex.storyId) ? ex.storyId : fallbackStoryId;
    const category =
      ex.exploitClass === "blast_radius_scale"
        ? "non_functional_guardrail"
        : "negative_edge_case";

    addedCriteria.push({
      id: reqId,
      storyId,
      category,
      exploitClass: ex.exploitClass,
      title: `[Red-Team Shield] ${ex.attackTitle}`.slice(0, 110),
      gwt: {
        given: [`adversarial red-team probe ${ex.id} (${ex.exploitClass}) targets ${storyId}`],
        when: ex.proposedEarsTrigger,
        then: [ex.proposedEarsResponse],
      },
      ears: {
        pattern: "unwanted_event",
        systemName,
        triggerOrCondition: ex.proposedEarsTrigger,
        shallResponse: ex.proposedEarsResponse,
        rendered: ex.proposedEarsPatch,
      },
      coaching: {
        whyItMatters: ex.productionImpact,
        failureModePrevented: ex.literalAgentCheatDiff,
      },
    });

    addedTests.push({
      id: tcId,
      title: `Blocks Red-Team Exploit ${ex.id}: ${ex.attackTitle}`.slice(0, 110),
      tier: category === "non_functional_guardrail" ? "unit" : "api_contract",
      verifiesReqIds: [reqId],
      targetFilePath: `src/__tests__/redteam-shields.specprism.test.ts`,
      skeletonCode: `it('[${tcId}] blocks ${ex.id} (${ex.exploitClass})', async () => {\n  // ${ex.proposedTestAssertion}\n  expect(response.status).toBeGreaterThanOrEqual(400);\n});`,
      deterministicAssertions: [ex.proposedTestAssertion],
    });
  });

  const nextCandidate = {
    ...baseSpec,
    iterationNumber: baseSpec.iterationNumber + 1,
    stage: "stage_5_delta" as const,
    criteria: [...baseSpec.criteria, ...addedCriteria],
    testCases: [...baseSpec.testCases, ...addedTests],
  };

  const delta = computeDeterministicSpecDelta(
    baseSpec,
    nextCandidate,
    `Applied ${report.exploits.length} Adversarial Red-Team (${report.adversaryDialectId}) hardening shield(s)`
  );

  return SpecIterationDocumentSchema.parse({
    ...nextCandidate,
    delta,
  });
}
