import { execSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { maskStringsAndComments } from "../audit/code-masker.js";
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
  const maskedLines = maskStringsAndComments(input.sourceCode, input.filePath).split(/\r?\n/);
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
    const maskedLine = maskedLines[idx] ?? "";
    const trimmed = line.trim();
    if (!maskedLine.trim()) {
      continue;
    }

    const strictGtZero = /(?<![=!<>])>\s*0\b/.exec(maskedLine);
    if (strictGtZero) {
      const mutatedLine =
        line.slice(0, strictGtZero.index) +
        ">= 0" +
        line.slice(strictGtZero.index + strictGtZero[0].length);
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

    const strictLtZero = /(?<![=!<>])<\s*0\b/.exec(maskedLine);
    if (strictLtZero) {
      const mutatedLine =
        line.slice(0, strictLtZero.index) +
        "<= 0" +
        line.slice(strictLtZero.index + strictLtZero[0].length);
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
    const isIfGuard =
      /^\s*(?:else\s+)?if\b/.test(maskedLine) && !/^\s*(?:else\s+)?if\s+let\b/.test(maskedLine);
    if (isIfGuard) {
      const negBareIf = /^(\s*(?:else\s+)?if\s+)(![a-zA-Z_][a-zA-Z0-9_.()\[\]]*)(\s*\{.*)$/.exec(
        maskedLine
      );
      if (negBareIf) {
        const condStart = negBareIf[1]!.length;
        const condEnd = condStart + negBareIf[2]!.length;
        const mutatedLine =
          line.slice(0, condStart) +
          "false && (" +
          line.slice(condStart, condEnd) +
          ")" +
          line.slice(condEnd);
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

      const spacedCmp = /(?<![=!<>-])\s(>=|<=|>|<)\s(?![=>])/.exec(maskedLine);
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

      const spacedEq = /(?<![=!<>])\s(==|!=)\s(?!=)/.exec(maskedLine);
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

/** Upper bound for the baseline run when no explicit timeout is given. */
const BASELINE_MAX_MS = 600_000;

/**
 * A mutant that times out counts as killed, so the limit must leave room for a normal run.
 * An explicit timeout wins, because the baseline has already finished within it.
 */
export function resolveMutantTimeoutMs(input: {
  explicitMs?: number;
  defaultMs: number;
  baselineMs: number;
}): number {
  return input.explicitMs ?? Math.max(input.defaultMs, Math.ceil(input.baselineMs * 3));
}

export function runDiffScopedMutationGate(
  input: RunDiffScopedMutationGateInput
): DiffScopedMutationGateResult {
  const maxMutants = Math.max(1, Math.min(input.maxMutants ?? 5, 10));
  const defaultTimeoutMs = /\bcargo\b/i.test(input.testCommand ?? "") ? 60_000 : 15_000;
  let mutantTimeoutMs: number | undefined;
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

  const resolveSafeTargetPath = (cwd: string, relFilePath: string): string | null => {
    if (!relFilePath || isAbsolute(relFilePath) || /^[A-Za-z]:/.test(relFilePath)) {
      return null;
    }
    const normalized = relFilePath.replace(/\\/g, "/");
    if (normalized.split("/").includes("..")) {
      return null;
    }
    const resolvedCwd = resolve(cwd);
    const absCandidate = resolve(resolvedCwd, normalized);
    const relCheck = relative(resolvedCwd, absCandidate);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
      return null;
    }
    if (!input.readFileFn) {
      if (!existsSync(absCandidate)) return null;
      const realCwd = realpathSync(resolvedCwd);
      const realTarget = realpathSync(absCandidate);
      const realRel = relative(realCwd, realTarget);
      if (realRel.startsWith("..") || isAbsolute(realRel)) {
        return null;
      }
      return realTarget;
    }
    return absCandidate;
  };

  const runBaseline = (absPath: string, originalSource: string): number => {
    const limitMs = input.timeoutMs ?? BASELINE_MAX_MS;
    // Rewrite the file unchanged so compiled languages rebuild here as they will for each mutant.
    writeFile(absPath, originalSource);
    const startedAt = Date.now();
    try {
      execSync(input.testCommand!, {
        cwd: input.cwd,
        env: buildChildEnv(),
        timeout: limitMs,
        stdio: "ignore",
      });
    } catch (err: unknown) {
      const errObj = err as { code?: string; status?: number | null };
      const reason =
        errObj?.code === "ETIMEDOUT"
          ? `did not finish within ${limitMs / 1000}s on the unchanged code`
          : `failed on the unchanged code (${typeof errObj?.status === "number" ? `exit ${errObj.status}` : (errObj?.code ?? "no exit code")})`;
      throw new Error(
        `Mutation checks did not run: the test command ${reason}: ${input.testCommand}. It must pass before mutants can be tested.`
      );
    }
    return Date.now() - startedAt;
  };

  for (const file of parsedFiles) {
    if (mutantsRun >= maxMutants) break;
    if (file.isDeleted || isTestFilePathV3(file.filePath)) continue;
    if (!/\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(file.filePath)) continue;

    const absPath = resolveSafeTargetPath(input.cwd, file.filePath);
    if (!absPath) continue;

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
      if (!input.runTestCommand && mutantTimeoutMs === undefined) {
        mutantTimeoutMs = resolveMutantTimeoutMs({
          explicitMs: input.timeoutMs,
          defaultMs: defaultTimeoutMs,
          baselineMs: runBaseline(absPath, originalSource),
        });
      }
      mutantsRun += 1;
      let exitCode = 1;
      let restored = false;
      const restore = () => {
        if (!restored) {
          restored = true;
          try {
            writeFile(absPath, originalSource);
          } catch {
            // Best-effort restore
          }
        }
      };
      const onSignal = () => {
        restore();
      };
      if (!input.writeFileFn) {
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
      }
      try {
        writeFile(absPath, mutant.mutatedSource);
        if (input.runTestCommand) {
          exitCode = input.runTestCommand(mutant).exitCode;
        } else {
          try {
            execSync(input.testCommand!, {
              cwd: input.cwd,
              env: buildChildEnv(),
              timeout: mutantTimeoutMs,
              stdio: "ignore",
            });
            exitCode = 0;
          } catch (err: unknown) {
            const errObj = err as { code?: string; status?: number | null };
            if (errObj?.code === "ENOENT" || errObj?.status === 127) {
              throw new Error(
                `Mutation gate test command failed to execute (${errObj.code ?? `exit ${errObj.status}`}): ${input.testCommand}`
              );
            }
            exitCode = typeof errObj?.status === "number" ? errObj.status : 1;
          }
        }
      } finally {
        restore();
        if (!input.writeFileFn) {
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
        }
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
