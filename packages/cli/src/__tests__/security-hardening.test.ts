import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolveContainedRepoFile,
  resolveLocalGitDiff,
  runCliAsync,
  syncUatReportToCloud,
} from "../index.js";

describe("v3.0.9 Security Hardening (specprism CLI)", () => {
  it("rejects git option-injection baseRef values starting with '-'", () => {
    expect(() => resolveLocalGitDiff(process.cwd(), "--output=/tmp/pwn")).toThrow(
      /Invalid git base ref/i
    );
    expect(() => resolveLocalGitDiff(process.cwd(), "main..HEAD")).toThrow(
      /Invalid git base ref/i
    );
  });

  it("rejects non-loopback http:// apiUrl when sending bearer tokens", async () => {
    const res = await syncUatReportToCloud({
      apiUrl: "http://evil.example.com",
      projectId: "proj-1",
      token: "sp_pat_testtoken",
      rawReport: "{}",
    });
    expect(res.synced).toBe(false);
    expect(res.warning).toMatch(/Insecure API URL/i);
  });

  it("enforces realpathSync containment for repo-relative gate inputs and rejects traversal/symlinks", async () => {
    const root = mkdtempSync(join(tmpdir(), "specprism-gate-contain-"));
    const origCwd = process.cwd();
    const origError = console.error;
    const errors: string[] = [];
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const repoDir = join(root, "repo");
      const outsideDir = join(root, "outside");
      mkdirSync(join(repoDir, ".specprism"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const secretInv = join(outsideDir, "invariants.yaml");
      const secretClaims = join(outsideDir, "claims.txt");
      const secretDiff = join(outsideDir, "secret.diff");
      writeFileSync(secretInv, "project: secret\ninvariants: []\n", "utf8");
      writeFileSync(secretClaims, "secret claim\n", "utf8");
      writeFileSync(secretDiff, "diff --git a/a b/a\n", "utf8");

      const localInv = join(repoDir, ".specprism", "invariants.yaml");
      const localDiff = join(repoDir, "local.diff");
      writeFileSync(localInv, "project: ok\ninvariants: []\n", "utf8");
      writeFileSync(
        localDiff,
        "diff --git a/src/ui/a.ts b/src/ui/a.ts\n--- a/src/ui/a.ts\n+++ b/src/ui/a.ts\n@@ -1,1 +1,1 @@\n+export const x = 1;\n",
        "utf8"
      );

      // Valid repo-relative path resolves inside repoDir
      const okLocal = resolveContainedRepoFile(repoDir, ".specprism/invariants.yaml", "invariants");
      expect(okLocal.exists).toBe(true);

      // Filename starting with ".." inside repo is not misclassified as traversal
      const dotDotName = join(repoDir, "..notes.diff");
      writeFileSync(dotDotName, "diff --git a/a b/a\n", "utf8");
      expect(resolveContainedRepoFile(repoDir, "..notes.diff", "diff").exists).toBe(true);

      // Absolute path (e.g. $RUNNER_TEMP/specprism-pr-claims.txt) remains allowed
      expect(resolveContainedRepoFile(repoDir, secretClaims, "claims-file").exists).toBe(true);

      // Null byte rejected
      expect(() => resolveContainedRepoFile(repoDir, "a\0b.yaml", "invariants")).toThrow(
        /Refusing invalid invariants path/i
      );

      // Lexical traversal rejected for all gate file arguments
      expect(() =>
        resolveContainedRepoFile(repoDir, "../outside/invariants.yaml", "invariants")
      ).toThrow(/outside working directory/i);
      expect(() =>
        resolveContainedRepoFile(repoDir, "../outside/claims.txt", "claims-file")
      ).toThrow(/outside working directory/i);
      expect(() => resolveContainedRepoFile(repoDir, "../outside/secret.diff", "diff")).toThrow(
        /outside working directory/i
      );

      // Directory symlink / Windows junction escaping repoDir is rejected via realpathSync
      const linkDir = join(repoDir, "escape-link");
      symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
      expect(() =>
        resolveContainedRepoFile(repoDir, "escape-link/invariants.yaml", "invariants")
      ).toThrow(/symlink outside working directory/i);
      expect(() =>
        resolveContainedRepoFile(repoDir, "escape-link/claims.txt", "claims-file")
      ).toThrow(/symlink outside working directory/i);
      expect(() => resolveContainedRepoFile(repoDir, "escape-link/secret.diff", "diff")).toThrow(
        /symlink outside working directory/i
      );

      // CLI gate rejects traversal and symlink escapes with non-zero exit code
      process.chdir(repoDir);
      expect(
        await runCliAsync([
          "gate",
          "--invariants",
          "../outside/invariants.yaml",
          "--diff",
          "local.diff",
          "--no-llm",
        ])
      ).toBe(1);
      expect(
        await runCliAsync([
          "gate",
          "--invariants",
          "escape-link/invariants.yaml",
          "--diff",
          "local.diff",
          "--no-llm",
        ])
      ).toBe(1);
      expect(
        await runCliAsync([
          "gate",
          "--claims-file",
          "escape-link/claims.txt",
          "--diff",
          "local.diff",
          "--no-llm",
        ])
      ).toBe(1);
      expect(await runCliAsync(["gate", "--diff", "escape-link/secret.diff", "--no-llm"])).toBe(1);
      expect(errors.join("\n")).toMatch(/outside working directory/i);
      // Direct file symlink check when OS allows unprivileged file symlinks
      const fileLink = join(repoDir, "direct-link.yaml");
      let createdFileLink = false;
      try {
        symlinkSync(secretInv, fileLink, "file");
        createdFileLink = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }
      if (createdFileLink) {
        expect(() => resolveContainedRepoFile(repoDir, "direct-link.yaml", "invariants")).toThrow(
          /symlink outside working directory/i
        );
      }

      // Default .specprism/invariants.yaml symlink directory escape is also rejected
      rmSync(join(repoDir, ".specprism"), { recursive: true, force: true });
      symlinkSync(
        outsideDir,
        join(repoDir, ".specprism"),
        process.platform === "win32" ? "junction" : "dir"
      );
      expect(await runCliAsync(["gate", "--diff", "local.diff", "--no-llm"])).toBe(1);
    } finally {
      process.chdir(origCwd);
      console.error = origError;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps root and public-skill action.yml hardened, pinned, and in sync", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const cliPkg = JSON.parse(
      readFileSync(join(repoRoot, "packages", "cli", "package.json"), "utf8")
    ) as { version: string };
    const rootAction = readFileSync(join(repoRoot, "action.yml"), "utf8");
    const publicAction = readFileSync(join(repoRoot, "packages", "public-skill", "action.yml"), "utf8");
    const gateAction = readFileSync(
      join(repoRoot, "packages", "public-skill", "gate", "action.yml"),
      "utf8"
    );

    expect(rootAction).toBe(publicAction);
    expect(gateAction).toBe(publicAction);
    for (const content of [rootAction, publicAction, gateAction]) {
      expect(content).toContain(`specprism@${cliPkg.version}`);
      expect(content).not.toContain("specprism@latest");
      expect(content).toContain("-*|/*|*..*|*\\\\*");
      expect(content).toContain('if [ -L "$INPUT_INVARIANTS_PATH" ]; then');
      expect(content).toContain('[ ! -L "$INPUT_INVARIANTS_PATH" ]');
      expect(content).toContain("GATE_EXIT_CODE: ${{ steps.gate.outputs.exit_code }}");
      expect(content).not.toContain('run: exit "${{ steps.gate.outputs.exit_code }}"');
      expect(content).toContain("::error::mutate is 'true' but test-cmd is empty");
    }
  });
});
