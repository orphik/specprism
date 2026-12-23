import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveMutantTimeoutMs, runDiffScopedMutationGate } from "../v3/gate-mutation.js";

const SOURCE = [
  "exports.f = function f(a) {",
  "  if (a > 0) {",
  "    return 1;",
  "  }",
  "  return 2;",
  "};",
  "",
].join("\n");

const DIFF = [
  "diff --git a/f.cjs b/f.cjs",
  "--- a/f.cjs",
  "+++ b/f.cjs",
  "@@ -2,1 +2,1 @@",
  "+  if (a > 0) {",
].join("\n");

const NO_LOGIC_DIFF = DIFF.replace("@@ -2,1 +2,1 @@", "@@ -5,1 +5,1 @@").replace(
  "+  if (a > 0) {",
  "+  return 2;"
);

describe("mutation gate baseline run on unchanged code", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "specprism-baseline-"));
    writeFileSync(join(dir, "f.cjs"), SOURCE, "utf8");
    writeFileSync(
      join(dir, "check.cjs"),
      'const { f } = require("./f.cjs");\nif (f(1) !== 1 || f(0) !== 2 || f(-1) !== 2) process.exit(1);\n',
      "utf8"
    );
  });

  afterEach(() => {
    expect(readFileSync(join(dir, "f.cjs"), "utf8")).toBe(SOURCE);
    // On Windows a timed-out command can hold the folder until its child exits.
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const run = (testCommand: string, timeoutMs?: number, gitDiff = DIFF) =>
    runDiffScopedMutationGate({
      gitDiff,
      cwd: dir,
      testCommand,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });

  it("throws when the test command does not exist", () => {
    expect(() => run("specprism-no-such-command-xyz")).toThrow(/failed on the unchanged code/);
  });

  it("throws when the tests already fail without any mutation", () => {
    expect(() => run('node -e "process.exit(1)"')).toThrow(/failed on the unchanged code \(exit 1\)/);
  });

  it("throws when the tests cannot finish within --timeout-ms on unchanged code", () => {
    expect(() => run('node -e "setTimeout(() => {}, 4000)"', 1_500)).toThrow(
      /did not finish within 1\.5s on the unchanged code/
    );
  });

  it("still counts mutants as killed when real tests catch them", () => {
    const res = run("node check.cjs");
    expect(res.mutantsRun).toBeGreaterThan(0);
    expect(res.killedMutants).toBe(res.mutantsRun);
    expect(res.findings).toEqual([]);
  });

  it("still blocks when weak tests miss the mutants", () => {
    const res = run("node --version");
    expect(res.mutantsRun).toBeGreaterThan(0);
    expect(res.survivingMutants).toBe(res.mutantsRun);
    expect(res.findings[0]?.category).toBe("mutant_survived");
  });

  it("judges a passing suite by its exit code even when it prints several megabytes", () => {
    const res = run("node -e \"process.stdout.write('x'.repeat(3e6))\"");
    expect(res.mutantsRun).toBeGreaterThan(0);
    expect(res.survivingMutants).toBe(res.mutantsRun);
  });

  it("does not run the test command when there is nothing to mutate", () => {
    expect(run("specprism-no-such-command-xyz", undefined, NO_LOGIC_DIFF).mutantsRun).toBe(0);
  });

  it("gives mutants at least three times the baseline duration unless --timeout-ms is set", () => {
    expect(resolveMutantTimeoutMs({ defaultMs: 60_000, baselineMs: 58_000 })).toBe(174_000);
    expect(resolveMutantTimeoutMs({ defaultMs: 15_000, baselineMs: 900 })).toBe(15_000);
    expect(resolveMutantTimeoutMs({ explicitMs: 5_000, defaultMs: 15_000, baselineMs: 4_000 })).toBe(5_000);
  });
});
