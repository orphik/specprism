import { desc, eq, like, or, sql } from "drizzle-orm";
import { aiModels, type AnySpecPrismDrizzleDb } from "@specprism/db";

export const UPSTREAM_CATALOG_ENDPOINTS = {
  openRouterModels: "https://openrouter.ai/api/v1/models",
  liteLlmPricing:
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  officialMcpRegistry: "https://registry.modelcontextprotocol.io/v0/servers",
  defaultOllamaTags: "http://127.0.0.1:11434/api/tags",
} as const;

export * from "./mcp-registry.js";

export const CURATED_PROVIDER_PRIORITY: Record<string, { label: string; rank: number }> = {
  anthropic: { label: "Anthropic", rank: 1 },
  google: { label: "Google", rank: 2 },
  openai: { label: "OpenAI", rank: 3 },
  deepseek: { label: "DeepSeek", rank: 4 },
  "x-ai": { label: "xAI", rank: 5 },
  qwen: { label: "Qwen", rank: 6 },
  meta: { label: "Meta", rank: 7 },
  "meta-llama": { label: "Meta", rank: 7 },
  mistralai: { label: "Mistral", rank: 8 },
  ollama: { label: "Local Ollama", rank: 9 },
};

const NON_CHAT_MODEL_PATTERN =
  /\b(image|imagen|flux|stable-diffusion|sdxl|whisper|tts|audio|embed|embedding|moderation|rerank|nano-banana|vision-only|lyria|veo|sora|music|clip-preview|gemini-omni)\b/i;

const STEALTH_OR_UNVERIFIED_CLOAK_PATTERN =
  /\b(quasar-alpha|optimus-alpha|sonoma-dusk|sonoma-sky|horizon-alpha|horizon-beta|cypher-alpha|stealth|cloaked)\b/i;

export function isJunkOrStealthCatalogModel(id: string, displayName = ""): boolean {
  if (!id || id.startsWith("~") || id.includes(":batch") || /\(batch\)/i.test(displayName)) {
    return true;
  }
  if (NON_CHAT_MODEL_PATTERN.test(id) || NON_CHAT_MODEL_PATTERN.test(displayName)) {
    return true;
  }
  if (
    STEALTH_OR_UNVERIFIED_CLOAK_PATTERN.test(id) ||
    STEALTH_OR_UNVERIFIED_CLOAK_PATTERN.test(displayName)
  ) {
    return true;
  }
  return false;
}

export function isDirectVendorSupportedModel(modelId: string, provider: string): boolean {
  if (isJunkOrStealthCatalogModel(modelId)) return false;
  if (modelId.endsWith(":free")) return false;
  const p = provider.toLowerCase();
  if (p === "google") {
    if (modelId.includes("customtools") || modelId.includes("-vision")) return false;
    // Verified Google Gemini API / Vertex Express models (named releases like Gemini Helium + numbered 4/3.x/2.x; excludes Gemma, Lyria, Nano Banana)
    return /^google\/gemini-[a-z0-9][a-z0-9.-]*$/i.test(modelId);
  }
  if (p === "anthropic") {
    return /^anthropic\/claude-/i.test(modelId);
  }
  if (p === "openai") {
    return /^openai\/(?:gpt-|o1|o3|o4)/i.test(modelId);
  }
  if (p === "deepseek") {
    return /^deepseek\/deepseek-(?:chat|reasoner|r1|v3)/i.test(modelId);
  }
  if (p === "x-ai") {
    return /^x-ai\/grok-/i.test(modelId);
  }
  if (p === "ollama") {
    return true;
  }
  return false;
}

export interface EtagCacheMetadata {
  etag?: string;
  fetchedAtIso: string;
  ttlSeconds: number;
}

export function isCacheFresh(meta: EtagCacheMetadata | undefined, nowMs = Date.now()): boolean {
  if (!meta) return false;
  const ageMs = nowMs - new Date(meta.fetchedAtIso).getTime();
  return ageMs >= 0 && ageMs < meta.ttlSeconds * 1_000;
}

export interface OpenRouterRawModel {
  id: string;
  name?: string;
  context_length?: number;
  architecture?: {
    modality?: string;
    output_modalities?: string[];
  };
  top_provider?: { max_completion_tokens?: number | null };
  supported_parameters?: string[];
  pricing?: { prompt?: string; completion?: string };
}

export interface NormalizedAiModelRow {
  id: string;
  provider: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number | null;
  supportsStructuredOutput: boolean;
  supportsTools: boolean;
  supportsReasoning: boolean;
  inputCostPerMillionUsd: string | null;
  outputCostPerMillionUsd: string | null;
  sourceCatalog: string;
  sourceEtag: string | null;
}

export function cleanModelDisplayName(rawName: string, modelId: string): string {
  const base = (rawName || modelId)
    .replace(/\s*\((?:free|batch|extended|preview)\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const colonIdx = base.indexOf(":");
  if (colonIdx > 0 && colonIdx < 24) {
    return base.slice(colonIdx + 1).trim();
  }
  return base;
}

export function formatContextWindowLabel(tokens: number): string {
  if (tokens >= 950_000) return "1M context";
  if (tokens >= 450_000) return "500K context";
  if (tokens >= 190_000) return "200K context";
  if (tokens >= 120_000) return "128K context";
  if (tokens >= 60_000) return "64K context";
  return `${Math.round(tokens / 1024)}K context`;
}

export function isCuratedProvider(provider: string): boolean {
  return Boolean(CURATED_PROVIDER_PRIORITY[provider.toLowerCase()]);
}

export function getProviderDisplayLabel(provider: string): string {
  return (
    CURATED_PROVIDER_PRIORITY[provider.toLowerCase()]?.label ??
    provider.charAt(0).toUpperCase() + provider.slice(1)
  );
}

export function normalizeOpenRouterModels(
  rawModels: OpenRouterRawModel[],
  etag?: string | null
): NormalizedAiModelRow[] {
  const rows: NormalizedAiModelRow[] = [];

  for (const m of rawModels) {
    if (!m.id || !m.context_length || m.context_length < 16_384) continue;
    if (isJunkOrStealthCatalogModel(m.id, m.name ?? "")) continue;

    // Exclude image/audio/embedding-only models
    const outModalities = m.architecture?.output_modalities;
    if (Array.isArray(outModalities) && outModalities.length > 0 && !outModalities.includes("text")) {
      continue;
    }
    if (
      m.architecture?.modality &&
      !m.architecture.modality.toLowerCase().includes("->text") &&
      m.architecture.modality.includes("->")
    ) {
      continue;
    }

    const slashIdx = m.id.indexOf("/");
    const provider = slashIdx > 0 ? m.id.slice(0, slashIdx).toLowerCase() : "openrouter";
    const params = new Set(m.supported_parameters ?? []);

    const promptPerToken = m.pricing?.prompt ? Number(m.pricing.prompt) : NaN;
    const completionPerToken = m.pricing?.completion ? Number(m.pricing.completion) : NaN;

    const inputPerMillion =
      Number.isFinite(promptPerToken) && promptPerToken >= 0
        ? (promptPerToken * 1_000_000).toFixed(4)
        : null;
    const outputPerMillion =
      Number.isFinite(completionPerToken) && completionPerToken >= 0
        ? (completionPerToken * 1_000_000).toFixed(4)
        : null;

    rows.push({
      id: m.id,
      provider,
      displayName: cleanModelDisplayName(m.name ?? m.id, m.id),
      contextWindow: m.context_length,
      maxOutputTokens: m.top_provider?.max_completion_tokens ?? null,
      supportsStructuredOutput:
        params.has("structured_outputs") || params.has("response_format"),
      supportsTools: params.has("tools") || params.has("tool_choice"),
      supportsReasoning:
        params.has("reasoning") ||
        params.has("include_reasoning") ||
        /\b(r1|o1|o3|o4|thinking|reasoner|opus|sonnet|pro|carbon|neon|hydrogen|argon)\b/i.test(
          m.id
        ),
      inputCostPerMillionUsd: inputPerMillion,
      outputCostPerMillionUsd: outputPerMillion,
      sourceCatalog: "openrouter",
      sourceEtag: etag ?? null,
    });
  }

  // Sort curated Tier-1 providers, canonical non-:free IDs, & structured-output models first, then deduplicate by (provider, displayName)
  rows.sort((a, b) => {
    const rankA = CURATED_PROVIDER_PRIORITY[a.provider]?.rank ?? 99;
    const rankB = CURATED_PROVIDER_PRIORITY[b.provider]?.rank ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    const freeSuffixA = a.id.endsWith(":free") ? 1 : 0;
    const freeSuffixB = b.id.endsWith(":free") ? 1 : 0;
    if (freeSuffixA !== freeSuffixB) return freeSuffixA - freeSuffixB;
    if (a.supportsStructuredOutput !== b.supportsStructuredOutput) {
      return a.supportsStructuredOutput ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });

  const seenDisplayKeys = new Set<string>();
  const deduped: NormalizedAiModelRow[] = [];
  for (const row of rows) {
    const key = `${row.provider}:${row.displayName.toLowerCase()}`;
    if (seenDisplayKeys.has(key)) continue;
    seenDisplayKeys.add(key);
    deduped.push(row);
  }

  return deduped;
}

export function isFreeTierEligibleModel(model: {
  id?: string;
  contextWindow: number;
  supportsStructuredOutput: boolean;
  supportsTools: boolean;
  inputCostPerMillionUsd: string | number | null;
  outputCostPerMillionUsd: string | number | null;
  sourceCatalog?: string;
}): boolean {
  if (model.id && (model.id.includes(":batch") || model.id.startsWith("~"))) return false;
  if (model.sourceCatalog === "ollama") return true;
  if (model.contextWindow < 32_768) return false;
  if (!model.supportsStructuredOutput && !model.supportsTools) return false;
  const inCost = model.inputCostPerMillionUsd !== null ? Number(model.inputCostPerMillionUsd) : NaN;
  const outCost =
    model.outputCostPerMillionUsd !== null ? Number(model.outputCostPerMillionUsd) : NaN;
  if (!Number.isFinite(inCost) || !Number.isFinite(outCost)) return false;
  return inCost <= 0.8 && outCost <= 3.5;
}

export function pickRecommendedModels<
  T extends {
    id: string;
    provider: string;
    supportsStructuredOutput: boolean;
    supportsReasoning: boolean;
    freeTierEligible: boolean;
  },
>(models: T[], unlockedByokProviders: ReadonlySet<string> = new Set()): {
  fastFreeModelId: string | undefined;
  deepReasoningModelId: string | undefined;
} {
  const hasUniversalKey = unlockedByokProviders.has("openrouter");

  // Best fast model: prioritize verified flagship fast models from unlocked BYOK providers first
  const freePool = models.filter((m) => m.freeTierEligible && !m.id.endsWith(":free"));
  const preferredFastIds = [
    "google/gemini-3.8-flash",
    "google/gemini-4-hydrogen",
    "google/gemini-2.5-flash",
    "google/gemini-3.5-flash",
    "google/gemini-3-flash-preview",
    "google/gemini-2.5-flash-lite",
    "anthropic/claude-haiku-4-5",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-4.1-mini",
    "google/gemini-2.0-flash-001",
  ];
  const preferredReasoningIds = [
    "google/gemini-4-carbon",
    "google/gemini-4-neon",
    "google/gemini-2.5-pro",
    "google/gemini-3.1-pro-preview",
    "google/gemini-2.5-pro-preview",
    "anthropic/claude-sonnet-4-5",
    "anthropic/claude-sonnet-4.5",
    "openai/o3",
    "openai/gpt-4.1",
    "deepseek/deepseek-r1",
  ];

  const unlockedCandidatePool = hasUniversalKey
    ? models
    : models.filter((m) => unlockedByokProviders.has(m.provider));

  const preferredUnlockedFast = preferredFastIds
    .map((pid) => unlockedCandidatePool.find((m) => m.id === pid))
    .find(Boolean);

  const unlockedFastStructured = !hasUniversalKey
    ? unlockedCandidatePool.find(
        (m) => m.supportsStructuredOutput && m.freeTierEligible && !m.id.endsWith(":free")
      ) ?? unlockedCandidatePool.find((m) => m.supportsStructuredOutput)
    : undefined;

  const tier1Free = freePool.filter(
    (m) =>
      (m.provider === "anthropic" || m.provider === "google" || m.provider === "openai") &&
      m.supportsStructuredOutput
  );
  const fastFree =
    preferredUnlockedFast ??
    unlockedFastStructured ??
    tier1Free[0] ??
    freePool.find((m) => isCuratedProvider(m.provider)) ??
    freePool[0] ??
    unlockedCandidatePool[0] ??
    models[0];

  // Best Deep Reasoning model (preferring flagship unlocked reasoning model first)
  const preferredUnlockedReasoning = preferredReasoningIds
    .map((pid) => unlockedCandidatePool.find((m) => m.id === pid))
    .find(Boolean);

  const unlockedReasoning = !hasUniversalKey
    ? unlockedCandidatePool.find((m) => m.supportsReasoning && !m.freeTierEligible) ??
      unlockedCandidatePool.find((m) => m.supportsReasoning)
    : undefined;

  const reasoningPool = models.filter(
    (m) =>
      m.supportsReasoning &&
      isCuratedProvider(m.provider) &&
      (hasUniversalKey ||
        unlockedByokProviders.size === 0 ||
        unlockedByokProviders.has(m.provider) ||
        m.freeTierEligible)
  );
  const nonFreeFrontierReasoning = reasoningPool.find((m) => !m.freeTierEligible);
  const deepReasoning =
    preferredUnlockedReasoning ??
    unlockedReasoning ??
    nonFreeFrontierReasoning ??
    reasoningPool[0] ??
    fastFree;

  return {
    fastFreeModelId: fastFree?.id,
    deepReasoningModelId: deepReasoning?.id,
  };
}

let lastOpenRouterFailureAtMs = 0;
const UPSTREAM_NEGATIVE_CACHE_MS = 5 * 60 * 1_000;

export async function ensureFreshModelCatalog(
  db: AnySpecPrismDrizzleDb,
  options: {
    ttlSeconds?: number;
    ollamaBaseUrl?: string;
    probeOllama?: boolean;
    readOnlyIfPopulated?: boolean;
  } = {}
): Promise<void> {
  const ttlSeconds = options.ttlSeconds ?? 14_400;

  if (options.readOnlyIfPopulated) {
    const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(aiModels);
    if (Number(countRow?.total ?? 0) > 0 && !options.probeOllama) {
      return;
    }
  }

  // Purge any legacy :batch, ~alias, audio/music, or image-only rows when refreshing catalog
  await db
    .delete(aiModels)
    .where(
      or(
        like(aiModels.id, "%:batch%"),
        like(aiModels.id, "~%"),
        like(aiModels.id, "%image%"),
        like(aiModels.id, "%nano-banana%"),
        like(aiModels.id, "%lyria%"),
        like(aiModels.id, "%gemini-omni%")
      )
    );

  const [latest, gemini4Rows, countRows] = await Promise.all([
    db
      .select({
        syncedAt: aiModels.syncedAt,
        sourceEtag: aiModels.sourceEtag,
      })
      .from(aiModels)
      .orderBy(desc(aiModels.syncedAt))
      .limit(1),
    db
      .select({ id: aiModels.id })
      .from(aiModels)
      .where(eq(aiModels.id, "google/gemini-4-carbon"))
      .limit(1),
    db.select({ total: sql<number>`count(*)::int` }).from(aiModels),
  ]);

  const recentRow = latest[0];
  const totalModels = Number(countRows[0]?.total ?? 0);
  if (options.readOnlyIfPopulated && totalModels > 0) {
    if (!options.probeOllama) return;
  } else {
    const needsGemini4Backfill = totalModels >= 50 && gemini4Rows.length === 0;
    if (
      recentRow &&
      !needsGemini4Backfill &&
      isCacheFresh({
        etag: recentRow.sourceEtag ?? undefined,
        fetchedAtIso: recentRow.syncedAt.toISOString(),
        ttlSeconds,
      })
    ) {
      return;
    }

    if (Date.now() - lastOpenRouterFailureAtMs >= UPSTREAM_NEGATIVE_CACHE_MS) {
      try {
        const res = await fetch(UPSTREAM_CATALOG_ENDPOINTS.openRouterModels, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        });

        if (res.status === 200) {
          lastOpenRouterFailureAtMs = 0;
          const etag = res.headers.get("etag");
          const json = (await res.json()) as { data?: OpenRouterRawModel[] };
          const normalized = normalizeOpenRouterModels(json.data ?? [], etag).slice(0, 320);

          for (const row of normalized) {
            await db
              .insert(aiModels)
              .values({
                ...row,
                syncedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: aiModels.id,
                set: {
                  displayName: row.displayName,
                  contextWindow: row.contextWindow,
                  maxOutputTokens: row.maxOutputTokens,
                  supportsStructuredOutput: row.supportsStructuredOutput,
                  supportsTools: row.supportsTools,
                  supportsReasoning: row.supportsReasoning,
                  inputCostPerMillionUsd: row.inputCostPerMillionUsd,
                  outputCostPerMillionUsd: row.outputCostPerMillionUsd,
                  sourceEtag: row.sourceEtag,
                  syncedAt: sql`now()`,
                },
              });
          }
        } else {
          lastOpenRouterFailureAtMs = Date.now();
        }
      } catch {
        lastOpenRouterFailureAtMs = Date.now();
      }
    }
  }

  if (options.probeOllama) {
    try {
      const rawBase = (options.ollamaBaseUrl ?? "http://127.0.0.1:11434").trim();
      const parsedOllama = new URL(rawBase);
      const h = parsedOllama.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      const isLoopback = h === "localhost" || h === "127.0.0.1" || h === "::1";
      const isValidOllamaUrl =
        parsedOllama.protocol === "https:" || (parsedOllama.protocol === "http:" && isLoopback);
      if (!isValidOllamaUrl || h.startsWith("169.254.") || h === "metadata.google.internal") {
        throw new Error(`Unsafe ollamaBaseUrl rejected: ${rawBase}`);
      }
      const base = parsedOllama.toString().replace(/\/$/, "");
      const res = await fetch(`${base}/api/tags`, {
        redirect: "error",
        signal: AbortSignal.timeout(1_200),
      });
      if (res.ok) {
        const payload = (await res.json()) as {
          models?: Array<{ name: string }>;
        };
        for (const m of payload.models ?? []) {
          const id = `ollama/${m.name}`;
          await db
            .insert(aiModels)
            .values({
              id,
              provider: "ollama",
              displayName: m.name,
              contextWindow: 32768,
              supportsStructuredOutput: true,
              supportsTools: true,
              supportsReasoning: /r1|qwq|think/i.test(m.name),
              inputCostPerMillionUsd: "0.0000",
              outputCostPerMillionUsd: "0.0000",
              sourceCatalog: "ollama",
            })
            .onConflictDoUpdate({
              target: aiModels.id,
              set: { syncedAt: sql`now()` },
            });
        }
      }
    } catch {
      // No local Ollama running — ignore silently
    }
  }
}
