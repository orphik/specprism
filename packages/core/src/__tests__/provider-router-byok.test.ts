import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLlmProviderClient } from "../llm/provider-router.js";

const DemoSchema = z.object({
  verdict: z.string(),
});

describe("BYOK Provider Router — Sanitized Errors & Multi-Key Automatic Failover", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sanitizes raw Google Gemini JSON errors into clean human-readable messages when no fallback exists", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 402,
            message: "Your prepayment credits are depleted. Visit https://ai.studio/projects.",
            status: "RESOURCE_EXHAUSTED",
          },
        }),
        { status: 402, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = createLlmProviderClient({
      provider: "google",
      modelId: "gemini-2.5-pro",
      apiKey: "AQ.Ab8testkey",
    });

    await expect(
      client.generateStructured({
        schemaName: "DemoSchema",
        schema: DemoSchema,
        systemPrompt: "Return JSON",
        userPrompt: "Test",
        jsonStructureHint: '{"verdict":"ok"}',
      })
    ).rejects.toThrow(
      "Model provider (google) returned HTTP 402: Your prepayment credits are depleted. Visit https://ai.studio/projects."
    );
  });

  it("automatically fails over from an exhausted direct Google key (HTTP 402) to the user's OpenRouter BYOK key", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 402,
              message: "Your prepayment credits are depleted.",
              status: "RESOURCE_EXHAUSTED",
            },
          }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"verdict":"failover_succeeded"}' } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const client = createLlmProviderClient({
      provider: "google",
      modelId: "gemini-2.5-pro",
      apiKey: "AQ.Ab8depleted",
      fallback: {
        provider: "openrouter",
        modelId: "google/gemini-2.5-pro",
        apiKey: "sk-or-v1-funded",
        appUrl: "https://spec-prism.app",
      },
    });

    const result = await client.generateStructured({
      schemaName: "DemoSchema",
      schema: DemoSchema,
      systemPrompt: "Return JSON",
      userPrompt: "Test failover",
      jsonStructureHint: '{"verdict":"string"}',
    });

    expect(result.verdict).toBe("failover_succeeded");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("generativelanguage.googleapis.com");
    expect(String(fetchSpy.mock.calls[1]![0])).toContain("openrouter.ai/api/v1/chat/completions");
  });

  it("handles concurrent parallel batch failover cleanly when multiple story workers hit HTTP 402 simultaneously", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({ error: { code: 402, message: "Prepayment credits depleted." } }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"verdict":"parallel_ok"}' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const client = createLlmProviderClient({
      provider: "google",
      modelId: "gemini-2.5-pro",
      apiKey: "AQ.Ab8depleted",
      fallback: {
        provider: "openrouter",
        modelId: "google/gemini-2.5-pro",
        apiKey: "sk-or-v1-funded",
      },
    });

    const parallelResults = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        client.generateStructured({
          schemaName: "DemoSchema",
          schema: DemoSchema,
          systemPrompt: "Return JSON",
          userPrompt: `Batch ${idx}`,
          jsonStructureHint: '{"verdict":"string"}',
        })
      )
    );

    expect(parallelResults.map((r) => r.verdict)).toEqual([
      "parallel_ok",
      "parallel_ok",
      "parallel_ok",
      "parallel_ok",
    ]);
  });

  it("surfaces a clean timeout error without double-retrying fallback on TimeoutError", async () => {
    const timeoutErr = new Error("The operation was aborted due to timeout");
    timeoutErr.name = "TimeoutError";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timeoutErr);

    const client = createLlmProviderClient({
      provider: "openrouter",
      modelId: "google/gemini-2.5-flash",
      apiKey: "sk-or-v1-test",
      fallback: {
        provider: "openai",
        modelId: "gpt-4.1-mini",
        apiKey: "sk-test",
      },
    });

    await expect(
      client.generateStructured({
        schemaName: "DemoSchema",
        schema: DemoSchema,
        systemPrompt: "Return JSON",
        userPrompt: "Test timeout",
        jsonStructureHint: '{"verdict":"ok"}',
        timeoutMs: 5_000,
      })
    ).rejects.toThrow("Model provider (openrouter) timed out after 5s.");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends maxOutputTokens and guards Gemini thinkingConfig to 2.5/3 models only", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"verdict":"ok"}' }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const gemini25 = createLlmProviderClient({
      provider: "google",
      modelId: "google/gemini-2.5-flash",
      apiKey: "AIza-test",
    });
    await gemini25.generateStructured({
      schemaName: "DemoSchema",
      schema: DemoSchema,
      systemPrompt: "Return JSON",
      userPrompt: "Test 2.5",
      jsonStructureHint: '{"verdict":"ok"}',
      maxOutputTokens: 2048,
      reasoningEffort: "low",
    });

    const body25 = JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body)) as {
      generationConfig: { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget: number } };
    };
    expect(body25.generationConfig.maxOutputTokens).toBe(2048);
    expect(body25.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });

    const gemini20 = createLlmProviderClient({
      provider: "google",
      modelId: "google/gemini-2.0-flash",
      apiKey: "AIza-test",
    });
    await gemini20.generateStructured({
      schemaName: "DemoSchema",
      schema: DemoSchema,
      systemPrompt: "Return JSON",
      userPrompt: "Test 2.0",
      jsonStructureHint: '{"verdict":"ok"}',
      maxOutputTokens: 2048,
      reasoningEffort: "low",
    });

    const body20 = JSON.parse(String(fetchSpy.mock.calls[1]![1]?.body)) as {
      generationConfig: { maxOutputTokens?: number; thinkingConfig?: unknown };
    };
    expect(body20.generationConfig.maxOutputTokens).toBe(2048);
    expect(body20.generationConfig.thinkingConfig).toBeUndefined();
  });

  it("sends OpenRouter max_tokens + reasoning effort and uses compact repair prompt for large inputs", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"wrong_key":"nope"}' } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"verdict":"repaired"}' } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const client = createLlmProviderClient({
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-4.5",
      apiKey: "sk-or-v1-test",
    });
    const hugePrompt = `DIFF_MARKER_${"x".repeat(5_000)}`;
    const result = await client.generateStructured({
      schemaName: "DemoSchema",
      schema: DemoSchema,
      systemPrompt: "Return JSON",
      userPrompt: hugePrompt,
      jsonStructureHint: '{"verdict":"ok"}',
      maxOutputTokens: 2048,
      reasoningEffort: "low",
    });

    expect(result.verdict).toBe("repaired");
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body)) as {
      max_tokens?: number;
      reasoning?: { effort: string };
    };
    expect(firstBody.max_tokens).toBe(2048);
    expect(firstBody.reasoning).toEqual({ effort: "low" });

    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]![1]?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const repairUserMsg = secondBody.messages.find((m) => m.role === "user")?.content ?? "";
    expect(repairUserMsg).not.toContain("DIFF_MARKER_");
    expect(repairUserMsg.length).toBeLessThan(1_000);
  });
});
