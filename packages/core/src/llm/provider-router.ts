import type { z } from "zod";

export type LlmProviderType =
  | "openrouter"
  | "openai"
  | "anthropic"
  | "google"
  | "ollama"
  | "custom";

export interface LlmProviderConfig {
  provider: LlmProviderType;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  appUrl?: string;
  fallback?: Omit<LlmProviderConfig, "fallback">;
}

export interface GenerateStructuredParams<T> {
  schemaName: string;
  schema: z.ZodType<T>;
  systemPrompt: string;
  userPrompt: string;
  jsonStructureHint: string;
  temperature?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  reasoningEffort?: "minimal" | "low" | "medium";
}

interface RawCompletionOptions {
  timeoutMs: number;
  maxOutputTokens?: number;
  reasoningEffort?: "minimal" | "low" | "medium";
}

const DEFAULT_LLM_TIMEOUT_MS = 45_000;

function isTimeoutError(err: unknown): boolean {
  return (
    err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
  );
}

function makeTimeoutError(provider: string, timeoutMs: number): Error {
  return new Error(
    `Model provider (${provider}) timed out after ${Math.round(timeoutMs / 1000)}s. Retry with a faster model or run deterministic Layer 1 ($0).`
  );
}

export interface LlmProviderClient {
  readonly modelId: string;
  generateStructured<T>(params: GenerateStructuredParams<T>): Promise<T>;
}

const SECRET_REDACTION_PATTERNS: RegExp[] = [
  /\borg_[a-zA-Z0-9_]+\b/g,
  /\bsk-(?:ant-|proj-|or-v1-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{10,}\b/g,
  /\bAQ\.[0-9A-Za-z._-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /([?&](?:key|api_key|token|access_token)=)[^&\s"'<>]+/gi,
];

function redactSecrets(text: string): string {
  let out = text;
  for (const rx of SECRET_REDACTION_PATTERNS) {
    out = out.replace(rx, (match, prefix?: string) => (prefix ? `${prefix}[redacted]` : "[redacted]"));
  }
  return out;
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "169.254.169.254" ||
    h.startsWith("169.254.") ||
    h === "metadata.google.internal" ||
    h.startsWith("fe80:") ||
    h.startsWith("fd00:")
  );
}

function validateProviderBaseUrl(rawUrl: string, allowLoopbackHttp: boolean): string {
  const parsed = new URL(rawUrl.trim());
  const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = h === "localhost" || h === "127.0.0.1" || h === "::1";
  if (isBlockedMetadataHost(h)) {
    throw new Error(`Blocked provider baseUrl host: ${parsed.hostname}`);
  }
  if (parsed.protocol === "https:") {
    return parsed.toString().replace(/\/$/, "");
  }
  if (allowLoopbackHttp && parsed.protocol === "http:" && isLoopback) {
    return parsed.toString().replace(/\/$/, "");
  }
  throw new Error(`Provider baseUrl must use https://${allowLoopbackHttp ? " (or loopback http://)" : ""}.`);
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Upstream response exceeded maximum allowed size (${maxBytes} bytes).`);
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Upstream response exceeded maximum allowed size (${maxBytes} bytes).`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream response exceeded maximum allowed size (${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sanitizeUpstreamError(provider: string, status: number, rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { message?: string } | string;
      message?: string;
    };
    const msg =
      (typeof parsed.error === "object" ? parsed.error?.message : parsed.error) ??
      parsed.message ??
      "Upstream model request failed.";
    const redacted = redactSecrets(String(msg)).slice(0, 240);
    return `Model provider (${provider}) returned HTTP ${status}: ${redacted}`;
  } catch {
    const snippet = redactSecrets(rawBody).slice(0, 180);
    return `Model provider (${provider}) returned HTTP ${status}: ${snippet || "Request failed"}`;
  }
}

function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`Model response did not contain valid JSON: ${trimmed.slice(0, 240)}`);
  }
}

export class UpstreamProviderHttpError extends Error {
  readonly status: number;
  readonly provider: string;
  constructor(provider: string, status: number, rawBody: string) {
    super(sanitizeUpstreamError(provider, status, rawBody));
    this.status = status;
    this.provider = provider;
  }
}

const FAILOVER_ELIGIBLE_STATUSES = new Set([401, 402, 403, 404, 429, 502, 503]);

async function callRawCompletion(
  config: Omit<LlmProviderConfig, "fallback">,
  systemPrompt: string,
  userPrompt: string,
  temperature: number,
  options: RawCompletionOptions
): Promise<string> {
  const { provider, modelId, apiKey, baseUrl, appUrl } = config;
  const { timeoutMs, maxOutputTokens, reasoningEffort } = options;

  try {
    if (provider === "ollama") {
      const root = validateProviderBaseUrl(baseUrl ?? "http://127.0.0.1:11434", true);
      const cleanModel = modelId.replace(/^ollama\//, "");
      const res = await fetch(`${root}/api/chat`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: cleanModel,
          stream: false,
          format: "json",
          options: {
            temperature,
            ...(maxOutputTokens ? { num_predict: maxOutputTokens } : {}),
          },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) {
        throw new UpstreamProviderHttpError("ollama", res.status, await res.text());
      }
      const payload = (await res.json()) as { message?: { content?: string } };
      return payload.message?.content ?? "";
    }

    if (provider === "anthropic") {
      if (!apiKey) throw new Error("Anthropic API key is required.");
      const cleanModel = modelId.replace(/^anthropic\//, "");
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: cleanModel,
          max_tokens: maxOutputTokens ?? 8192,
          temperature,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
      if (!res.ok) {
        throw new UpstreamProviderHttpError("anthropic", res.status, await res.text());
      }
      const payload = (await res.json()) as {
        content?: Array<{ type: string; text?: string }>;
      };
      return payload.content?.find((c) => c.type === "text")?.text ?? "";
    }

    if (provider === "google") {
      if (!apiKey) throw new Error("Google Gemini API key is required.");
      const cleanModel = modelId.replace(/^google\//, "").replace(/:[a-z0-9_-]+$/i, "");
      const supportsThinkingConfig =
        (reasoningEffort === "low" || reasoningEffort === "minimal") &&
        /^gemini-(?:2\.5|3)/i.test(cleanModel);
      const requestBody = JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature,
          responseMimeType: "application/json",
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(supportsThinkingConfig
            ? {
                thinkingConfig: {
                  thinkingBudget: reasoningEffort === "minimal" ? 0 : 1024,
                },
              }
            : {}),
        },
      });

      const aiStudioEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        cleanModel
      )}:generateContent`;
      const vertexExpressEndpoint = `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(
        cleanModel
      )}:generateContent`;

      let res = await fetch(aiStudioEndpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: requestBody,
      });

      // Seamless dual-endpoint support for newer Google `AQ.*` / Vertex AI Express keys
      if (
        !res.ok &&
        (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404)
      ) {
        const expressRes = await fetch(vertexExpressEndpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: AbortSignal.timeout(timeoutMs),
          body: requestBody,
        });
        if (expressRes.ok) {
          res = expressRes;
        }
      }

      if (!res.ok) {
        throw new UpstreamProviderHttpError(
          "google",
          res.status,
          await readBoundedResponseText(res, 64_000)
        );
      }
      const payload = JSON.parse(await readBoundedResponseText(res, 5_000_000)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return payload.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    }

    // Default: OpenRouter, OpenAI, or Custom OpenAI-compatible Chat Completions
    if (!apiKey && provider !== "custom") {
      throw new Error(`API key is required for provider '${provider}'.`);
    }
    const endpointRoot =
      provider === "openrouter"
        ? "https://openrouter.ai/api/v1"
        : validateProviderBaseUrl(baseUrl ?? "https://api.openai.com/v1", provider === "custom");
    const endpoint = `${endpointRoot}/chat/completions`;

    const cleanModel =
      provider === "openai" ? modelId.replace(/^openai\//, "") : modelId;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    if (provider === "openrouter") {
      headers["HTTP-Referer"] = appUrl ?? "https://spec-prism.app";
      headers["X-Title"] = "SpecPrism";
    }

    const isOpenAiReasoning =
      provider === "openai" && /^(o1|o3|o4|gpt-5)/i.test(cleanModel);

    const tokenAndReasoningFields =
      provider === "openrouter"
        ? {
            ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
            ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
          }
        : isOpenAiReasoning
          ? {
              ...(maxOutputTokens ? { max_completion_tokens: maxOutputTokens } : {}),
              ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            }
          : {
              ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
            };

    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: cleanModel,
        ...(isOpenAiReasoning ? {} : { temperature }),
        ...tokenAndReasoningFields,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      throw new UpstreamProviderHttpError(
        provider,
        res.status,
        await readBoundedResponseText(res, 64_000)
      );
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return payload.choices?.[0]?.message?.content ?? "";
  } catch (err) {
    if (isTimeoutError(err)) {
      throw makeTimeoutError(provider, timeoutMs);
    }
    throw err;
  }
}

export function createLlmProviderClient(config: LlmProviderConfig): LlmProviderClient {
  let activeConfig: Omit<LlmProviderConfig, "fallback"> = config;

  async function callWithFailover(
    systemPrompt: string,
    userPrompt: string,
    temperature: number,
    options: RawCompletionOptions
  ): Promise<string> {
    const attemptConfig = activeConfig;
    try {
      return await callRawCompletion(
        attemptConfig,
        systemPrompt,
        userPrompt,
        temperature,
        options
      );
    } catch (err) {
      if (
        config.fallback &&
        attemptConfig !== config.fallback &&
        err instanceof UpstreamProviderHttpError &&
        FAILOVER_ELIGIBLE_STATUSES.has(err.status)
      ) {
        activeConfig = config.fallback;
        return await callRawCompletion(
          config.fallback,
          systemPrompt,
          userPrompt,
          temperature,
          options
        );
      }
      throw err;
    }
  }

  return {
    modelId: config.modelId,
    async generateStructured<T>(params: GenerateStructuredParams<T>): Promise<T> {
      const temperature = params.temperature ?? 0.2;
      const options: RawCompletionOptions = {
        timeoutMs: params.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        maxOutputTokens: params.maxOutputTokens,
        reasoningEffort: params.reasoningEffort,
      };
      const fullSystem = `${params.systemPrompt}\n\nCRITICAL OUTPUT CONTRACT:\nReturn ONLY a single valid JSON object matching schema '${params.schemaName}'. Do NOT wrap in prose.\nExpected JSON shape:\n${params.jsonStructureHint}`;

      const firstRaw = await callWithFailover(
        fullSystem,
        params.userPrompt,
        temperature,
        options
      );

      let firstIssueSummary = "";
      try {
        const extracted = extractJsonObject(firstRaw);
        const parsed = params.schema.safeParse(extracted);
        if (parsed.success) {
          return parsed.data;
        }
        firstIssueSummary = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
      } catch (err) {
        firstIssueSummary = err instanceof Error ? err.message : "Invalid JSON syntax";
      }

      // 1-shot self-healing repair pass feeding exact Zod/JSON errors back.
      // For large prompts (>4,000 chars), avoid re-sending the entire diff/context.
      const repairPrompt =
        params.userPrompt.length > 4_000
          ? `Your previous JSON response for schema '${params.schemaName}' failed strict schema validation with these errors:\n${firstIssueSummary}\n\nPrevious output:\n${firstRaw.slice(
              0,
              6_000
            )}\n\nFix ONLY the JSON/schema errors above and return the corrected, complete JSON object matching '${params.schemaName}' ONLY.`
          : `${params.userPrompt}\n\nYour previous JSON response failed strict schema validation with these errors:\n${firstIssueSummary}\n\nPrevious output snippet:\n${firstRaw.slice(
              0,
              2_500
            )}\n\nReturn the corrected, complete JSON object ONLY.`;

      const repairedRaw = await callWithFailover(fullSystem, repairPrompt, 0.1, options);
      const extractedRepair = extractJsonObject(repairedRaw);
      return params.schema.parse(extractedRepair);
    },
  };
}
