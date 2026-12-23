import type { DialectProfile } from "../schemas/index.js";
import { BUILTIN_DIALECT_PROFILES, globMatches } from "./loader.js";

/**
 * Canonical vendor-family alias map aligned with `dialects/*.yaml` and OpenRouter/direct provider IDs.
 * Never hardcodes individual model dropdown lists; normalizes vendor/family prefixes and aliases only.
 */
const VENDOR_FAMILY_ALIASES: Record<string, string> = {
  // Primary families matching dialects/*.yaml
  anthropic: "anthropic",
  claude: "anthropic",

  google: "google",
  "google-ai": "google",
  "google-gemini": "google",
  gemini: "google",
  gemma: "google",
  palm: "google",

  openai: "openai",
  "open-ai": "openai",
  "azure-openai": "openai",
  chatgpt: "openai",

  deepseek: "deepseek",
  "deep-seek": "deepseek",

  meta: "meta",
  "meta-llama": "meta",
  metallama: "meta",
  facebook: "meta",

  xai: "xai",
  "x-ai": "xai",
  "x.ai": "xai",
  grok: "xai",

  mistral: "mistral",
  mistralai: "mistral",
  "mistral-ai": "mistral",
  codestral: "mistral",
  devstral: "mistral",

  qwen: "qwen",
  alibaba: "qwen",
  "alibaba-cloud": "qwen",
  alibabacloud: "qwen",
  dashscope: "qwen",
  tongyi: "qwen",

  // Additional frontier / OpenRouter chat vendors
  cohere: "cohere",
  "cohere-ai": "cohere",

  moonshot: "moonshot",
  moonshotai: "moonshot",
  "moonshot-ai": "moonshot",
  kimi: "moonshot",

  zhipu: "zhipu",
  zhipuai: "zhipu",
  "z-ai": "zhipu",
  zai: "zhipu",
  bigmodel: "zhipu",

  minimax: "minimax",
  "mini-max": "minimax",

  amazon: "amazon",
  "aws-nova": "amazon",

  microsoft: "microsoft",
  nvidia: "nvidia",

  perplexity: "perplexity",
  pplx: "perplexity",

  ai21: "ai21",

  "01-ai": "01ai",
  "01ai": "01ai",

  baidu: "baidu",
  bytedance: "bytedance",
  stepfun: "stepfun",
  internlm: "internlm",
  inflection: "inflection",

  ollama: "ollama",
};

const DIALECT_ID_TO_FAMILY: Record<string, string | null> = {
  "anthropic-claude": "anthropic",
  "google-gemini": "google",
  "openai-gpt-reasoning": "openai",
  "deepseek-reasoning": "deepseek",
  "meta-llama": "meta",
  "xai-grok": "xai",
  "mistral-codestral": "mistral",
  "qwen-coder": "qwen",
  "local-ollama-default": null,
};

/**
 * Hosting / routing aggregator prefixes stripped before detecting the underlying model vendor family.
 */
const HOSTING_WRAPPER_PREFIXES = new Set<string>([
  "openrouter",
  "ollama",
  "bedrock",
  "aws-bedrock",
  "vertex",
  "vertex_ai",
  "vertexai",
  "azure",
  "azure_ai",
  "together",
  "together_ai",
  "fireworks",
  "fireworks_ai",
  "groq",
  "deepinfra",
  "hyperbolic",
  "cerebras",
  "sambanova",
  "replicate",
  "huggingface",
  "hf",
  "litellm",
  "cloudflare",
  "workers-ai",
]);

const BARE_MODEL_FAMILY_PATTERNS: ReadonlyArray<{ pattern: RegExp; family: string }> = [
  { pattern: /^claude(?:$|[-._0-9])/, family: "anthropic" },
  { pattern: /^(?:gemini|gemma|palm)(?:$|[-._0-9])/, family: "google" },
  { pattern: /^(?:gpt|chatgpt|codex)(?:$|[-._0-9])/, family: "openai" },
  { pattern: /^o[134](?:$|[-._])/, family: "openai" },
  { pattern: /^deepseek(?:$|[-._0-9])/, family: "deepseek" },
  { pattern: /^llama(?:$|[-._0-9])/, family: "meta" },
  { pattern: /^grok(?:$|[-._0-9])/, family: "xai" },
  {
    pattern: /^(?:mistral|mixtral|codestral|devstral|pixtral|ministral|magistral)(?:$|[-._0-9])/,
    family: "mistral",
  },
  { pattern: /^(?:qwen|qwq)(?:$|[-._0-9])/, family: "qwen" },
  { pattern: /^command-(?:r|a|light|nightly)(?:$|[-._0-9])/, family: "cohere" },
  { pattern: /^kimi(?:$|[-._0-9])/, family: "moonshot" },
  { pattern: /^glm(?:$|[-._0-9])/, family: "zhipu" },
  { pattern: /^minimax(?:$|[-._0-9])/, family: "minimax" },
  { pattern: /^nova-(?:micro|lite|pro|premier)(?:$|[-._0-9])/, family: "amazon" },
  { pattern: /^phi-[234](?:$|[-._0-9])/, family: "microsoft" },
  { pattern: /^sonar(?:$|[-._0-9])/, family: "perplexity" },
  { pattern: /^jamba(?:$|[-._0-9])/, family: "ai21" },
];

const SHORT_OPENAI_O_MATCHER_RX = /^o(\d)\*$/;

export function normalizeVendorFamily(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  return Object.hasOwn(VENDOR_FAMILY_ALIASES, clean) ? VENDOR_FAMILY_ALIASES[clean]! : null;
}

export function dialectIdToVendorFamily(dialectId: string): string | null {
  const clean = dialectId.trim().toLowerCase();
  if (!clean) return null;
  if (Object.hasOwn(DIALECT_ID_TO_FAMILY, clean)) {
    return DIALECT_ID_TO_FAMILY[clean] ?? null;
  }
  const direct = normalizeVendorFamily(clean);
  if (direct && direct !== "ollama") return direct;
  const firstSegment = clean.split("-")[0]?.trim() ?? "";
  if (!firstSegment || firstSegment === "local" || firstSegment === "default") {
    return null;
  }
  return normalizeVendorFamily(firstSegment) ?? firstSegment;
}

function matchesDialectPattern(matcher: string, candidate: string): boolean {
  const normMatcher = matcher.trim().toLowerCase();
  if (!normMatcher || normMatcher === "*" || normMatcher === "ollama/*") {
    return false;
  }
  const shortO = SHORT_OPENAI_O_MATCHER_RX.exec(normMatcher);
  if (shortO) {
    const digit = shortO[1]!;
    return new RegExp(`^o${digit}(?:$|[-._/: ])`).test(candidate);
  }
  return globMatches(normMatcher, candidate);
}

function matchAgainstDialectProfiles(
  candidates: readonly string[],
  profiles: readonly DialectProfile[]
): string | null {
  for (const profile of profiles) {
    const family = dialectIdToVendorFamily(profile.id);
    if (!family) continue;
    for (const matcher of profile.modelMatchers) {
      for (const candidate of candidates) {
        if (matchesDialectPattern(matcher, candidate)) {
          return family;
        }
      }
    }
  }
  return null;
}

function matchBareModelName(slugged: string): string | null {
  for (const entry of BARE_MODEL_FAMILY_PATTERNS) {
    if (entry.pattern.test(slugged)) {
      return entry.family;
    }
  }
  return null;
}

/**
 * Detects the canonical vendor family for a model identifier (OpenRouter slug, direct API model ID,
 * cloud wrapper ID such as Bedrock/Vertex/Azure/Ollama, or display name), aligned with `dialects/*.yaml`.
 * Returns `null` when the model cannot be confidently mapped to a known vendor family.
 */
export function detectModelVendorFamily(
  modelId: string | null | undefined,
  profiles: readonly DialectProfile[] = BUILTIN_DIALECT_PROFILES
): string | null {
  if (typeof modelId !== "string") return null;
  let working = modelId.trim().toLowerCase();
  if (!working) return null;

  let sawOllamaWrapper = false;
  for (let i = 0; i < 4; i += 1) {
    if (working.startsWith("@cf/")) {
      working = working.slice(4);
      continue;
    }
    const slashIdx = working.indexOf("/");
    if (slashIdx > 0) {
      const prefix = working.slice(0, slashIdx);
      if (HOSTING_WRAPPER_PREFIXES.has(prefix)) {
        if (prefix === "ollama") sawOllamaWrapper = true;
        working = working.slice(slashIdx + 1).trim();
        continue;
      }
    }
    const regionalMatch = /^(?:us|eu|ap|global)\.([a-z0-9-]+\..+)$/.exec(working);
    if (regionalMatch) {
      working = regionalMatch[1]!;
      continue;
    }
    break;
  }

  if (!working) {
    return sawOllamaWrapper ? "ollama" : null;
  }

  const withoutTag = working
    .replace(/:[a-z0-9._-]+$/i, "")
    .replace(/@[a-z0-9._-]+$/i, "")
    .trim();
  if (!withoutTag) {
    return sawOllamaWrapper ? "ollama" : null;
  }
  const slugged = withoutTag.replace(/\s+/g, "-");

  // 1. Explicit vendor prefix before `/` (e.g. `anthropic/claude-...`, `x-ai/grok-4`, `meta-llama/...`)
  const slashIdx = withoutTag.indexOf("/");
  if (slashIdx > 0) {
    const rawPrefix = withoutTag.slice(0, slashIdx);
    const prefixFamily = normalizeVendorFamily(rawPrefix);
    if (prefixFamily && prefixFamily !== "ollama") {
      return prefixFamily;
    }
  } else {
    // Bedrock dot-delimited vendor prefix (e.g. `anthropic.claude-3-5-sonnet-v2`)
    const dotMatch = /^([a-z0-9-]+)\.([a-z0-9].+)$/.exec(withoutTag);
    if (dotMatch) {
      const dotFamily = normalizeVendorFamily(dotMatch[1]!);
      if (dotFamily && dotFamily !== "ollama") {
        return dotFamily;
      }
    }
  }

  // 2. Match against dialect profiles (aligned with hot-reloadable dialects/*.yaml)
  const fullCandidates = slugged === withoutTag ? [withoutTag] : [withoutTag, slugged];
  const dialectMatch = matchAgainstDialectProfiles(fullCandidates, profiles);
  if (dialectMatch) {
    return dialectMatch;
  }

  // 3. Exact vendor alias, leading space-separated vendor token (e.g. `Google Gemini 2.5 Pro`), or bare model-name family match
  const exactAlias = normalizeVendorFamily(withoutTag);
  if (exactAlias && exactAlias !== "ollama") {
    return exactAlias;
  }
  if (slashIdx === -1 && /\s/.test(withoutTag)) {
    const firstWord = withoutTag.split(/\s+/)[0];
    const leadingVendor = normalizeVendorFamily(firstWord);
    if (leadingVendor && leadingVendor !== "ollama") {
      return leadingVendor;
    }
  }
  const bareMatch = matchBareModelName(slugged);
  if (bareMatch) {
    return bareMatch;
  }

  // 4. Fallback for unrecognized gateway prefixes wrapping a known model slug (e.g. `corp-proxy/claude-sonnet-4.5`)
  if (slashIdx > 0) {
    const tail = withoutTag.slice(slashIdx + 1).trim();
    if (tail) {
      const tailSlugged = tail.replace(/\s+/g, "-");
      const tailCandidates = tailSlugged === tail ? [tail] : [tail, tailSlugged];
      const tailDialectMatch = matchAgainstDialectProfiles(tailCandidates, profiles);
      if (tailDialectMatch) {
        return tailDialectMatch;
      }
      const tailBareMatch = matchBareModelName(tailSlugged);
      if (tailBareMatch) {
        return tailBareMatch;
      }
    }
  }

  if (sawOllamaWrapper || withoutTag === "ollama") {
    return "ollama";
  }

  return null;
}

export function isSameVendorFamily(
  modelA: string | null | undefined,
  modelB: string | null | undefined,
  profiles: readonly DialectProfile[] = BUILTIN_DIALECT_PROFILES
): boolean {
  const familyA = detectModelVendorFamily(modelA, profiles);
  const familyB = detectModelVendorFamily(modelB, profiles);
  return familyA !== null && familyB !== null && familyA === familyB;
}

export interface CrossFamilyReviewEvaluation {
  authorFamily: string | null;
  reviewerFamily: string | null;
  sameFamily: boolean;
  crossFamilyVerified: boolean;
}

export function evaluateCrossFamilyReview(params: {
  authorModel?: string | null;
  reviewerModel?: string | null;
  profiles?: readonly DialectProfile[];
}): CrossFamilyReviewEvaluation {
  const profiles = params.profiles ?? BUILTIN_DIALECT_PROFILES;
  const authorFamily = detectModelVendorFamily(params.authorModel, profiles);
  const reviewerFamily = detectModelVendorFamily(params.reviewerModel, profiles);
  if (!authorFamily || !reviewerFamily) {
    return {
      authorFamily,
      reviewerFamily,
      sameFamily: false,
      crossFamilyVerified: false,
    };
  }
  const sameFamily = authorFamily === reviewerFamily;
  return {
    authorFamily,
    reviewerFamily,
    sameFamily,
    crossFamilyVerified: !sameFamily,
  };
}

export type CrossFamilySkipReasonKind =
  | "missing_author_model"
  | "unknown_author_model"
  | "same_family"
  | "no_cross_family_available"
  | "unknown_reviewer_family";

function sanitizeModelLabel(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/[\r\n\t<>`]/g, " ")
    .replace(
      /\b(?:sk-or-v1-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{10,}|AQ\.[A-Za-z0-9._-]{8,}|AKIA[0-9A-Z]{16}|sp_(?:pat|inv)_[A-Za-z0-9_-]{6,})\b/g,
      "[REDACTED]"
    )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function buildCrossFamilySkipReason(params: {
  reason: CrossFamilySkipReasonKind;
  authorModel?: string | null;
  authorFamily?: string | null;
  reviewerModel?: string | null;
}): string {
  const safeAuthor = sanitizeModelLabel(params.authorModel);
  const safeAuthorFamily = sanitizeModelLabel(params.authorFamily);
  const safeReviewer = sanitizeModelLabel(params.reviewerModel);

  switch (params.reason) {
    case "missing_author_model":
      return "Cross-family review requested (differentFamilyOnly=true), but authorModel was not provided. Pass authorModel or set differentFamilyOnly=false. Returning $0 deterministic output.";
    case "unknown_author_model":
      return `Cross-family review requested (differentFamilyOnly=true), but authorModel '${safeAuthor || "unknown"}' could not be mapped to a known vendor family. Returning $0 deterministic output.`;
    case "same_family":
      return `Cross-family review requested (differentFamilyOnly=true), but resolved reviewer '${safeReviewer || "unknown"}' belongs to the same vendor family ('${safeAuthorFamily || "unknown"}') as authorModel. Configure a BYOK key for another vendor family or OpenRouter. Returning $0 deterministic output.`;
    case "unknown_reviewer_family":
      return `Cross-family review requested (differentFamilyOnly=true), but resolved reviewer '${safeReviewer || "unknown"}' could not be verified as a different vendor family from '${safeAuthorFamily || "unknown"}'. Returning $0 deterministic output.`;
    case "no_cross_family_available":
      return `Cross-family review requested (differentFamilyOnly=true), but no configured BYOK model from a different vendor family than '${safeAuthorFamily || "unknown"}' is available. Add another vendor or OpenRouter key. Returning $0 deterministic output.`;
  }
}
