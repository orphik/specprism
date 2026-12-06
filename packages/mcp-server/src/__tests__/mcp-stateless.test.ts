import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  gradeMcpServerCompliance,
  probeRemoteMcpServerSsrfSafe,
} from "@specprism/core";
import {
  handleStatelessMcpRequest,
  signMcpRequestState,
  verifyMcpRequestState,
} from "../index.js";

describe("@specprism/mcp-server 2026-07-28 compliance", () => {
  const secret = "unit-test-hmac-secret-key-32-chars!!";

  it("signs and verifies stateless MRTR requestState handles and detects tampering", () => {
    const signed = signMcpRequestState(
      {
        protocolVersion: "2026-07-28",
        projectId: "550e8400-e29b-41d4-a716-446655440000",
        iterationNumber: 1,
        pendingStage: "stage_1_triage",
        elicitationRound: 1,
        draftTriageHash: "sha256:1234",
        expiresAtEpochMs: Date.now() + 60_000,
      },
      secret
    );

    const verified = verifyMcpRequestState(signed, secret);
    expect(verified.elicitationRound).toBe(1);

    expect(() =>
      verifyMcpRequestState({ ...signed, elicitationRound: 2 }, secret)
    ).toThrow(/Invalid MCP requestState signature/);
  });

  it("rejects legacy Mcp-Session-Id headers and returns cacheable tools/list, resources/list, prompts/list, and skills/list", async () => {
    const legacyReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Mcp-Session-Id": "old-session-123" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const legacyRes = await handleStatelessMcpRequest(legacyReq);
    expect(legacyRes.status).toBe(400);

    for (const method of ["tools/list", "resources/list", "prompts/list", "skills/list"]) {
      const req = new Request("https://spec-prism.app/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Mcp-Method": method },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `req-${method}`,
          method,
          params: { _meta: { protocolVersion: "2026-07-28" } },
        }),
      });
      const res = await handleStatelessMcpRequest(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toContain("max-age=");
      const payload = (await res.json()) as {
        result: { cache: { ttlMs: number; cacheScope: string } };
      };
      expect(payload.result.cache.ttlMs).toBeGreaterThan(0);
    }
  });

  it("executes stateless 2-round MRTR Socratic elicitation without sticky session state and sets Cache-Control: no-store", async () => {
    // Round 1
    const round1Req = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Method": "tools/call" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "mrtr-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_triage_idea",
          arguments: {
            ideaPrompt: "Build an API webhook debugger with HMAC signature verification.",
          },
        },
      }),
    });
    const round1Res = await handleStatelessMcpRequest(round1Req, { signingSecret: secret });
    expect(round1Res.status).toBe(200);
    expect(round1Res.headers.get("Cache-Control")).toBe("no-store");

    const round1Json = (await round1Res.json()) as {
      result: {
        status: string;
        draftTriage: { questions: Array<{ id: string; options: Array<{ id: string }> }> };
        requestState: Record<string, unknown>;
      };
    };
    expect(round1Json.result.status).toBe("elicitation_required");
    expect(round1Json.result.draftTriage.questions.length).toBeGreaterThanOrEqual(3);

    // Round 2 (completely fresh stateless call using signed requestState)
    const round2Req = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Method": "tools/call" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "mrtr-2",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_triage_idea",
          arguments: {
            ideaPrompt: "Build an API webhook debugger with HMAC signature verification.",
            draftTriage: round1Json.result.draftTriage,
            requestState: round1Json.result.requestState,
            answers: round1Json.result.draftTriage.questions.map((q) => ({
              questionId: q.id,
              selectedOptionId: q.options[0]!.id,
            })),
          },
        },
      }),
    });
    const round2Res = await handleStatelessMcpRequest(round2Req, { signingSecret: secret });
    expect(round2Res.status).toBe(200);
    expect(round2Res.headers.get("Cache-Control")).toBe("no-store");
    const round2Json = (await round2Res.json()) as {
      result: { status: string; lockedAssumptions: Array<{ id: string }> };
    };
    expect(round2Json.result.status).toBe("triage_locked");
    expect(round2Json.result.lockedAssumptions.length).toBeGreaterThanOrEqual(3);
  });

  it("compiles 9-family dialects (xai-grok) and exports issue tracker backlogs via stateless MCP tools", async () => {
    const sampleSpec = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../../../specprism/spec.json"), "utf8")
    );

    const compileReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "dialect-grok",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_compile_dialect",
          arguments: { spec: sampleSpec, dialectId: "xai-grok" },
        },
      }),
    });
    const compileRes = await handleStatelessMcpRequest(compileReq, { signingSecret: secret });
    expect(compileRes.status).toBe(200);
    const compileJson = (await compileRes.json()) as {
      result: { dialectId: string; prompt: string };
    };
    expect(compileJson.result.dialectId).toBe("xai-grok");
    expect(compileJson.result.prompt).toContain("Engineering Contract:");

    const issuesReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "export-issues",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_export_issues",
          arguments: { spec: sampleSpec },
        },
      }),
    });
    const issuesRes = await handleStatelessMcpRequest(issuesReq, { signingSecret: secret });
    expect(issuesRes.status).toBe(200);
    const issuesJson = (await issuesRes.json()) as {
      result: { tickets: Array<{ storyId: string }>; ghCliScript: string };
    };
    expect(issuesJson.result.tickets.length).toBeGreaterThanOrEqual(3);
    expect(issuesJson.result.ghCliScript).toContain("gh issue create");

    const uatReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "ingest-uat",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_ingest_uat",
          arguments: {
            spec: sampleSpec,
            report: {
              results: sampleSpec.testCases.map((tc: { id: string }, i: number) => ({
                testCaseId: tc.id,
                status: i === 0 ? "failed" : "passed",
                failureMessage: i === 0 ? "Expected orphan rejection" : undefined,
              })),
            },
            dialectId: "anthropic-claude",
          },
        },
      }),
    });
    const uatRes = await handleStatelessMcpRequest(uatReq, { signingSecret: secret });
    expect(uatRes.status).toBe(200);
    const uatJson = (await uatRes.json()) as {
      result: {
        uatRun: { releaseReady: boolean; failingReqIds: string[] };
        repairPrompt: string;
      };
    };
    expect(uatJson.result.uatRun.releaseReady).toBe(false);
    expect(uatJson.result.uatRun.failingReqIds).toContain("REQ-001");
    expect(uatJson.result.repairPrompt).toContain("<failing_acceptance_criteria>");

    const verifyReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "verify-trace-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_verify_traceability",
          arguments: { spec: sampleSpec },
        },
      }),
    });
    const verifyRes = await handleStatelessMcpRequest(verifyReq, { signingSecret: secret });
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as { result: { audit: { valid: boolean } } };
    expect(verifyJson.result.audit.valid).toBe(true);

    const deltaReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "compute-delta-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_compute_delta",
          arguments: { baseSpec: sampleSpec, targetSpec: sampleSpec, changePrompt: "No-op check" },
        },
      }),
    });
    const deltaRes = await handleStatelessMcpRequest(deltaReq, { signingSecret: secret });
    expect(deltaRes.status).toBe(200);
  });

  it("exposes specprism_push_surface and persists normalized .specprism/surface.json onto a cloud projectId", async () => {
    const persisted: Array<{ projectId: string; codeFileCount: number }> = [];
    const listReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "list-7", method: "tools/list" }),
    });
    const listRes = await handleStatelessMcpRequest(listReq, { signingSecret: secret });
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((t) => t.name)).toContain("specprism_push_surface");

    const pushReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "push-surface-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_push_surface",
          arguments: {
            projectId: "550e8400-e29b-41d4-a716-446655440000",
            surface: {
              mode: "brownfield",
              packageManager: "pnpm",
              frameworks: ["nextjs"],
              orms: ["drizzle"],
              testRunners: ["vitest"],
              codeFileCount: 84,
              samplePaths: ["packages/core/src/index.ts", "src/app/page.tsx"],
            },
          },
        },
      }),
    });
    const pushRes = await handleStatelessMcpRequest(pushReq, {
      signingSecret: secret,
      async persistRepoSurface(projectId, surface) {
        persisted.push({ projectId, codeFileCount: surface.codeFileCount });
      },
    });
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as {
      result: { status: string; repoSurface: { source: string; orms: string[] } };
    };
    expect(pushJson.result.status).toBe("surface_synced");
    expect(pushJson.result.repoSurface.source).toBe("mcp_push");
    expect(pushJson.result.repoSurface.orms).toContain("drizzle");
    expect(persisted).toEqual([
      { projectId: "550e8400-e29b-41d4-a716-446655440000", codeFileCount: 84 },
    ]);
  });

  it("[TC-022] negotiates legacy/current MCP SDK protocolVersion on initialize, handles notifications/initialized silently, answers ping, and exposes TDQS annotations", async () => {
    // 1. Legacy/current MCP SDK initialize (e.g. mcp-proxy / @modelcontextprotocol/client)
    const initReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "mcp-proxy", version: "6.9.0" },
        },
      }),
    });
    const initRes = await handleStatelessMcpRequest(initReq, { signingSecret: secret });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(initJson.result.protocolVersion).toBe("2025-03-26");
    expect(initJson.result.serverInfo.name).toBe("specprism-mcp");

    // 2. Stateless 2026-07-28 server/discover still defaults to 2026-07-28
    const discoverReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "disc-1", method: "server/discover" }),
    });
    const discoverRes = await handleStatelessMcpRequest(discoverReq, { signingSecret: secret });
    const discoverJson = (await discoverRes.json()) as { result: { protocolVersion: string } };
    expect(discoverJson.result.protocolVersion).toBe("2026-07-28");

    // 3. JSON-RPC notification (notifications/initialized without id) returns 202 Accepted
    const notifReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    const notifRes = await handleStatelessMcpRequest(notifReq, { signingSecret: secret });
    expect(notifRes.status).toBe(202);

    // 4. Health ping returns {}
    const pingReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    const pingRes = await handleStatelessMcpRequest(pingReq, { signingSecret: secret });
    expect(pingRes.status).toBe(200);
    const pingJson = (await pingRes.json()) as { result: Record<string, unknown> };
    expect(pingJson.result).toEqual({});

    // 5. All 7 tools include explicit MCP annotations for Glama TDQS
    const toolsReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    const toolsRes = await handleStatelessMcpRequest(toolsReq, { signingSecret: secret });
    const toolsJson = (await toolsRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      };
    };
    expect(toolsJson.result.tools).toHaveLength(12);
    for (const tool of toolsJson.result.tools) {
      expect(tool.annotations).toBeDefined();
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
    }
  });

  it("executes specprism_audit_diff and specprism_import_spec over stateless MCP", async () => {
    const sampleSpec = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../../../specprism/spec.json"), "utf8")
    );

    const diffReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "audit-diff-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_audit_diff",
          arguments: {
            spec: sampleSpec,
            gitDiff: [
              "diff --git a/packages/core/src/__tests__/schemas.test.ts b/packages/core/src/__tests__/schemas.test.ts",
              "--- a/packages/core/src/__tests__/schemas.test.ts",
              "+++ b/packages/core/src/__tests__/schemas.test.ts",
              "@@ -1,2 +1,2 @@",
              "-expect(() => parse(x)).toThrow();",
              "+expect(true).toBe(true);",
            ].join("\n"),
          },
        },
      }),
    });
    const diffRes = await handleStatelessMcpRequest(diffReq, { signingSecret: secret });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as {
      result: { audit: { pass: boolean; contractHonestyScore: number } };
    };
    expect(diffJson.result.audit.pass).toBe(false);
    expect(diffJson.result.audit.contractHonestyScore).toBeLessThan(80);

    const importReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "import-spec-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_import_spec",
          arguments: {
            markdown: [
              "# Change: API Key Scopes",
              "## ADDED Requirements",
              "### Requirement: Scoped API Keys",
              "The Token Service SHALL restrict read-only API keys from mutating billing endpoints.",
              "#### Scenario: Read-only key calls billing mutation",
              "- **WHEN** a read-only key sends POST /api/billing",
              "- **THEN** the server returns HTTP 403",
            ].join("\n"),
          },
        },
      }),
    });
    const importRes = await handleStatelessMcpRequest(importReq, { signingSecret: secret });
    expect(importRes.status).toBe(200);
    const importJson = (await importRes.json()) as {
      result: { detectedFormat: string; postImportImmunityScore: number; spec: { criteria: unknown[] } };
    };
    expect(importJson.result.detectedFormat).toBe("openspec");
    expect(importJson.result.postImportImmunityScore).toBeGreaterThanOrEqual(85);
    expect(importJson.result.spec.criteria.length).toBeGreaterThanOrEqual(2);
  });

  it("[TC-029] blocks SSRF targets in probeRemoteMcpServerSsrfSafe with zero egress and enforces >=95/100 Grade-A self-audit on SpecPrism's own MCP server", async () => {
    const spyFetch = vi.fn();
    const blockedUrls = [
      "http://spec-prism.app/mcp",
      "https://localhost:3000/mcp",
      "https://127.0.0.1/mcp",
      "https://10.0.0.12/mcp",
      "https://172.16.5.4/mcp",
      "https://192.168.1.10/mcp",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/mcp",
      "https://user:pass@spec-prism.app/mcp",
    ];

    for (const badUrl of blockedUrls) {
      await expect(
        probeRemoteMcpServerSsrfSafe(badUrl, {
          fetchImpl: spyFetch as unknown as typeof fetch,
        })
      ).rejects.toThrow(/HTTPS|SSRF|private|localhost|IP|credentials/i);
    }
    expect(spyFetch).not.toHaveBeenCalled();

    // Oversized >512 KB response rejection
    await expect(
      probeRemoteMcpServerSsrfSafe("https://huge-mcp.example.com/mcp", {
        fetchImpl: (async () =>
          new Response("x".repeat(550 * 1024), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch,
      })
    ).rejects.toThrow(/512 KB/i);

    // Self-audit our own @specprism/mcp-server + packages/public-skill/server.json!
    const serverJsonRaw = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../public-skill/server.json"),
        "utf8"
      )
    ) as Record<string, unknown>;

    const snapshot = await probeRemoteMcpServerSsrfSafe("https://spec-prism.app/mcp", {
      serverJson: serverJsonRaw,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(String(input), init);
        return handleStatelessMcpRequest(req, { signingSecret: secret });
      }) as unknown as typeof fetch,
    });

    const selfGrade = gradeMcpServerCompliance(snapshot);
    expect(selfGrade.toolCount).toBe(12);
    expect(selfGrade.overallScore).toBeGreaterThanOrEqual(95);
    expect(["A+", "A"]).toContain(selfGrade.letterGrade);

    // Verify Tool #12 (specprism_board) works both standalone and via injected executeBoardAction
    const boardReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "board-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_board",
          arguments: { action: "list_cards", workspaceSlug: "brainfreeze" },
        },
      }),
    });
    const standaloneBoardRes = await handleStatelessMcpRequest(boardReq, { signingSecret: secret });
    expect(standaloneBoardRes.status).toBe(200);
    const standaloneJson = (await standaloneBoardRes.json()) as { result: { mode: string } };
    expect(standaloneJson.result.mode).toBe("local_standalone");

    const injectedBoardRes = await handleStatelessMcpRequest(
      new Request("https://spec-prism.app/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "board-2",
          method: "tools/call",
          params: {
            _meta: { protocolVersion: "2026-07-28" },
            name: "specprism_board",
            arguments: { action: "claim_card", workspaceSlug: "brainfreeze", cardCode: "US-001" },
          },
        }),
      }),
      {
        signingSecret: secret,
        async executeBoardAction(input) {
          return { claimed: input.cardCode, workspaceSlug: input.workspaceSlug };
        },
      }
    );
    expect(injectedBoardRes.status).toBe(200);
    const injectedJson = (await injectedBoardRes.json()) as { result: { claimed: string } };
    expect(injectedJson.result.claimed).toBe("US-001");
  });

  it("[TC-033] executes specprism_reverse_spec and specprism_redteam_spec over stateless MCP with deterministic fallback when rival LLM fails", async () => {
    const revReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rev-spec-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_reverse_spec",
          arguments: {
            projectTitle: "Legacy Checkout API",
            files: [
              {
                path: "src/app/api/checkout/route.ts",
                content:
                  "export async function POST(req: Request) { const b = await req.json(); return Response.json({ id: b.id }); }",
              },
            ],
          },
        },
      }),
    });
    const revRes = await handleStatelessMcpRequest(revReq, { signingSecret: secret });
    expect(revRes.status).toBe(200);
    const revJson = (await revRes.json()) as {
      result: {
        extractedEndpoints: string[];
        uncoveredGaps: unknown[];
        spec: Record<string, unknown>;
      };
    };
    expect(revJson.result.extractedEndpoints).toContain("POST /api/checkout");
    expect(revJson.result.uncoveredGaps.length).toBeGreaterThanOrEqual(1);

    // Invoke specprism_redteam_spec with a failing rival LLM callback -> must fall back deterministically!
    const rtReq = new Request("https://spec-prism.app/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rt-spec-1",
        method: "tools/call",
        params: {
          _meta: { protocolVersion: "2026-07-28" },
          name: "specprism_redteam_spec",
          arguments: {
            spec: revJson.result.spec,
            applyHardeningPatches: true,
          },
        },
      }),
    });
    const rtRes = await handleStatelessMcpRequest(rtReq, {
      signingSecret: secret,
      async runRedTeamAdversary() {
        throw new Error("Upstream HTTP 429 rate limited");
      },
    });
    expect(rtRes.status).toBe(200);
    const rtJson = (await rtRes.json()) as {
      result: {
        report: {
          evaluationMode: string;
          loopholeImmunityScore: number;
          exploits: Array<{ proposedEarsPatch: string }>;
        };
        hardenedSpec?: { iterationNumber: number };
      };
    };
    expect(rtJson.result.report.evaluationMode).toBe("deterministic");
    expect(rtJson.result.report.loopholeImmunityScore).toBeGreaterThanOrEqual(0);
    for (const ex of rtJson.result.report.exploits) {
      expect(ex.proposedEarsPatch).toContain("SHALL");
    }
    expect(rtJson.result.hardenedSpec).toBeDefined();
  });
});
