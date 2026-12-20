import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SpecIterationDocument } from "../schemas/index.js";
import { maskStringsAndComments } from "./code-masker.js";

export type MutationOperatorKind =
  | "status_code_flip"
  | "guard_condition_invert"
  | "boundary_comparison_relax"
  | "boolean_outcome_flip";

export interface TargetedMutant {
  id: string;
  operator: MutationOperatorKind;
  lineNumber: number;
  originalLine: string;
  mutatedLine: string;
  mutatedSource: string;
  rationale: string;
}

export interface MutantExecutionResult {
  mutantId: string;
  operator: MutationOperatorKind;
  lineNumber: number;
  status: "killed" | "survived";
  originalLine: string;
  mutatedLine: string;
  rationale: string;
}

export interface MutationSanityReport {
  pass: boolean;
  targetFilePath: string;
  totalMutants: number;
  killedMutants: number;
  survivingMutants: number;
  mutationKillScore: number;
  results: MutantExecutionResult[];
  summary: string;
}

export interface GenerateTargetedMutantsInput {
  filePath: string;
  sourceCode: string;
  maxMutants?: number;
}

export interface RunTargetedMutationSanityInput {
  spec?: SpecIterationDocument;
  targetFilePath: string;
  testCommand?: string;
  maxMutants?: number;
  timeoutMs?: number;
  runTestCommand?: (mutant: TargetedMutant) => { exitCode: number; output?: string };
}

export function generateTargetedMutants(input: GenerateTargetedMutantsInput): TargetedMutant[] {
  const maxMutants = Math.max(1, Math.min(input.maxMutants ?? 3, 8));
  const lines = input.sourceCode.split(/\r?\n/);
  const maskedLines = maskStringsAndComments(input.sourceCode, input.filePath).split(/\r?\n/);
  const lineBreak = input.sourceCode.includes("\r\n") ? "\r\n" : "\n";
  const candidates: Array<Omit<TargetedMutant, "id">> = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const maskedLine = maskedLines[idx] ?? "";
    const trimmed = line.trim();
    if (!maskedLine.trim()) {
      continue;
    }

    // 1. Flip HTTP error guard status codes (400/401/403/404/409/422/429/500 -> 200)
    const statusMatch = /\bstatus\s*:\s*(400|401|403|404|409|422|429|500)\b/.exec(maskedLine);
    if (statusMatch) {
      const mutatedLine =
        line.slice(0, statusMatch.index) +
        "status: 200" +
        line.slice(statusMatch.index + statusMatch[0].length);
      if (mutatedLine !== line) {
        const clone = [...lines];
        clone[idx] = mutatedLine;
        candidates.push({
          operator: "status_code_flip",
          lineNumber: idx + 1,
          originalLine: trimmed,
          mutatedLine: mutatedLine.trim(),
          mutatedSource: clone.join(lineBreak),
          rationale: `Flipped HTTP guard status ${statusMatch[1]} -> 200 to verify negative/security test fails.`,
        });
        continue;
      }
    }

    // 2. Disable negated guard branch: if (!expr) -> if (false && !expr)
    const negIfMatch = /^(\s*if\s*\(\s*)(![^)]+)(\)\s*.*)$/.exec(maskedLine);
    if (negIfMatch) {
      const condStart = negIfMatch[1]!.length;
      const condEnd = condStart + negIfMatch[2]!.length;
      const mutatedLine =
        line.slice(0, condStart) +
        "false && (" +
        line.slice(condStart, condEnd) +
        ")" +
        line.slice(condEnd);
      const clone = [...lines];
      clone[idx] = mutatedLine;
      candidates.push({
        operator: "guard_condition_invert",
        lineNumber: idx + 1,
        originalLine: trimmed,
        mutatedLine: mutatedLine.trim(),
        mutatedSource: clone.join(lineBreak),
        rationale: "Disabled negated guard branch to verify missing-auth/invalid-input test fails.",
      });
      continue;
    }

    // 3. Relax numeric upper/lower boundary check inside an if (...) condition
    if (/\bif\s*\(/.test(maskedLine)) {
      const cmpMatch = /(\b[a-zA-Z_$][a-zA-Z0-9_$.]*\s*)(>=|>|<=|<)(\s*\d+(?:\.\d+)?\b)/.exec(
        maskedLine
      );
      if (cmpMatch) {
        const op = cmpMatch[2]!;
        const replacementBound = op.startsWith(">") ? "999999999" : "-999999999";
        const mutatedLine =
          line.slice(0, cmpMatch.index) +
          `${cmpMatch[1]}${op} ${replacementBound}` +
          line.slice(cmpMatch.index + cmpMatch[0].length);
        if (mutatedLine !== line) {
          const clone = [...lines];
          clone[idx] = mutatedLine;
          candidates.push({
            operator: "boundary_comparison_relax",
            lineNumber: idx + 1,
            originalLine: trimmed,
            mutatedLine: mutatedLine.trim(),
            mutatedSource: clone.join(lineBreak),
            rationale: "Relaxed numeric boundary threshold to verify upper/lower bound test fails.",
          });
          continue;
        }
      }
    }

    // 4. Flip explicit boolean contract fields (ok/pass/valid/allowed: true <-> false)
    const boolMatch = /\b(ok|pass|valid|allowed)\s*:\s*(true|false)\b/.exec(maskedLine);
    if (boolMatch) {
      const flipped = boolMatch[2] === "true" ? "false" : "true";
      const mutatedLine =
        line.slice(0, boolMatch.index) +
        `${boolMatch[1]}: ${flipped}` +
        line.slice(boolMatch.index + boolMatch[0].length);
      if (mutatedLine !== line) {
        const clone = [...lines];
        clone[idx] = mutatedLine;
        candidates.push({
          operator: "boolean_outcome_flip",
          lineNumber: idx + 1,
          originalLine: trimmed,
          mutatedLine: mutatedLine.trim(),
          mutatedSource: clone.join(lineBreak),
          rationale: `Flipped '${boolMatch[1]}: ${boolMatch[2]}' -> '${flipped}' to verify concrete payload assertions.`,
        });
      }
    }
  }

  return candidates.slice(0, maxMutants).map((c, i) => ({
    id: `MUT-${String(i + 1).padStart(3, "0")}`,
    ...c,
  }));
}

export function runTargetedMutationSanity(
  input: RunTargetedMutationSanityInput
): MutationSanityReport {
  const { targetFilePath, maxMutants = 3, timeoutMs = 30_000 } = input;
  if (!existsSync(targetFilePath)) {
    throw new Error(`Target source file not found for mutation sanity: ${targetFilePath}`);
  }

  const originalSource = readFileSync(targetFilePath, "utf8");
  const mutants = generateTargetedMutants({
    filePath: targetFilePath,
    sourceCode: originalSource,
    maxMutants,
  });

  if (mutants.length === 0) {
    return {
      pass: true,
      targetFilePath,
      totalMutants: 0,
      killedMutants: 0,
      survivingMutants: 0,
      mutationKillScore: 100,
      results: [],
      summary: `SKIPPED (100/100): No mutable guardrails detected in ${targetFilePath}.`,
    };
  }

  const SECRET_ENV_KEY_RX =
    /(?:^DATABASE_URL$|_API_KEY$|_SECRET$|_TOKEN$|_ENCRYPTION_KEY$|_PRIVATE_KEY$|_PASSWORD$)/i;
  const buildChildEnv = (): NodeJS.ProcessEnv => {
    const clean: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (SECRET_ENV_KEY_RX.test(k)) continue;
      clean[k] = v;
    }
    return clean;
  };

  const executeTest =
    input.runTestCommand ??
    (() => {
      if (!input.testCommand?.trim()) {
        throw new Error("testCommand or runTestCommand is required for runTargetedMutationSanity.");
      }
      try {
        const out = execSync(input.testCommand, {
          cwd: dirname(targetFilePath),
          env: buildChildEnv(),
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: timeoutMs,
        });
        return { exitCode: 0, output: out };
      } catch (err: unknown) {
        const errObj = err as { code?: string; status?: number | null };
        if (errObj?.code === "ENOENT" || errObj?.status === 127) {
          throw new Error(
            `Mutation sanity test command failed to execute (${errObj.code ?? `exit ${errObj.status}`}): ${input.testCommand}`
          );
        }
        const status =
          typeof err === "object" && err !== null && "status" in err && typeof err.status === "number"
            ? err.status
            : 1;
        return { exitCode: status || 1 };
      }
    });

  const results: MutantExecutionResult[] = [];
  const restore = () => {
    try {
      writeFileSync(targetFilePath, originalSource, "utf8");
    } catch {
      // Best-effort restore
    }
  };
  const onSignal = () => {
    restore();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    for (const mutant of mutants) {
      writeFileSync(targetFilePath, mutant.mutatedSource, "utf8");
      const outcome = executeTest(mutant);
      // Restore immediately after each probe as well as in the outer finally block
      writeFileSync(targetFilePath, originalSource, "utf8");

      const killed = outcome.exitCode !== 0;
      results.push({
        mutantId: mutant.id,
        operator: mutant.operator,
        lineNumber: mutant.lineNumber,
        status: killed ? "killed" : "survived",
        originalLine: mutant.originalLine,
        mutatedLine: mutant.mutatedLine,
        rationale: mutant.rationale,
      });
    }
  } finally {
    restore();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }

  const killedMutants = results.filter((r) => r.status === "killed").length;
  const survivingMutants = results.length - killedMutants;
  const mutationKillScore = Math.round((killedMutants / results.length) * 100);
  const pass = survivingMutants === 0;

  const summary = pass
    ? `PASS (${mutationKillScore}/100): All ${killedMutants}/${results.length} targeted SHALL mutant(s) were caught and killed by tests.`
    : `FAIL (${mutationKillScore}/100): ${survivingMutants}/${results.length} targeted mutant(s) SURVIVED (green-CI illusion — tests stayed green when code broke).`;

  return {
    pass,
    targetFilePath,
    totalMutants: results.length,
    killedMutants,
    survivingMutants,
    mutationKillScore,
    results,
    summary,
  };
}

export function formatMutationSanityMarkdown(report: MutationSanityReport): string {
  const lines = [
    `## SpecPrism Targeted SHALL Mutation Sanity — ${report.pass ? "PASS" : "SURVIVING MUTANTS"}`,
    "",
    `- **Target Source:** \`${report.targetFilePath}\``,
    `- **Mutation Kill Score:** \`${report.mutationKillScore}/100\` (\`${report.killedMutants}/${report.totalMutants}\` killed)`,
    `- **Summary:** ${report.summary}`,
    "",
  ];

  if (report.results.length > 0) {
    lines.push("### Probes Executed", "");
    for (const r of report.results) {
      lines.push(
        `- **[${r.status === "killed" ? "KILLED ✓" : "SURVIVED ✕"}] \`${r.mutantId}\` (\`${r.operator}\` L${r.lineNumber})**: \`${r.originalLine}\` -> \`${r.mutatedLine}\` — ${r.rationale}`
      );
    }
  }

  return lines.join("\n");
}
