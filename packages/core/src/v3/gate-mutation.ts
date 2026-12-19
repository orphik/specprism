import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  generateTargetedMutants,
  type TargetedMutant,
} from "../audit/mutation-sanity-runner.js";
import {
  type GateFinding,
  isTestFilePathV3,
  parseUnifiedDiffWithLineNumbers,
} from "./gate-deterministic.js";

export interface GenerateDiffScopedMutantsInput {
  filePath: string;
  sourceCode: string;
  changedLineNumbers: Set<number>;
  maxMutants?: number;
}

export interface RunDiffScopedMutationGateInput {
  gitDiff: string;
  cwd: string;
  testCommand?: string;
  maxMutants?: number;
  timeoutMs?: number;
  readFileFn?: (absPath: string) => string;
  writeFileFn?: (absPath: string, content: string) => void;
  runTestCommand?: (mutant: TargetedMutant) => { exitCode: number; output?: string };
}

export interface DiffScopedMutationGateResult {
  mutantsRun: number;
  killedMutants: number;
  survivingMutants: number;
  findings: GateFinding[];
}

export function generateDiffScopedMutants(
  input: GenerateDiffScopedMutantsInput
): TargetedMutant[] {
  const maxMutants = Math.max(1, Math.min(input.maxMutants ?? 5, 10));
  if (input.changedLineNumbers.size === 0) return [];

  const lines = input.sourceCode.split(/\r?\n/);
  const lineBreak = input.sourceCode.includes("\r\n") ? "\r\n" : "\n";
  const collected: TargetedMutant[] = [];
  const seenKeys = new Set<string>();

  const pushMutant = (m: Omit<TargetedMutant, "id">): void => {
    const key = `${m.lineNumber}:${m.mutatedLine}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    collected.push({
      id: `DMUT-${String(collected.length + 1).padStart(2, "0")}`,
      ...m,
    });
  };

  const isRust = /\.rs$/i.test(input.filePath);
  const firstCfgTestIdx = isRust
    ? lines.findIndex((l) => /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(l))
    : -1;
  const firstCfgTestLine = firstCfgTestIdx >= 0 ? firstCfgTestIdx + 1 : undefined;

  // 1. Targeted financial/guard boundary & condition mutations on changed production lines
  for (const lineNumber of [...input.changedLineNumbers].sort((a, b) => a - b)) {
    if (firstCfgTestLine !== undefined && lineNumber >= firstCfgTestLine) continue;
    const idx = lineNumber - 1;
    if (idx < 0 || idx >= lines.length) continue;
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }

    const strictGtZero = /(?<![=!<>])>\s*0\b/.exec(line);
    if (strictGtZero) {
      const mutatedLine = line.replace(strictGtZero[0], ">= 0");
      if (mutatedLine !== line) {
        const clone = [...lines];
        clone[idx] = mutatedLine;
        pushMutant({
          operator: "boundary_comparison_relax",
          lineNumber,
          originalLine: trimmed,
          mutatedLine: mutatedLine.trim(),
          mutatedSource: clone.join(lineBreak),
          rationale: "Relaxed '> 0' to '>= 0' on changed line to verify zero-value boundary tests fail.",
        });
      }
    }

    const strictLtZero = /(?<![=!<>])<\s*0\b/.exec(line);
    if (strictLtZero) {
      const mutatedLine = line.replace(strictLtZero[0], "<= 0");
      if (mutatedLine !== line) {
        const clone = [...lines];
        clone[idx] = mutatedLine;
        pushMutant({
          operator: "boundary_comparison_relax",
          lineNumber,
          originalLine: trimmed,
          mutatedLine: mutatedLine.trim(),
          mutatedSource: clone.join(lineBreak),
          rationale: "Relaxed '< 0' to '<= 0' on changed line to verify zero-value boundary tests fail.",
        });
      }
    }

    // Paren-free / multi-language guard lines (Rust, Go, Python, TS/JS)
    const isIfGuard = /^\s*(?:else\s+)?if\b/.test(line) && !/^\s*(?:else\s+)?if\s+let\b/.test(line);
    if (isIfGuard) {
      const negBareIf = /^(\s*(?:else\s+)?if\s+)(![a-zA-Z_][a-zA-Z0-9_.()\[\]]*)(\s*\{.*)$/.exec(line);
      if (negBareIf) {
        const mutatedLine = `${negBareIf[1]}false && (${negBareIf[2]})${negBareIf[3]}`;
        const clone = [...lines];
        clone[idx] = mutatedLine;
        pushMutant({
          operator: "guard_condition_invert",
          lineNumber,
          originalLine: trimmed,
          mutatedLine: mutatedLine.trim(),
          mutatedSource: clone.join(lineBreak),
          rationale: "Disabled negated guard branch to verify invariant/rejection test fails.",
        });
        continue;
      }

      const spacedCmp = /(?<![=!<>-])\s(>=|<=|>|<)\s(?![=>])/.exec(line);
      if (spacedCmp) {
        const op = spacedCmp[1]!;
        const flippedOp =
          op === ">=" ? ">" : op === ">" ? ">=" : op === "<=" ? "<" : "<=";
        const mutatedLine =
          line.slice(0, spacedCmp.index) +
          ` ${flippedOp} ` +
          line.slice(spacedCmp.index + spacedCmp[0].length);
        if (mutatedLine !== line) {
          const clone = [...lines];
          clone[idx] = mutatedLine;
          pushMutant({
            operator: "boundary_comparison_relax",
            lineNumber,
            originalLine: trimmed,
            mutatedLine: mutatedLine.trim(),
            mutatedSource: clone.join(lineBreak),
            rationale: `Flipped boundary comparison '${op}' -> '${flippedOp}' to verify exact threshold tests fail.`,
          });
          continue;
        }
      }

      const spacedEq = /(?<![=!<>])\s(==|!=)\s(?!=)/.exec(line);
      if (spacedEq) {
        const op = spacedEq[1]!;
        const flippedOp = op === "==" ? "!=" : "==";
        const mutatedLine =
          line.slice(0, spacedEq.index) +
          ` ${flippedOp} ` +
          line.slice(spacedEq.index + spacedEq[0].length);
        if (mutatedLine !== line) {
          const clone = [...lines];
          clone[idx] = mutatedLine;
          pushMutant({
            operator: "guard_condition_invert",
            lineNumber,
            originalLine: trimmed,
            mutatedLine: mutatedLine.trim(),
            mutatedSource: clone.join(lineBreak),
            rationale: `Inverted equality guard '${op}' -> '${flippedOp}' to verify invariant enforcement tests fail.`,
          });
        }
      }
    }
  }

  // 2. Reuse v2 targeted mutant generator filtered strictly to changed production lines
  const baseMutants = generateTargetedMutants({
    filePath: input.filePath,
    sourceCode: input.sourceCode,
    maxMutants: 8,
  });
  for (const mutant of baseMutants) {
    if (!input.changedLineNumbers.has(mutant.lineNumber)) continue;
    if (firstCfgTestLine !== undefined && mutant.lineNumber >= firstCfgTestLine) continue;
    pushMutant({
      operator: mutant.operator,
      lineNumber: mutant.lineNumber,
      originalLine: mutant.originalLine,
      mutatedLine: mutant.mutatedLine,
      mutatedSource: mutant.mutatedSource,
      rationale: mutant.rationale,
    });
  }

  return collected.slice(0, maxMutants);
}

export function runDiffScopedMutationGate(
  input: RunDiffScopedMutationGateInput
): DiffScopedMutationGateResult {
  const maxMutants = Math.max(1, Math.min(input.maxMutants ?? 5, 10));
  const timeoutMs =
    input.timeoutMs ?? (/\bcargo\b/i.test(input.testCommand ?? "") ? 60_000 : 15_000);
  const parsedFiles = parseUnifiedDiffWithLineNumbers(input.gitDiff);
  const findings: GateFinding[] = [];
  let mutantsRun = 0;
  let killedMutants = 0;
  let survivingMutants = 0;

  const readFile = input.readFileFn ?? ((p: string) => readFileSync(p, "utf8"));
  const writeFile = input.writeFileFn ?? ((p: string, c: string) => writeFileSync(p, c, "utf8"));

  const canRun = Boolean(input.runTestCommand || input.testCommand?.trim());
  if (!canRun) {
    return { mutantsRun: 0, killedMutants: 0, survivingMutants: 0, findings: [] };
  }

  for (const file of parsedFiles) {
    if (mutantsRun >= maxMutants) break;
    if (file.isDeleted || isTestFilePathV3(file.filePath)) continue;
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(file.filePath)) continue;

    const absPath = resolve(input.cwd, file.filePath);
    if (!input.readFileFn && !existsSync(absPath)) continue;

    const originalSource = readFile(absPath);
    const changedLines = new Set(file.addedLines.map((l) => l.lineNumber));
    const remainingBudget = maxMutants - mutantsRun;
    const mutants = generateDiffScopedMutants({
      filePath: file.filePath,
      sourceCode: originalSource,
      changedLineNumbers: changedLines,
      maxMutants: remainingBudget,
    });

    for (const mutant of mutants) {
      mutantsRun += 1;
      let exitCode = 1;
      try {
        writeFile(absPath, mutant.mutatedSource);
        if (input.runTestCommand) {
          exitCode = input.runTestCommand(mutant).exitCode;
        } else {
          try {
            execSync(input.testCommand!, {
              cwd: input.cwd,
              timeout: timeoutMs,
              stdio: "pipe",
            });
            exitCode = 0;
          } catch {
            exitCode = 1;
          }
        }
      } finally {
        writeFile(absPath, originalSource);
      }

      if (exitCode === 0) {
        survivingMutants += 1;
        findings.push({
          id: `L2-${survivingMutants}`,
          layer: 2,
          severity: "block",
          category: "mutant_survived",
          file: file.filePath,
          line: mutant.lineNumber,
          evidence: `Mutant survived (${mutant.operator}): '${mutant.originalLine}' -> '${mutant.mutatedLine}' still passed tests.`,
          failureScenario: mutant.rationale,
          minimalFix: `Add a deterministic assertion in the test suite that fails when line ${mutant.lineNumber} is mutated.`,
        });
      } else {
        killedMutants += 1;
      }
    }
  }

  return {
    mutantsRun,
    killedMutants,
    survivingMutants,
    findings,
  };
}
