import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { CritiquePostureModeSchema } from "../posture/critique-posture.js";

export const InvariantCategorySchema = z.enum([
  "auth",
  "money_math",
  "concurrency",
  "api_contract",
  "test_integrity",
  "bloat",
]);
export type InvariantCategory = z.infer<typeof InvariantCategorySchema>;

export const InvariantSeveritySchema = z.enum(["block", "warn"]);
export type InvariantSeverity = z.infer<typeof InvariantSeveritySchema>;

export const InvariantRuleSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^INV-\d{3}$/, "Invariant ID must match INV-NNN (e.g. INV-001)."),
  category: InvariantCategorySchema,
  severity: InvariantSeveritySchema,
  paths: z.array(z.string().trim().min(1).max(200)).min(1).max(20).default(["**"]),
  rule: z
    .string()
    .trim()
    .min(10, "Invariant rule must be at least 10 characters.")
    .max(280, "Invariant rule must be 280 characters or fewer."),
  forbid_patterns: z
    .array(z.string().min(1).max(160, "forbid_patterns regex must be 160 characters or fewer."))
    .max(12)
    .optional(),
  require_negative_test: z.boolean().default(false),
  rationale: z.string().trim().max(240).optional(),
});
export type InvariantRule = z.infer<typeof InvariantRuleSchema>;

export const AssumptionStatusSchema = z.enum(["unverified", "verified"]);
export type AssumptionStatus = z.infer<typeof AssumptionStatusSchema>;

export const AssumptionRuleSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^ASM-\d{3}$/, "Assumption ID must match ASM-NNN (e.g. ASM-001)."),
  paths: z.array(z.string().trim().min(1).max(200)).min(1).max(20).default(["**"]),
  claim: z
    .string()
    .trim()
    .min(10, "Assumption claim must be at least 10 characters.")
    .max(280, "Assumption claim must be 280 characters or fewer."),
  status: AssumptionStatusSchema.default("unverified"),
  observed_value: z.string().trim().max(240).optional(),
  source: z.string().trim().max(240).optional(),
});
export type AssumptionRule = z.infer<typeof AssumptionRuleSchema>;

export const InvariantsFileSchema = z.object({
  version: z.literal(1),
  project: z.string().trim().min(1).max(80),
  posture: CritiquePostureModeSchema.default("adversarial"),
  max_pr_findings: z.number().int().min(1).max(5).default(3),
  require_subsystem_coverage: z.boolean().default(false),
  append_only_tables: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  assumptions: z.array(AssumptionRuleSchema).max(30).optional(),
  invariants: z.array(InvariantRuleSchema).max(50),
});
export type InvariantsFile = z.infer<typeof InvariantsFileSchema>;

const MAX_FORBID_PATTERN_LENGTH = 160;
const MAX_QUANTIFIER_BOUND = 100;
const MAX_UNBOUNDED_QUANTIFIERS = 3;
const LOOKAROUND_RX = /\(\?[=!<]/;
const ADJACENT_UNBOUNDED_RX =
  /\.\*\.\*|\.\+\.\+|\\s\*\\s\*|\\s\+\\s\+|\\w\*\\w\*|\\w\+\\w\+|\[[^\]]+\][*+]\[[^\]]+\][*+]/;

function hasUnescapedBackreference(pattern: string): boolean {
  let backslashes = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (backslashes % 2 === 1 && ch >= "1" && ch <= "9") {
      return true;
    }
    backslashes = 0;
  }
  return false;
}

function hasExcessiveQuantifierBound(pattern: string): boolean {
  const rx = /\{(\d+)(?:,(\d*))?\}/g;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(pattern)) !== null) {
    const min = Number(m[1]);
    const max = m[2] ? Number(m[2]) : min;
    if (min > MAX_QUANTIFIER_BOUND || max > MAX_QUANTIFIER_BOUND) {
      return true;
    }
  }
  return false;
}

export function assertSafeForbidPattern(ruleId: string, pattern: string): void {
  if (pattern.length > MAX_FORBID_PATTERN_LENGTH) {
    throw new Error(
      `Unsafe regex in ${ruleId} forbid_patterns: exceeds ${MAX_FORBID_PATTERN_LENGTH} character limit.`
    );
  }
  if (hasUnescapedBackreference(pattern)) {
    throw new Error(
      `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): backreferences are disallowed to prevent catastrophic backtracking (ReDoS).`
    );
  }
  if (LOOKAROUND_RX.test(pattern)) {
    throw new Error(
      `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): lookarounds are disallowed to prevent catastrophic backtracking (ReDoS).`
    );
  }
  if (hasExcessiveQuantifierBound(pattern)) {
    throw new Error(
      `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): repetition bound exceeds ${MAX_QUANTIFIER_BOUND}.`
    );
  }
  if (ADJACENT_UNBOUNDED_RX.test(pattern)) {
    throw new Error(
      `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): consecutive unbounded quantifiers risk catastrophic backtracking (ReDoS).`
    );
  }

  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let charClassStart = -1;
  let unboundedQuantifierCount = 0;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]" && i > charClassStart + 1) {
        inCharClass = false;
        charClassStart = -1;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      charClassStart = i;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === ")") {
      const group = stack.pop();
      const next = pattern[i + 1];
      if (group && (next === "+" || next === "*" || next === "{" || next === "?")) {
        if (group.hasQuantifier || group.hasAlternation) {
          throw new Error(
            `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): nested quantifier or quantified alternation risks catastrophic backtracking (ReDoS).`
          );
        }
      }
      if (group && group.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) {
        stack[stack.length - 1]!.hasAlternation = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{" || ch === "?") {
      if (ch === "+" || ch === "*") {
        unboundedQuantifierCount += 1;
      } else if (ch === "{") {
        const rest = pattern.slice(i);
        if (/^\{\d+,\s*\}/.test(rest)) {
          unboundedQuantifierCount += 1;
        }
      }
      if (unboundedQuantifierCount > MAX_UNBOUNDED_QUANTIFIERS) {
        throw new Error(
          `Unsafe regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): too many unbounded quantifiers risk polynomial backtracking (ReDoS).`
        );
      }
      for (const frame of stack) {
        frame.hasQuantifier = true;
      }
    }
  }

  try {
    new RegExp(pattern);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid regex in ${ruleId} forbid_patterns (${JSON.stringify(pattern)}): ${msg}`
    );
  }
}

export function assertValidForbidPatterns(file: InvariantsFile): void {
  for (const inv of file.invariants) {
    for (const pattern of inv.forbid_patterns ?? []) {
      assertSafeForbidPattern(inv.id, pattern);
    }
  }
}

export function assertValidRulePatterns(rules: InvariantRule[]): void {
  for (const inv of rules) {
    for (const pattern of inv.forbid_patterns ?? []) {
      assertSafeForbidPattern(inv.id, pattern);
    }
  }
}

export function parseInvariantsYaml(rawYaml: string): InvariantsFile {
  const parsedRaw = parseYaml(rawYaml.replace(/^\uFEFF/, ""), {
    maxAliasCount: 10,
    uniqueKeys: true,
  }) as unknown;
  const result = InvariantsFileSchema.parse(parsedRaw);
  assertValidForbidPatterns(result);
  return result;
}

export function serializeInvariantsYaml(file: InvariantsFile): string {
  const validated = InvariantsFileSchema.parse(file);
  assertValidForbidPatterns(validated);
  return stringifyYaml(validated, { lineWidth: 110 });
}

function normalizePosixPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^[ab]\//, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function matchSegmentWildcard(text: string, pattern: string): boolean {
  const n = text.length;
  const m = pattern.length;
  let prev = new Array<boolean>(m + 1).fill(false);
  prev[0] = true;
  for (let j = 1; j <= m; j += 1) {
    prev[j] = pattern[j - 1] === "*" ? prev[j - 1]! : false;
  }
  for (let i = 1; i <= n; i += 1) {
    const curr = new Array<boolean>(m + 1).fill(false);
    const tc = text[i - 1]!;
    for (let j = 1; j <= m; j += 1) {
      const pc = pattern[j - 1]!;
      if (pc === "*") {
        curr[j] = curr[j - 1]! || prev[j]!;
      } else if (pc === "?" || pc === tc) {
        curr[j] = prev[j - 1]!;
      }
    }
    prev = curr;
  }
  return prev[m]!;
}

function collapseDoubleStars(segments: string[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === "**" && out[out.length - 1] === "**") continue;
    out.push(seg);
  }
  return out;
}

export function matchGlobPath(filePath: string, glob: string): boolean {
  const normFile = normalizePosixPath(filePath);
  if (!normFile) return false;
  const normGlob = normalizePosixPath(glob);
  if (normGlob === "**" || normGlob === "**/*") return true;

  const fileSegs = normFile.split("/").filter(Boolean);
  const globSegs = collapseDoubleStars(normGlob.split("/").filter(Boolean));
  const n = fileSegs.length;
  const m = globSegs.length;
  let prev = new Array<boolean>(m + 1).fill(false);
  prev[0] = true;
  for (let j = 1; j <= m; j += 1) {
    prev[j] = globSegs[j - 1] === "**" ? prev[j - 1]! : false;
  }
  for (let i = 1; i <= n; i += 1) {
    const curr = new Array<boolean>(m + 1).fill(false);
    const fSeg = fileSegs[i - 1]!;
    for (let j = 1; j <= m; j += 1) {
      const gSeg = globSegs[j - 1]!;
      if (gSeg === "**") {
        curr[j] = curr[j - 1]! || prev[j]!;
      } else if (gSeg.includes("*")) {
        curr[j] = prev[j - 1]! && matchSegmentWildcard(fSeg, gSeg);
      } else {
        curr[j] = prev[j - 1]! && matchSegmentWildcard(fSeg, gSeg);
      }
    }
    prev = curr;
  }
  return prev[m]!;
}

export function matchInvariantsForFiles(
  file: InvariantsFile,
  filePaths: string[]
): InvariantRule[] {
  const normalizedFiles = filePaths.map(normalizePosixPath).filter(Boolean);
  if (normalizedFiles.length === 0) return [];
  return file.invariants.filter((rule) =>
    normalizedFiles.some((fp) => rule.paths.some((glob) => matchGlobPath(fp, glob)))
  );
}

export function matchAssumptionsForFiles(
  file: InvariantsFile,
  filePaths: string[]
): AssumptionRule[] {
  const assumptions = file.assumptions ?? [];
  if (assumptions.length === 0) return [];
  const normalizedFiles = filePaths.map(normalizePosixPath).filter(Boolean);
  if (normalizedFiles.length === 0) return [];
  return assumptions.filter((asm) =>
    normalizedFiles.some((fp) => asm.paths.some((glob) => matchGlobPath(fp, glob)))
  );
}

export function appendOrUpdateInvariant(
  file: InvariantsFile,
  rule: InvariantRule
): InvariantsFile {
  const validatedRule = InvariantRuleSchema.parse(rule);
  for (const pattern of validatedRule.forbid_patterns ?? []) {
    assertSafeForbidPattern(validatedRule.id, pattern);
  }
  const idx = file.invariants.findIndex((existing) => existing.id === validatedRule.id);
  const nextInvariants =
    idx >= 0
      ? file.invariants.map((existing, i) => (i === idx ? validatedRule : existing))
      : [...file.invariants, validatedRule];
  return InvariantsFileSchema.parse({
    ...file,
    invariants: nextInvariants,
  });
}
