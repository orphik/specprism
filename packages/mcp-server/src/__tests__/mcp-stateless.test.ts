import { describe, expect, it } from "vitest";
import { parseInvariantsYaml } from "@specprism/core";
import {
  dispatchStatelessMcpJsonRpc,
  handleStatelessMcpRequest,
  V3_MCP_TOOL_NAMES,
} from "../index.js";

describe("@specprism/mcp-server v3 — 3-tool stateless MCP", () => {
  it("exposes strictly 3 v3 tools on tools/list and GET handshake", async () => {
    const getRes = await handleStatelessMcpRequest(new Request("https://spec-prism.app/mcp"));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { version: string; tools: string[] };
    expect(getJson.version).toBe("3.2.1");
    expect(getJson.tools).toEqual([...V3_MCP_TOOL_NAMES]);

    const listRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listJson.result.tools.map((t) => t.name);
    expect(names).toEqual([
      "specprism_refract",
      "specprism_gate",
      "specprism_lock_invariant",
    ]);
  });

  it("answers SSE GET with 405 so SDK clients do not reconnect in a loop", async () => {
    for (const accept of ["text/event-stream", "application/json, Text/Event-Stream"]) {
      const res = await handleStatelessMcpRequest(
        new Request("https://spec-prism.app/mcp", { headers: { Accept: accept } })
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    const jsonRes = await handleStatelessMcpRequest(
      new Request("https://spec-prism.app/mcp", { headers: { Accept: "application/json" } })
    );
    expect(jsonRes.status).toBe(200);

    // POST clients list both types in Accept and must still be served
    const postRes = await handleStatelessMcpRequest(
      new Request("https://spec-prism.app/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );
    expect(postRes.status).toBe(200);
  });

  it("rejects retired legacy v2 tools like specprism_board with 404 / -32601", async () => {
    const res = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "specprism_board", arguments: {} },
    });
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { code: number; message: string } };
    expect(json.error.code).toBe(-32601);
    expect(json.error.message).toContain("specprism_refract");
  });

  it("runs specprism_refract with Pre-Prompt Guardrails and emits parseable invariants YAML", async () => {
    const res = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "Build a Kalshi perps trading adapter with integer margin sizing.",
          projectName: "deltaveris-perps",
          guardrailPresets: ["integer_money_math", "sandbox_demo_first"],
          customGuardrails: ["Isolated margin only; reject Cross margin."],
          enableLlm: false,
        },
      },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      result: {
        structuredContent: {
          invariantsYaml: string;
          bootstrapCharter: string;
          critiquePosture: { mode: string };
        };
      };
    };
    expect(json.result.structuredContent.critiquePosture.mode).toBe("adversarial");
    expect(json.result.structuredContent.bootstrapCharter).toContain("Project Bootstrap Charter");
    const parsed = parseInvariantsYaml(json.result.structuredContent.invariantsYaml);
    expect(parsed.project).toBe("deltaveris-perps");
    expect(parsed.invariants.some((i) => i.rule.includes("Isolated margin only"))).toBe(true);
  });

  it("runs specprism_gate silently on clean PASS and blocks fake-test slop", async () => {
    const cleanDiff = [
      "diff --git a/src/hello.ts b/src/hello.ts",
      "--- a/src/hello.ts",
      "+++ b/src/hello.ts",
      "@@ -1,1 +1,2 @@",
      "+export const HELLO = 'world';",
    ].join("\n");

    const passRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "specprism_gate", arguments: { gitDiff: cleanDiff } },
    });
    expect(passRes.status).toBe(200);
    const passJson = (await passRes.json()) as {
      result: {
        content: Array<{ text: string }>;
        structuredContent: { report: { verdict: string; findings: unknown[] } };
      };
    };
    expect(passJson.result.structuredContent.report.verdict).toBe("PASS");
    expect(passJson.result.structuredContent.report.findings).toHaveLength(0);
    expect(passJson.result.content[0]?.text).toContain("SpecPrism Gate: PASS");

    const badDiff = [
      "diff --git a/src/pay.test.ts b/src/pay.test.ts",
      "--- a/src/pay.test.ts",
      "+++ b/src/pay.test.ts",
      "@@ -1,1 +1,2 @@",
      "+it.skip('broken auth test', () => { expect(true).toBe(true); });",
    ].join("\n");

    const blockRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "specprism_gate", arguments: { gitDiff: badDiff } },
    });
    const blockJson = (await blockRes.json()) as {
      result: { structuredContent: { report: { verdict: string } } };
    };
    expect(blockJson.result.structuredContent.report.verdict).toBe("BLOCK");
  });

  it("[TC-004] upserts sequential and explicit invariants via specprism_lock_invariant", async () => {
    const firstRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "specprism_lock_invariant",
        arguments: {
          project: "billing-api",
          category: "money_math",
          rule: "Compute invoice totals using integer cents only; never parseFloat.",
          forbid_patterns: ["\\bparseFloat\\s*\\("],
          require_negative_test: true,
        },
      },
    });
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as {
      result: {
        structuredContent: {
          invariant: { id: string };
          invariantsYaml: string;
          totalInvariants: number;
        };
      };
    };
    expect(firstJson.result.structuredContent.invariant.id).toBe("INV-001");
    expect(firstJson.result.structuredContent.totalInvariants).toBe(1);

    const secondRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "specprism_lock_invariant",
        arguments: {
          invariantsYaml: firstJson.result.structuredContent.invariantsYaml,
          category: "auth",
          rule: "Reject unauthenticated refunds with HTTP 401 before database writes.",
          require_negative_test: true,
        },
      },
    });
    const secondJson = (await secondRes.json()) as {
      result: {
        structuredContent: {
          invariant: { id: string };
          totalInvariants: number;
        };
      };
    };
    expect(secondJson.result.structuredContent.invariant.id).toBe("INV-002");
    expect(secondJson.result.structuredContent.totalInvariants).toBe(2);
  });

  it("enforces MCP input size caps, ReDoS rejection, and returns llmSkippedReason without resolveLlm", async () => {
    const oversizedDiff = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "specprism_gate", arguments: { gitDiff: "a".repeat(120_001) } },
    });
    expect(oversizedDiff.status).toBe(400);
    const diffErr = (await oversizedDiff.json()) as { error: { code: number } };
    expect(diffErr.error.code).toBe(-32602);

    const tooManyGuardrails = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "Build an API gateway with strict per-tenant rate limiting.",
          customGuardrails: Array.from({ length: 21 }, (_, i) => `Rule number ${i + 1} must hold.`),
        },
      },
    });
    expect(tooManyGuardrails.status).toBe(400);
    const guardErr = (await tooManyGuardrails.json()) as { error: { code: number } };
    expect(guardErr.error.code).toBe(-32602);

    const redosLock = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "specprism_lock_invariant",
        arguments: {
          project: "safe-app",
          category: "auth",
          rule: "Reject unsafe ReDoS forbid patterns.",
          forbid_patterns: ["(a+)+$"],
        },
      },
    });
    expect(redosLock.status).toBe(400);
    const redosErr = (await redosLock.json()) as { error: { code: number; message: string } };
    expect(redosErr.error.code).toBe(-32602);
    expect(redosErr.error.message).toMatch(/regex/i);

    const refractNoLlm = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "Build an API gateway with strict per-tenant rate limiting.",
          enableLlm: true,
        },
      },
    });
    expect(refractNoLlm.status).toBe(200);
    const refractJson = (await refractNoLlm.json()) as {
      result: { structuredContent: { llmUsed: boolean; llmSkippedReason?: string } };
    };
    expect(refractJson.result.structuredContent.llmUsed).toBe(false);
    expect(refractJson.result.structuredContent.llmSkippedReason).toContain("BYOK");

    const gateNoLlm = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "specprism_gate",
        arguments: {
          gitDiff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+export const A = 1;",
          enableLlm: true,
        },
      },
    });
    expect(gateNoLlm.status).toBe(200);
    const gateJson = (await gateNoLlm.json()) as {
      result: { structuredContent: { llmUsed: boolean; llmSkippedReason?: string } };
    };
    expect(gateJson.result.structuredContent.llmUsed).toBe(false);
    expect(gateJson.result.structuredContent.llmSkippedReason).toContain("BYOK");
  });

  it("normalizes verbose customGuardrails arrays >280 chars and includes Zod field paths on invalid MCP args", async () => {
    const verboseRule = `- ${"Reject unauthenticated mutations and stale webhook payloads across every API handler ".repeat(4).trim()}`;
    expect(verboseRule.length).toBeGreaterThan(280);

    const verboseRefract = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "Build a webhook replay debugger with HMAC signature validation.",
          customGuardrails: [verboseRule],
          enableLlm: false,
        },
      },
    });
    expect(verboseRefract.status).toBe(200);
    const verboseJson = (await verboseRefract.json()) as {
      result: {
        structuredContent: {
          result: { starterInvariants: Array<{ rule: string }> };
        };
      };
    };
    const matched = verboseJson.result.structuredContent.result.starterInvariants.find((inv) =>
      inv.rule.startsWith("Reject unauthenticated mutations")
    );
    expect(matched).toBeDefined();
    expect(matched!.rule.length).toBeLessThanOrEqual(280);

    const badArgResp = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "short",
          enableLlm: false,
        },
      },
    });
    expect(badArgResp.status).toBe(400);
    const badArgJson = (await badArgResp.json()) as { error: { code: number; message: string } };
    expect(badArgJson.error.code).toBe(-32602);
    expect(badArgJson.error.message).toMatch(/^ideaPrompt:/);

    const badArrayItemResp = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: {
        name: "specprism_refract",
        arguments: {
          ideaPrompt: "Build a webhook replay debugger with HMAC signature validation.",
          customGuardrails: ["x".repeat(1_001)],
          enableLlm: false,
        },
      },
    });
    expect(badArrayItemResp.status).toBe(400);
    const badArrayItemJson = (await badArrayItemResp.json()) as {
      error: { code: number; message: string };
    };
    expect(badArrayItemJson.error.code).toBe(-32602);
    expect(badArrayItemJson.error.message).toMatch(/^customGuardrails\[0\]:/);
  });
});
