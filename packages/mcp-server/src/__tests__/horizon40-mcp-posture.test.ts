import { describe, expect, it } from "vitest";
import { countDirectiveWords } from "@specprism/core";
import { dispatchStatelessMcpJsonRpc } from "../index.js";

describe("Horizon 40 — 3-Tool MCP Critique Posture Injection", () => {
  it("injects concise <150-word adversarial peer posture on initialize, prompts/get, and specprism_refract", async () => {
    const initRes = await dispatchStatelessMcpJsonRpc(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28" } },
      {
        actorUserId: "usr_1",
        critiquePosture: "adversarial",
        critiqueCustomRules: "Cap infra at $25/mo.",
      }
    );
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: {
        serverInfo: { version: string };
        _meta: { critiquePosture: { mode: string; directive: string } };
      };
    };
    expect(initJson.result.serverInfo.version).toBe("3.0.7");
    expect(initJson.result._meta.critiquePosture.mode).toBe("adversarial");
    expect(initJson.result._meta.critiquePosture.directive).toContain("$25/mo");
    expect(countDirectiveWords(initJson.result._meta.critiquePosture.directive)).toBeLessThan(150);

    const promptRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "prompts/get",
        params: { name: "refract_before_code", arguments: { ideaPrompt: "Build webhook relay" } },
      },
      { critiquePosture: "standard" }
    );
    expect(promptRes.status).toBe(200);
    const promptJson = (await promptRes.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    expect(promptJson.result.messages[0]?.content.text).toContain("STANDARD COLLABORATIVE");

    const refRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "specprism_refract",
          arguments: { ideaPrompt: "Build an API gateway with rate limiting", enableLlm: false },
        },
      },
      { critiquePosture: "adversarial", critiqueCustomRules: "Single Postgres DB only." }
    );
    const refJson = (await refRes.json()) as {
      result: {
        content: Array<{ text: string }>;
        structuredContent: { critiquePosture: { mode: string; directive: string } };
      };
    };
    expect(refJson.result.structuredContent.critiquePosture.mode).toBe("adversarial");
    expect(refJson.result.content[0]?.text).toContain("Single Postgres DB only.");
  });
});
