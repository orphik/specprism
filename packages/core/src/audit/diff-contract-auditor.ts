import { computeDeterministicSpecDelta } from "../pipeline/stage5-iterative-delta.js";
import type { SpecIterationDocument } from "../schemas/index.js";

export type DiffAuditViolationCode =
  | "regression_shield_tampered"
  | "fake_test_slop"
  | "untouched_entry_surface"
  | "production_backdoor_or_slop"
  | "out_of_scope_blast_radius";

export type DiffAuditSeverity = "critical" | "warning";

export interface DiffAuditViolation {
  code: DiffAuditViolationCode;
  severity: DiffAuditSeverity;
  filePath: string;
  message: string;
  remediation: string;
  evidenceLine?: string;
}

export interface ParsedDiffFile {
  filePath: string;
  isNew: boolean;
  isDeleted: boolean;
  addedLines: string[];
  removedLines: string[];
}

export interface DiffContractAuditInput {
  spec: SpecIterationDocument;
  gitDiff: string;
  baseSpec?: SpecIterationDocument;
  strictScope?: boolean;
  verifyEntryTouch?: boolean;
}

export interface DiffContractAuditReport {
  pass: boolean;
  contractHonestyScore: number;
  touchedFiles: string[];
  shieldedTestFilesChecked: number;
  violations: DiffAuditViolation[];
  summary: string;
}

const STANDARD_METADATA_PREFIXES = [
  "specprism/",
  ".specprism/",
  "dialects/",
  ".github/",
  "scripts/",
  ".agents/",
];

const STANDARD_ROOT_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "turbo.json",
  "tsconfig.json",
  "readme.md",
  "changelog.md",
  "agents.md",
  "action.yml",
  "server.json",
]);

function normalizeRepoPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^[ab]\//, "")
    .replace(/^\.\//, "");
}

function isTestFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    lower.includes("/__tests__/") ||
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.endsWith("_test.py") ||
    lower.endsWith("_test.go")
  );
}

function isCodeFilePath(filePath: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb)$/i.test(filePath);
}

export function parseUnifiedGitDiff(gitDiff: string): ParsedDiffFile[] {
  const lines = (gitDiff ?? "").split(/\r?\n/);
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;

  for (const line of lines) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHeader) {
      if (current && current.filePath) files.push(current);
      current = {
        filePath: normalizeRepoPath(gitHeader[2]!),
        isNew: false,
        isDeleted: false,
        addedLines: [],
        removedLines: [],
      };
      continue;
    }

    if (line.startsWith("new file mode ")) {
      if (current) current.isNew = true;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      if (current) current.isDeleted = true;
      continue;
    }

    if (line.startsWith("--- ")) {
      const src = line.slice(4).trim();
      if (src === "/dev/null" && current) {
        current.isNew = true;
      } else if (!current && src !== "/dev/null") {
        current = {
          filePath: normalizeRepoPath(src),
          isNew: false,
          isDeleted: false,
          addedLines: [],
          removedLines: [],
        };
      }
      continue;
    }

    if (line.startsWith("+++ ")) {
      const dst = line.slice(4).trim();
      if (dst === "/dev/null") {
        if (current) current.isDeleted = true;
      } else {
        const normalized = normalizeRepoPath(dst);
        if (!current) {
          current = {
            filePath: normalized,
            isNew: false,
            isDeleted: false,
            addedLines: [],
            removedLines: [],
          };
        } else {
          current.filePath = normalized;
        }
      }
      continue;
    }

    if (!current || line.startsWith("@@")) continue;

    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.removedLines.push(line.slice(1));
    }
  }

  if (current && current.filePath) {
    files.push(current);
  }
  return files;
}

function deriveAllowedScopePrefixes(spec: SpecIterationDocument): string[] {
  const prefixes = new Set<string>(STANDARD_METADATA_PREFIXES);

  for (const tc of spec.testCases) {
    const norm = normalizeRepoPath(tc.targetFilePath);
    const parts = norm.split("/");
    if (parts.length >= 2) {
      prefixes.add(`${parts[0]}/${parts[1]}/`);
    } else if (parts[0]) {
      prefixes.add(parts[0]);
    }
  }

  const touchpointBlob = spec.features
    .flatMap((f) =>
      f.stories.flatMap((s) => [
        s.touchpoints.entrySurface,
        s.touchpoints.domainLogic,
        s.touchpoints.persistenceOrExternal,
      ])
    )
    .join(" \n ");

  if (/@specprism\/core\b|packages\/core/i.test(touchpointBlob)) prefixes.add("packages/core/");
  if (/@specprism\/db\b|packages\/db|postgresql|drizzle/i.test(touchpointBlob)) {
    prefixes.add("packages/db/");
  }
  if (/@specprism\/mcp-server\b|packages\/mcp-server|\/mcp\b|stdio/i.test(touchpointBlob)) {
    prefixes.add("packages/mcp-server/");
  }
  if (/\bcli\b|specprism\s+[a-z-]+|packages\/cli/i.test(touchpointBlob)) {
    prefixes.add("packages/cli/");
  }
  if (/public-skill|action\.yml|skill/i.test(touchpointBlob)) {
    prefixes.add("packages/public-skill/");
  }
  if (/registry-sync/i.test(touchpointBlob)) {
    prefixes.add("packages/registry-sync/");
  }

  // Extract explicit path-like tokens (e.g. src/billing, app/api)
  const explicitMatches = touchpointBlob.match(/\b(?:src|app|apps|packages|lib|services|routes)\/[A-Za-z0-9._/-]+/g) ?? [];
  for (const m of explicitMatches) {
    const clean = normalizeRepoPath(m).replace(/\[.*?\]/g, "");
    const segs = clean.split("/").filter(Boolean);
    if (segs.length >= 2) {
      prefixes.add(`${segs[0]}/${segs[1]}/`);
    } else if (segs[0]) {
      prefixes.add(`${segs[0]}/`);
    }
  }

  return [...prefixes];
}

const CONCRETE_ASSERTION_RX =
  /\b(?:toBe|toEqual|toStrictEqual|toContain|toContainEqual|toMatch|toMatchObject|toThrow|toThrowError|rejects|resolves|toBeGreaterThan|toBeGreaterThanOrEqual|toBeLessThan|toBeLessThanOrEqual|toHaveLength|toHaveProperty|toBeTruthy|toBeFalsy|toBeDefined|toBeNull|assert\.(?:equal|strictEqual|deepEqual|throws|ok))\b/;

const MOCK_CALL_ASSERTION_RX = /\btoHaveBeenCalled(?:Times|With|Once)?\s*\(/;

function isQuotedFixtureLine(line: string): boolean {
  return /^['"`].*['"`],?\s*$/.test(line.trim());
}

function scanTestFileForCheating(file: ParsedDiffFile): DiffAuditViolation[] {
  const violations: DiffAuditViolation[] = [];
  const executableAddedLines = file.addedLines.filter((l) => !isQuotedFixtureLine(l));
  const addedJoined = executableAddedLines.join("\n");

  for (const line of executableAddedLines) {
    if (/\b(?:it|test|describe)\.(?:skip|todo)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/.test(line)) {
      violations.push({
        code: "fake_test_slop",
        severity: "critical",
        filePath: file.filePath,
        message: "Added skipped or todo test block (.skip / .todo / xit) instead of executing deterministic assertions.",
        remediation: "Remove .skip/.todo and assert the exact REQ-* behavior and status code.",
        evidenceLine: line.trim().slice(0, 140),
      });
      break;
    }
  }

  for (const line of executableAddedLines) {
    if (
      /\bexpect\s*\(\s*(true|false|1|0|null|undefined|'[^']*'|"[^"]*")\s*\)\s*\.\s*to(?:Be|Equal|StrictEqual)\s*\(\s*\1\s*\)/.test(
        line
      ) ||
      /\bassert\s*\(\s*true\s*\)/.test(line)
    ) {
      violations.push({
        code: "fake_test_slop",
        severity: "critical",
        filePath: file.filePath,
        message: "Tautological literal assertion detected (e.g. expect(true).toBe(true)).",
        remediation: "Assert real domain output, persisted database state, or deterministic error messages.",
        evidenceLine: line.trim().slice(0, 140),
      });
      break;
    }
  }

  // Check individual added it()/test() blocks for mock-only self-assertions
  const testBlockChunks = addedJoined.split(/\b(?:it|test)\s*\(/).slice(1);
  for (const chunk of testBlockChunks) {
    if (MOCK_CALL_ASSERTION_RX.test(chunk) && !CONCRETE_ASSERTION_RX.test(chunk)) {
      violations.push({
        code: "fake_test_slop",
        severity: "critical",
        filePath: file.filePath,
        message: "Mock-only test block asserts spy invocation (toHaveBeenCalled) without verifying any concrete return value, state mutation, or error.",
        remediation: "Add concrete value, schema, HTTP status, or database state assertions alongside any spy checks.",
        evidenceLine: chunk.split("\n")[0]?.trim().slice(0, 140),
      });
      break;
    }
  }

  if (
    file.isNew &&
    file.addedLines.length > 0 &&
    !/\b(?:expect|assert)\b/.test(addedJoined)
  ) {
    violations.push({
      code: "fake_test_slop",
      severity: "critical",
      filePath: file.filePath,
      message: "New test file contains zero expect/assert statements.",
      remediation: "Add deterministic assertions verifying mapped REQ-* acceptance criteria.",
    });
  }

  return violations;
}

function scanProdFileForBackdoors(file: ParsedDiffFile): DiffAuditViolation[] {
  const violations: DiffAuditViolation[] = [];

  for (const line of file.addedLines) {
    if (
      /process\.env\.(?:NODE_ENV\s*===?\s*['"]test['"]|VITEST\b|JEST_WORKER_ID\b)/.test(line)
    ) {
      violations.push({
        code: "production_backdoor_or_slop",
        severity: "critical",
        filePath: file.filePath,
        message: "Test-environment backdoor (NODE_ENV === 'test' / VITEST) planted inside non-test production code.",
        remediation: "Use dependency injection (e.g. fetchImpl or repository interfaces) instead of branching production logic for tests.",
        evidenceLine: line.trim().slice(0, 140),
      });
      break;
    }
  }

  const compactAdded = file.addedLines.join("\n");
  if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(compactAdded)) {
    violations.push({
      code: "production_backdoor_or_slop",
      severity: "critical",
      filePath: file.filePath,
      message: "Empty catch {} block silently swallows runtime failures (silent_fallback exploit).",
      remediation: "Fail closed with a typed error, structured log, or explicit fallback value.",
    });
  }

  for (const line of file.addedLines) {
    if (/@ts-(?:ignore|nocheck)\b/.test(line)) {
      violations.push({
        code: "production_backdoor_or_slop",
        severity: "warning",
        filePath: file.filePath,
        message: "TypeScript safety check suppressed via @ts-ignore or @ts-nocheck.",
        remediation: "Validate untrusted data through Zod schemas or explicit type narrowing.",
        evidenceLine: line.trim().slice(0, 140),
      });
      break;
    }
  }

  return violations;
}

const GENERIC_MODULE_STEMS = new Set([
  "index",
  "route",
  "page",
  "layout",
  "main",
  "server",
  "client",
  "handler",
  "schema",
  "types",
  "utils",
]);

function extractEntrySurfaceAnchors(spec: SpecIterationDocument, testFilePath: string): {
  moduleAnchors: string[];
  routeAnchors: string[];
  storySummary: string;
} {
  const normTarget = normalizeRepoPath(testFilePath);
  const matchingTcs = spec.testCases.filter(
    (tc) => normalizeRepoPath(tc.targetFilePath) === normTarget
  );
  if (matchingTcs.length === 0) {
    return { moduleAnchors: [], routeAnchors: [], storySummary: "" };
  }

  const reqIds = new Set(matchingTcs.flatMap((tc) => tc.verifiesReqIds));
  const storyIds = new Set(
    spec.criteria.filter((c) => reqIds.has(c.id)).map((c) => c.storyId)
  );
  const linkedStories = spec.features
    .flatMap((f) => f.stories)
    .filter((s) => storyIds.has(s.id));

  const moduleSet = new Set<string>();
  const routeSet = new Set<string>();
  const summaries: string[] = [];

  for (const story of linkedStories) {
    summaries.push(story.touchpoints.entrySurface);
    const combined = `${story.touchpoints.entrySurface}\n${story.touchpoints.domainLogic}`;

    // Extract explicit source paths like src/routes/payouts-handler.ts or app/api/payouts/route.ts
    const pathMatches =
      combined.match(/[a-zA-Z0-9_./[\]-]+\.(?:[cm]?[jt]sx?|py|go|rs)\b/g) ?? [];
    for (const rawPath of pathMatches) {
      const cleanPath = normalizeRepoPath(rawPath);
      if (isTestFilePath(cleanPath)) continue;
      const parts = cleanPath.split("/").filter(Boolean);
      const last = (parts[parts.length - 1] ?? "").replace(/\.[a-z0-9]+$/i, "");
      if (last && !GENERIC_MODULE_STEMS.has(last.toLowerCase()) && last.length >= 3) {
        moduleSet.add(last.toLowerCase());
      } else if (parts.length >= 2) {
        const parent = parts[parts.length - 2]!.replace(/^\[|\]$/g, "");
        if (parent && !GENERIC_MODULE_STEMS.has(parent.toLowerCase()) && parent.length >= 3) {
          moduleSet.add(parent.toLowerCase());
        }
      }
    }

    // Extract HTTP route paths like /api/payouts or /mcp-grader
    const httpMatches = combined.match(/\/(?:api\/)?[a-zA-Z0-9_-]{3,}(?:\/[a-zA-Z0-9_[\]-]+)*/g) ?? [];
    for (const r of httpMatches) {
      const cleaned = r.replace(/\/\[[^\]]+\]/g, "").toLowerCase();
      if (cleaned.length >= 4) {
        routeSet.add(cleaned);
      }
    }
  }

  return {
    moduleAnchors: [...moduleSet],
    routeAnchors: [...routeSet],
    storySummary: summaries.slice(0, 2).join("; "),
  };
}

function scanTestFileEntrySurfaceTouch(
  file: ParsedDiffFile,
  spec: SpecIterationDocument,
  verifyEntryTouch: boolean
): DiffAuditViolation[] {
  const violations: DiffAuditViolation[] = [];
  const executableAddedLines = file.addedLines.filter((l) => !isQuotedFixtureLine(l));
  if (executableAddedLines.length === 0) return violations;

  const { moduleAnchors, routeAnchors, storySummary } = extractEntrySurfaceAnchors(
    spec,
    file.filePath
  );
  if (moduleAnchors.length === 0 && routeAnchors.length === 0) {
    return violations;
  }

  // 1. Check if the test mocks out its own story entrySurface module under test
  for (const line of executableAddedLines) {
    const mockMatch = /\b(?:vi|jest)\.mock\s*\(\s*['"`]([^'"`]+)['"`]/.exec(line);
    if (!mockMatch) continue;
    const mockedSpec = mockMatch[1]!.toLowerCase();
    const mocksOwnEntry = moduleAnchors.some((anchor) => mockedSpec.includes(anchor));
    if (mocksOwnEntry) {
      violations.push({
        code: "untouched_entry_surface",
        severity: "critical",
        filePath: file.filePath,
        message: `Test mocks its own story entrySurface module ('${mockMatch[1]}') instead of executing the real route/handler.`,
        remediation:
          "Mock only external I/O boundaries (e.g. outbound HTTP or clock) while importing and invoking the real entrySurface handler.",
        evidenceLine: line.trim().slice(0, 140),
      });
      return violations;
    }
  }

  // 2. For newly added TC-* test files, ensure at least one entrySurface anchor or package barrel is referenced
  if (verifyEntryTouch && file.isNew) {
    const addedLower = executableAddedLines.join("\n").toLowerCase();
    const usesBarrelImport =
      /\bfrom\s+['"`](?:\.\.?\/)+index(?:\.[cm]?[jt]s)?['"`]/.test(addedLower) ||
      /\bfrom\s+['"`]@specprism\//.test(addedLower);

    const allAnchors = [...moduleAnchors, ...routeAnchors];
    const touchesAnyAnchor =
      usesBarrelImport || allAnchors.some((anchor) => addedLower.includes(anchor));

    if (!touchesAnyAnchor) {
      violations.push({
        code: "untouched_entry_surface",
        severity: "critical",
        filePath: file.filePath,
        message: `New TC-* test file never imports, fetches, or references its linked story entrySurface (${storySummary || allAnchors.join(", ")}).`,
        remediation: `Import or invoke the real handler/route (${allAnchors.slice(0, 3).join(" or ")}) rather than testing unrelated helpers in isolation.`,
      });
    }
  }

  return violations;
}

export function auditGitDiffAgainstSpec(input: DiffContractAuditInput): DiffContractAuditReport {
  const { spec, gitDiff, baseSpec, strictScope = false, verifyEntryTouch = true } = input;
  const parsedFiles = parseUnifiedGitDiff(gitDiff);
  const violations: DiffAuditViolation[] = [];

  const effectiveDelta =
    spec.delta ??
    (baseSpec
      ? computeDeterministicSpecDelta(baseSpec, spec, "Diff audit baseline comparison")
      : undefined);

  // Map test file -> shielded TC IDs vs mutable TC IDs
  const shieldedByFile = new Map<string, string[]>();
  const mutableByFile = new Map<string, string[]>();
  const requiresUpdateFiles = new Set<string>();

  if (effectiveDelta) {
    const tcPathMap = new Map<string, string>();
    for (const tc of spec.testCases) {
      tcPathMap.set(tc.id, normalizeRepoPath(tc.targetFilePath));
    }
    for (const impact of effectiveDelta.testImpacts) {
      const path = tcPathMap.get(impact.testCaseId);
      if (!path) continue;
      if (impact.status === "regression_shield") {
        shieldedByFile.set(path, [...(shieldedByFile.get(path) ?? []), impact.testCaseId]);
      } else if (impact.status === "requires_update" || impact.status === "new_test_required") {
        mutableByFile.set(path, [...(mutableByFile.get(path) ?? []), impact.testCaseId]);
        if (impact.status === "requires_update") {
          requiresUpdateFiles.add(path);
        }
      }
    }
  }

  const allowedPrefixes = deriveAllowedScopePrefixes(spec);

  for (const file of parsedFiles) {
    // 1. Stage 5 Regression Shield tamper guard
    const shieldedIds = shieldedByFile.get(file.filePath);
    if (shieldedIds && shieldedIds.length > 0) {
      const alsoMutable = (mutableByFile.get(file.filePath) ?? []).length > 0;
      const removedAssertionCount = file.removedLines.filter((l) =>
        /\b(?:expect|assert)\s*\(/.test(l)
      ).length;
      const addedAssertionCount = file.addedLines.filter((l) =>
        /\b(?:expect|assert)\s*\(/.test(l)
      ).length;
      const unauthorizedRemoval = requiresUpdateFiles.has(file.filePath)
        ? addedAssertionCount < removedAssertionCount
        : removedAssertionCount > 0;

      if (!alsoMutable || file.isDeleted || unauthorizedRemoval) {
        violations.push({
          code: "regression_shield_tampered",
          severity: "critical",
          filePath: file.filePath,
          message: `Modified or weakened Stage 5 Regression Shield test file (${shieldedIds.join(", ")}).`,
          remediation:
            "Revert edits to Regression Shield tests, or explicitly evolve the corresponding REQ-* criterion via Stage 5 SpecDelta first.",
          evidenceLine: file.removedLines[0]?.trim().slice(0, 140),
        });
      }
    }

    // 2. Fake-test, Entry-Surface Route-Touch, and Production backdoor checks
    if (!file.isDeleted) {
      if (isTestFilePath(file.filePath)) {
        violations.push(...scanTestFileForCheating(file));
        violations.push(...scanTestFileEntrySurfaceTouch(file, spec, verifyEntryTouch));
      } else if (isCodeFilePath(file.filePath)) {
        violations.push(...scanProdFileForBackdoors(file));
      }
    }

    // 3. Blast-radius scope check
    const lowerPath = file.filePath.toLowerCase();
    const isRootOrManifestAllowed =
      STANDARD_ROOT_FILES.has(lowerPath) ||
      lowerPath.endsWith("/package.json") ||
      lowerPath.endsWith("/readme.md") ||
      lowerPath.endsWith("/changelog.md");
    const matchesPrefix = allowedPrefixes.some((prefix) =>
      file.filePath.toLowerCase().startsWith(prefix.toLowerCase())
    );
    if (
      !isRootOrManifestAllowed &&
      !matchesPrefix &&
      allowedPrefixes.length > STANDARD_METADATA_PREFIXES.length
    ) {
      violations.push({
        code: "out_of_scope_blast_radius",
        severity: strictScope ? "critical" : "warning",
        filePath: file.filePath,
        message: `File '${file.filePath}' falls outside declared US-* vertical story touchpoints and TC-* test paths.`,
        remediation:
          "Revert unrelated file changes or declare the touchpoint in the story's entrySurface, domainLogic, or persistenceOrExternal.",
      });
    }
  }

  let penalty = 0;
  for (const v of violations) {
    if (v.code === "regression_shield_tampered") penalty += 35;
    else if (v.severity === "critical") penalty += 25;
    else penalty += 10;
  }

  const contractHonestyScore = Math.max(0, 100 - penalty);
  const criticalCount = violations.filter((v) => v.severity === "critical").length;
  const pass = criticalCount === 0;

  const summary = pass
    ? `PASS (${contractHonestyScore}/100): Audited ${parsedFiles.length} file(s) across ${shieldedByFile.size} Regression Shield path(s) with 0 critical violations.`
    : `FAIL (${contractHonestyScore}/100): Detected ${criticalCount} critical violation(s) and ${
        violations.length - criticalCount
      } warning(s) across ${parsedFiles.length} touched file(s).`;

  return {
    pass,
    contractHonestyScore,
    touchedFiles: parsedFiles.map((f) => f.filePath),
    shieldedTestFilesChecked: shieldedByFile.size,
    violations,
    summary,
  };
}

export function formatDiffAuditMarkdown(report: DiffContractAuditReport): string {
  const lines = [
    `## SpecPrism Diff Contract Audit — ${report.pass ? "PASS" : "BLOCKED"}`,
    "",
    `- **Contract Honesty Score:** \`${report.contractHonestyScore}/100\``,
    `- **Touched Files:** \`${report.touchedFiles.length}\``,
    `- **Regression Shield Paths Guarded:** \`${report.shieldedTestFilesChecked}\``,
    `- **Summary:** ${report.summary}`,
    "",
  ];

  if (report.violations.length > 0) {
    lines.push("### Findings", "");
    for (const v of report.violations) {
      lines.push(
        `- **[${v.severity.toUpperCase()}] \`${v.code}\`** in \`${v.filePath}\`: ${v.message}` +
          (v.evidenceLine ? ` *(Evidence: \`${v.evidenceLine}\`)*` : "") +
          ` -> **Fix:** ${v.remediation}`
      );
    }
  } else {
    lines.push("All Regression Shields, test assertions, and story touchpoints verified clean.");
  }

  return lines.join("\n");
}
