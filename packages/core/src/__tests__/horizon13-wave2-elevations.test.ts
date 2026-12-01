import { describe, expect, it } from "vitest";
import {
  applyRedTeamHardeningPatches,
  importExternalMarkdownSpec,
  type LlmProviderClient,
  redTeamSpecAdversarially,
  reverseExtractBrownfieldSpec,
  selectRivalAdversaryDialect,
  SpecIterationDocumentSchema,
} from "../index.js";

describe("Horizon 13 (v1.8.0 Wave 2) — Brownfield Reverse-Spec & Adversarial Red-Team Jury", () => {
  it("[TC-030] reverse-extracts Next.js/Express routes, Drizzle/Zod schemas, and existing .test.ts files into Stage 4/5 specs with Regression Shields and 6-class gap reports", () => {
    const extracted = reverseExtractBrownfieldSpec({
      projectTitle: "Billing Webhook Ledger",
      files: [
        {
          path: "src/db/schema.ts",
          content: [
            "import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';",
            "export const webhookEvents = pgTable('webhook_events', {",
            "  id: text('id').primaryKey(),",
            "  payload: text('payload').notNull(),",
            "  createdAt: timestamp('created_at').defaultNow(),",
            "});",
          ].join("\n"),
        },
        {
          path: "src/app/api/webhooks/route.ts",
          content: [
            "import { db } from '../../db';",
            "import { webhookEvents } from '../../db/schema';",
            "export async function GET() {",
            "  const rows = await db.select().from(webhookEvents);",
            "  return Response.json({ rows });",
            "}",
            "export async function POST(req: Request) {",
            "  const body = await req.json();",
            "  await db.insert(webhookEvents).values({ id: body.id, payload: JSON.stringify(body) });",
            "  await fetch('https://downstream.example.com/notify', { method: 'POST', body: '{}' });",
            "  return Response.json({ ok: true });",
            "}",
          ].join("\n"),
        },
        {
          path: "src/__tests__/webhooks.test.ts",
          content: [
            "import { expect, it } from 'vitest';",
            "it('lists stored webhook events via GET /api/webhooks', async () => {",
            "  const res = await fetch('/api/webhooks');",
            "  expect(res.status).toBe(200);",
            "});",
          ].join("\n"),
        },
      ],
    });

    expect(extracted.extractedEndpoints).toEqual(
      expect.arrayContaining(["GET /api/webhooks", "POST /api/webhooks"])
    );
    expect(extracted.extractedTables).toContain("webhook_events");
    expect(extracted.existingShieldCount).toBeGreaterThanOrEqual(1);
    expect(extracted.uncoveredGaps.length).toBeGreaterThanOrEqual(2);
    expect(() => SpecIterationDocumentSchema.parse(extracted.spec)).not.toThrow();
    expect(
      extracted.spec.delta?.testImpacts.some((t) => t.status === "regression_shield")
    ).toBe(true);
  });

  it("[TC-031] rejects empty, >60-file, or >512 KB brownfield extraction payloads and synthesizes negative + guardrail shields for unprotected mutating routes", () => {
    expect(() => reverseExtractBrownfieldSpec({ files: [] })).toThrow(/empty|at least one/i);
    expect(() =>
      reverseExtractBrownfieldSpec({
        files: Array.from({ length: 62 }, (_, i) => ({
          path: `src/route-${i}.ts`,
          content: "export const ok = true;",
        })),
      })
    ).toThrow(/60 files/i);
    expect(() =>
      reverseExtractBrownfieldSpec({
        files: [{ path: "src/huge.ts", content: "x".repeat(530 * 1024) }],
      })
    ).toThrow(/512 KB/i);

    const unprotected = reverseExtractBrownfieldSpec({
      files: [
        {
          path: "src/routes/transfer.ts",
          content: [
            "app.post('/api/funds/transfer', async (req, res) => {",
            "  await db.query('UPDATE accounts SET balance = balance - $1', [req.body.amount]);",
            "  res.json({ transferred: true });",
            "});",
          ].join("\n"),
        },
      ],
    });

    const categories = new Set(unprotected.spec.criteria.map((c) => c.category));
    expect(categories.has("happy_path")).toBe(true);
    expect(categories.has("negative_edge_case")).toBe(true);
    expect(categories.has("non_functional_guardrail")).toBe(true);
    expect(() => SpecIterationDocumentSchema.parse(unprotected.spec)).not.toThrow();
  });

  it("[TC-032] runs hybrid deterministic + rival-dialect adversarial spec red-teaming and applies 1-click hardening patches preserving Regression Shields", async () => {
    expect(selectRivalAdversaryDialect("anthropic-claude")).toBe("openai-gpt-reasoning");
    expect(selectRivalAdversaryDialect("openai-gpt-reasoning")).toBe("anthropic-claude");
    expect(selectRivalAdversaryDialect("google-gemini")).toBe("anthropic-claude");

    const imported = importExternalMarkdownSpec({
      markdown: [
        "# Wallet Payouts",
        "- Users submit a payout amount on `/wallet/payout` and funds are sent via Stripe.",
      ].join("\n"),
    });

    const baseSpec = SpecIterationDocumentSchema.parse({
      ...imported.spec,
      criteria: imported.spec.criteria.filter((c) => c.category === "happy_path"),
      testCases: imported.spec.testCases.slice(0, 1),
    });

    const mockRivalLlm: LlmProviderClient = {
      async generateStructured(req) {
        return req.schema.parse({
          exploits: [
            {
              storyId: baseSpec.features[0]!.stories[0]!.id,
              exploitClass: "concurrency_race",
              attackTitle: "Parallel Double-Click Payout Balance Drain",
              literalAgentCheatDiff:
                "Agent reads wallet balance in JS memory before calling Stripe without a SELECT ... FOR UPDATE row lock.",
              productionImpact:
                "Two concurrent POST /wallet/payout requests drain 2x the user's available balance.",
              proposedEarsTrigger:
                "concurrent payout requests arrive for the same wallet_id",
              proposedEarsResponse:
                "acquire a PostgreSQL SELECT ... FOR UPDATE lock on wallet_id and reject duplicate in-flight payouts with HTTP 409",
              proposedTestAssertion:
                "Fires two simultaneous POST /wallet/payout calls and asserts exactly one succeeds (200) and one returns 409.",
            },
          ],
        });
      },
    };

    const redTeam = await redTeamSpecAdversarially({
      spec: baseSpec,
      adversaryLlm: mockRivalLlm,
      adversaryModelId: "openai/gpt-5-mini",
    });

    expect(redTeam.architectDialectId).toBe("anthropic-claude");
    expect(redTeam.adversaryDialectId).toBe("openai-gpt-reasoning");
    expect(redTeam.evaluationMode).toBe("hybrid_cross_model");
    expect(redTeam.exploits.length).toBeGreaterThanOrEqual(2);
    expect(redTeam.loopholeImmunityScore).toBeLessThan(85);

    const hardened = applyRedTeamHardeningPatches(baseSpec, redTeam);
    expect(() => SpecIterationDocumentSchema.parse(hardened)).not.toThrow();
    expect(hardened.iterationNumber).toBe(baseSpec.iterationNumber + 1);
    expect(hardened.criteria.length).toBeGreaterThan(baseSpec.criteria.length);
    expect(
      hardened.delta?.testImpacts.some(
        (t) => t.testCaseId === "TC-001" && t.status === "regression_shield"
      )
    ).toBe(true);
  });
});
