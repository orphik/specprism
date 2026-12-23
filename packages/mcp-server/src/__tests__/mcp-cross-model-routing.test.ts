import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { LlmProviderClient } from "@specprism/core";
import {
  dispatchStatelessMcpJsonRpc,
  handleStatelessMcpRequest,
  type McpLlmResolveRequest,
  runStdioMcpServer,
  V3_MCP_TOOL_NAMES,
} from "../index.js";

const CLEAN_DIFF = [
  "diff --git a/src/orders/price.ts b/src/orders/price.ts",
  "--- a/src/orders/price.ts",
  "+++ b/src/orders/price.ts",
  "@@ -1,1 +1,3 @@",
  "+export function toCents(dollars: number): number {",
  "+  return Math.round(dollars * 100);",
  "+}",
].join("\n");

function createStubLlm(modelId: string, onInvoke: () => void): LlmProviderClient {
  return {
    modelId,
    async generateStructured<T>(params: { schema: { parse: (v: unknown) => T } }): Promise<T> {
      onInvoke();
      return params.schema.parse({
        findings: [
          {
            id: "L3-1",
            layer: 3,
            severity: "warn",
            category: "state_concurrency_or_math_bug",
            file: "src/orders/price.ts",
            line: 2,
            evidence: "Floating-point multiplication dollars * 100 can drift for binary fractions.",
            failureScenario: "Values like 1.005 round inconsistently under IEEE-754 floats.",
            minimalFix: "Accept integer minor units directly at API boundary.",
          },
        ],
        comprehensionBrief: {
          riskiestChanges: ["src/orders/price.ts:2 — float-to-cents conversion"],
          verifyQuestions: ["Are all upstream callers passing validated decimals?"],
        },
      });
    },
  };
}

class CrossFamilyUnavailableTestError extends Error {
  readonly code = "CROSS_FAMILY_UNAVAILABLE";
  constructor(message: string) {
    super(message);
  }
}

describe("@specprism/mcp-server — Cross-Model Reviewer Routing (HTTP & stdio)", () => {
  it("keeps strictly 3 MCP tools and advertises optional authorModel & differentFamilyOnly on specprism_gate", async () => {
    const listRes = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: {
            properties?: Record<string, { type?: string; default?: unknown }>;
          };
        }>;
      };
    };

    expect(listJson.result.tools.map((t) => t.name)).toEqual([...V3_MCP_TOOL_NAMES]);
    expect(listJson.result.tools).toHaveLength(3);

    const gateTool = listJson.result.tools.find((t) => t.name === "specprism_gate");
    expect(gateTool?.inputSchema.properties?.authorModel?.type).toBe("string");
    expect(gateTool?.inputSchema.properties?.differentFamilyOnly?.type).toBe("boolean");
    expect(gateTool?.inputSchema.properties?.differentFamilyOnly?.default).toBe(false);
  });

  it("selects a cross-family reviewer and sets reviewerModel + crossFamilyVerified=true", async () => {
    const seenRequests: Array<McpLlmResolveRequest | undefined> = [];
    let llmCalls = 0;

    const res = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "anthropic/claude-sonnet-4.5",
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async (req) => {
          seenRequests.push(req);
          return {
            modelId: "openai/gpt-4.1",
            llm: createStubLlm("gpt-4.1", () => {
              llmCalls += 1;
            }),
          };
        },
      }
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
          report: { verdict: string; findings: Array<{ layer: number }> };
        };
      };
    };

    expect(seenRequests).toEqual([
      {
        tool: "specprism_gate",
        authorModel: "anthropic/claude-sonnet-4.5",
        authorFamily: "anthropic",
        differentFamilyOnly: true,
      },
    ]);
    expect(llmCalls).toBe(1);
    expect(body.result.structuredContent.llmUsed).toBe(true);
    expect(body.result.structuredContent.reviewerModel).toBe("openai/gpt-4.1");
    expect(body.result.structuredContent.crossFamilyVerified).toBe(true);
    expect(body.result.structuredContent.llmSkippedReason).toBeUndefined();
    expect(body.result.structuredContent.report.findings.some((f) => f.layer === 3)).toBe(true);
  });

  it("rejects same-family reviewer when differentFamilyOnly=true and falls back deterministically with explicit llmSkippedReason", async () => {
    let llmCalls = 0;

    // Case A: resolver ignores hint and returns a same-family Anthropic client (defense-in-depth rejection)
    const sameFamilyRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "claude-opus-4-6",
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async () =>
          createStubLlm("anthropic/claude-haiku-4.5", () => {
            llmCalls += 1;
          }),
      }
    );

    expect(sameFamilyRes.status).toBe(200);
    const sameJson = (await sameFamilyRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
          report: { verdict: string; findings: unknown[] };
        };
      };
    };
    expect(llmCalls).toBe(0);
    expect(sameJson.result.structuredContent.llmUsed).toBe(false);
    expect(sameJson.result.structuredContent.reviewerModel).toBeNull();
    expect(sameJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(sameJson.result.structuredContent.llmSkippedReason).toContain("same vendor family");
    expect(sameJson.result.structuredContent.llmSkippedReason).toContain("anthropic");
    expect(sameJson.result.structuredContent.report.verdict).toBe("PASS");

    // Case B: resolver explicitly reports CROSS_FAMILY_UNAVAILABLE
    const unavailableRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "x-ai/grok-4",
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async () => {
          throw new CrossFamilyUnavailableTestError(
            "Cross-family review requested (differentFamilyOnly=true), but no configured BYOK model from a different vendor family than 'xai' is available."
          );
        },
      }
    );

    expect(unavailableRes.status).toBe(200);
    const unavailableJson = (await unavailableRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(unavailableJson.result.structuredContent.llmUsed).toBe(false);
    expect(unavailableJson.result.structuredContent.reviewerModel).toBeNull();
    expect(unavailableJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(unavailableJson.result.structuredContent.llmSkippedReason).toContain("xai");
    expect(unavailableJson.result.structuredContent.llmSkippedReason).not.toContain(
      "BYOK key required"
    );

    // Case C: differentFamilyOnly=false (default) allows same-family review with crossFamilyVerified=false
    const defaultModeRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "anthropic/claude-opus-4-6",
          },
        },
      },
      {
        resolveLlm: async () =>
          createStubLlm("anthropic/claude-haiku-4.5", () => {
            llmCalls += 1;
          }),
      }
    );
    expect(defaultModeRes.status).toBe(200);
    const defaultJson = (await defaultModeRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(llmCalls).toBe(1);
    expect(defaultJson.result.structuredContent.llmUsed).toBe(true);
    expect(defaultJson.result.structuredContent.reviewerModel).toBe("anthropic/claude-haiku-4.5");
    expect(defaultJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(defaultJson.result.structuredContent.llmSkippedReason).toBeUndefined();
  });

  it("handles unknown, missing, and unidentifiable reviewer models safely and rejects invalid MCP arg types", async () => {
    let resolveCalls = 0;
    let llmCalls = 0;

    // 1. Unknown authorModel + differentFamilyOnly=true -> fail closed without calling resolveLlm
    const unknownAuthorRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "acme-internal/mystery-7b",
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async () => {
          resolveCalls += 1;
          return createStubLlm("google/gemini-2.5-flash", () => {
            llmCalls += 1;
          });
        },
      }
    );
    expect(unknownAuthorRes.status).toBe(200);
    const unknownAuthorJson = (await unknownAuthorRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(resolveCalls).toBe(0);
    expect(llmCalls).toBe(0);
    expect(unknownAuthorJson.result.structuredContent.llmUsed).toBe(false);
    expect(unknownAuthorJson.result.structuredContent.reviewerModel).toBeNull();
    expect(unknownAuthorJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(unknownAuthorJson.result.structuredContent.llmSkippedReason).toContain(
      "could not be mapped to a known vendor family"
    );

    // 2. Missing authorModel + differentFamilyOnly=true -> fail closed without calling resolveLlm
    const missingAuthorRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async () => {
          resolveCalls += 1;
          return createStubLlm("google/gemini-2.5-flash", () => {
            llmCalls += 1;
          });
        },
      }
    );
    expect(missingAuthorRes.status).toBe(200);
    const missingAuthorJson = (await missingAuthorRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(resolveCalls).toBe(0);
    expect(missingAuthorJson.result.structuredContent.llmUsed).toBe(false);
    expect(missingAuthorJson.result.structuredContent.reviewerModel).toBeNull();
    expect(missingAuthorJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(missingAuthorJson.result.structuredContent.llmSkippedReason).toContain(
      "authorModel was not provided"
    );

    // 3. Unknown authorModel + differentFamilyOnly=false -> runs LLM normally with crossFamilyVerified=false
    const unknownAllowedRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "acme-internal/mystery-7b",
            differentFamilyOnly: false,
          },
        },
      },
      {
        resolveLlm: async () => {
          resolveCalls += 1;
          return createStubLlm("google/gemini-2.5-flash", () => {
            llmCalls += 1;
          });
        },
      }
    );
    expect(unknownAllowedRes.status).toBe(200);
    const unknownAllowedJson = (await unknownAllowedRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(resolveCalls).toBe(1);
    expect(llmCalls).toBe(1);
    expect(unknownAllowedJson.result.structuredContent.llmUsed).toBe(true);
    expect(unknownAllowedJson.result.structuredContent.reviewerModel).toBe(
      "google/gemini-2.5-flash"
    );
    expect(unknownAllowedJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(unknownAllowedJson.result.structuredContent.llmSkippedReason).toBeUndefined();

    // 4. Known authorModel + unidentifiable reviewer model + differentFamilyOnly=true -> fail closed
    const unknownReviewerRes = await dispatchStatelessMcpJsonRpc(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "anthropic/claude-sonnet-4.5",
            differentFamilyOnly: true,
          },
        },
      },
      {
        resolveLlm: async () =>
          createStubLlm("custom-proxy/unlabeled-model", () => {
            llmCalls += 1;
          }),
      }
    );
    expect(unknownReviewerRes.status).toBe(200);
    const unknownReviewerJson = (await unknownReviewerRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
          llmSkippedReason?: string;
        };
      };
    };
    expect(llmCalls).toBe(1); // unchanged — unidentifiable reviewer was NOT invoked
    expect(unknownReviewerJson.result.structuredContent.llmUsed).toBe(false);
    expect(unknownReviewerJson.result.structuredContent.reviewerModel).toBeNull();
    expect(unknownReviewerJson.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(unknownReviewerJson.result.structuredContent.llmSkippedReason).toContain(
      "could not be verified as a different vendor family"
    );

    // 5. Negative Zod validation for oversized authorModel and non-boolean differentFamilyOnly
    const longAuthor = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "specprism_gate",
        arguments: {
          gitDiff: CLEAN_DIFF,
          authorModel: "a".repeat(161),
        },
      },
    });
    expect(longAuthor.status).toBe(400);
    const longAuthorErr = (await longAuthor.json()) as { error: { code: number; message: string } };
    expect(longAuthorErr.error.code).toBe(-32602);
    expect(longAuthorErr.error.message).toMatch(/^authorModel:/);

    const badFlag = await dispatchStatelessMcpJsonRpc({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "specprism_gate",
        arguments: {
          gitDiff: CLEAN_DIFF,
          differentFamilyOnly: "yes",
        },
      },
    });
    expect(badFlag.status).toBe(400);
    const badFlagErr = (await badFlag.json()) as { error: { code: number; message: string } };
    expect(badFlagErr.error.code).toBe(-32602);
    expect(badFlagErr.error.message).toMatch(/^differentFamilyOnly:/);
  });

  it("supports cross-family routing identically across stateless Streamable HTTP and local stdio dispatch", async () => {
    let httpLlmCalls = 0;
    const httpCrossRes = await handleStatelessMcpRequest(
      new Request("https://spec-prism.app/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "http-cross",
          method: "tools/call",
          params: {
            name: "specprism_gate",
            arguments: {
              gitDiff: CLEAN_DIFF,
              enableLlm: true,
              authorModel: "google/gemini-2.5-pro",
              differentFamilyOnly: true,
            },
          },
        }),
      }),
      {
        resolveLlm: async (req) => {
          const picked =
            req?.differentFamilyOnly && req.authorFamily === "google"
              ? "deepseek/deepseek-reasoner"
              : "google/gemini-2.5-flash";
          return {
            modelId: picked,
            llm: createStubLlm(picked, () => {
              httpLlmCalls += 1;
            }),
          };
        },
      }
    );

    expect(httpCrossRes.status).toBe(200);
    expect(httpCrossRes.headers.get("cache-control")).toBe("no-store");
    const httpJson = (await httpCrossRes.json()) as {
      result: {
        structuredContent: {
          llmUsed: boolean;
          reviewerModel: string | null;
          crossFamilyVerified: boolean;
        };
      };
    };
    expect(httpLlmCalls).toBe(1);
    expect(httpJson.result.structuredContent.llmUsed).toBe(true);
    expect(httpJson.result.structuredContent.reviewerModel).toBe("deepseek/deepseek-reasoner");
    expect(httpJson.result.structuredContent.crossFamilyVerified).toBe(true);

    // Local stdio dispatch via runStdioMcpServer over real PassThrough streams
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));

    let stdioLlmCalls = 0;
    const serverDone = runStdioMcpServer({
      input: stdin,
      output: stdout,
      resolveLlm: async (req) => {
        if (req?.tool === "specprism_gate" && req.differentFamilyOnly && req.authorFamily === "openai") {
          return {
            modelId: "anthropic/claude-sonnet-4.5",
            llm: createStubLlm("claude-sonnet-4-5", () => {
              stdioLlmCalls += 1;
            }),
          };
        }
        return {
          modelId: "openai/gpt-4.1",
          llm: createStubLlm("gpt-4.1", () => {
            stdioLlmCalls += 1;
          }),
        };
      },
    });

    const frames = [
      // 1. Cross-family success over stdio
      JSON.stringify({
        jsonrpc: "2.0",
        id: "stdio-cross",
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "openai/o3",
            differentFamilyOnly: true,
          },
        },
      }),
      // 2. Same-family skip over stdio (resolver returns openai/gpt-4.1 for openai author when author is gpt-4.1? No: test anthropic -> openai -> OK; test unknown author -> skip)
      JSON.stringify({
        jsonrpc: "2.0",
        id: "stdio-unknown",
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "mystery/local-model",
            differentFamilyOnly: true,
          },
        },
      }),
      // 3. Deterministic enableLlm=false over stdio returns reviewerModel=null, crossFamilyVerified=false
      JSON.stringify({
        jsonrpc: "2.0",
        id: "stdio-deterministic",
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: false,
            authorModel: "openai/o3",
          },
        },
      }),
      // 4. Malformed JSON line yields JSON-RPC -32700 Parse error without crashing stdio loop
      "{not-json",
    ];

    stdin.end(`${frames.join("\n")}\n`);
    await serverDone;

    const lines = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as {
        id: string | null;
        result?: {
          structuredContent?: {
            llmUsed: boolean;
            reviewerModel: string | null;
            crossFamilyVerified: boolean;
            llmSkippedReason?: string;
          };
        };
        error?: { code: number; message: string };
      });

    expect(lines).toHaveLength(4);
    expect(stdioLlmCalls).toBe(1);

    expect(lines[0]?.id).toBe("stdio-cross");
    expect(lines[0]?.result?.structuredContent).toMatchObject({
      llmUsed: true,
      reviewerModel: "anthropic/claude-sonnet-4.5",
      crossFamilyVerified: true,
    });

    expect(lines[1]?.id).toBe("stdio-unknown");
    expect(lines[1]?.result?.structuredContent).toMatchObject({
      llmUsed: false,
      reviewerModel: null,
      crossFamilyVerified: false,
    });
    expect(lines[1]?.result?.structuredContent?.llmSkippedReason).toContain(
      "could not be mapped to a known vendor family"
    );

    expect(lines[2]?.id).toBe("stdio-deterministic");
    expect(lines[2]?.result?.structuredContent).toMatchObject({
      llmUsed: false,
      reviewerModel: null,
      crossFamilyVerified: false,
    });
    expect(lines[2]?.result?.structuredContent?.llmSkippedReason).toBeUndefined();

    expect(lines[3]?.error?.code).toBe(-32700);
  });

  it("enforces same-family skip over local stdio when resolver only provides same-family client", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: Buffer[] = [];
    stdout.on("data", (chunk: Buffer) => chunks.push(chunk));

    let calls = 0;
    const done = runStdioMcpServer({
      input: stdin,
      output: stdout,
      resolveLlm: async () =>
        createStubLlm("google/gemini-2.5-flash", () => {
          calls += 1;
        }),
    });

    stdin.end(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: "stdio-same-family",
        method: "tools/call",
        params: {
          name: "specprism_gate",
          arguments: {
            gitDiff: CLEAN_DIFF,
            enableLlm: true,
            authorModel: "gemini-2.5-pro",
            differentFamilyOnly: true,
          },
        },
      })}\n`
    );
    await done;

    const [reply] = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as {
        id: string;
        result: {
          structuredContent: {
            llmUsed: boolean;
            reviewerModel: string | null;
            crossFamilyVerified: boolean;
            llmSkippedReason?: string;
          };
        };
      });

    expect(calls).toBe(0);
    expect(reply?.id).toBe("stdio-same-family");
    expect(reply?.result.structuredContent.llmUsed).toBe(false);
    expect(reply?.result.structuredContent.reviewerModel).toBeNull();
    expect(reply?.result.structuredContent.crossFamilyVerified).toBe(false);
    expect(reply?.result.structuredContent.llmSkippedReason).toContain("google");
  });
});
