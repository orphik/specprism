import { z } from "zod";
import {
  type InvariantRule,
  type InvariantsFile,
  matchGlobPath,
  matchInvariantsForFiles,
} from "./invariants-schema.js";

export const GateFindingCategorySchema = z.enum([
  "invariant_violation",
  "missing_negative_test",
  "assertion_weakened",
  "fake_test_slop",
  "target_module_mocked",
  "swallowed_error",
  "sensitive_or_secret_leak",
  "mutant_survived",
  "security_or_auth_hole",
  "state_concurrency_or_math_bug",
  "egregious_bloat",
  "uncovered_subsystem",
  "blocking_io_in_async",
  "cross_env_mixing",
  "claim_mismatch",
  "unverified_assumption",
  "unbounded_persistence",
]);
export type GateFindingCategory = z.infer<typeof GateFindingCategorySchema>;

export const GateFindingSchema = z.object({
  id: z.string().min(1),
  layer: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  severity: z.enum(["block", "warn"]),
  category: GateFindingCategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  invariantId: z.string().optional(),
  evidence: z.string().min(1),
  failureScenario: z.string().min(1),
  minimalFix: z.string().min(1),
});
export type GateFinding = z.infer<typeof GateFindingSchema>;

export interface DiffAddedLine {
  lineNumber: number;
  text: string;
  hunkHeader?: string;
}

export interface ParsedDiffFileWithLines {
  filePath: string;
  isNew: boolean;
  isDeleted: boolean;
  addedLines: DiffAddedLine[];
  removedLines: string[];
}

export interface DeterministicGateInput {
  gitDiff: string;
  invariants?: InvariantsFile;
}

export interface DeterministicGateResult {
  parsedFiles: ParsedDiffFileWithLines[];
  matchedInvariants: InvariantRule[];
  findings: GateFinding[];
}

const SECRET_FILE_RX = /(?:^|\/)\.env(?:\.[A-Za-z0-9_-]+)?$|(?:^|\/)id_rsa$/i;
const WORKFLOW_FILE_RX = /^\.github\/workflows\/.+\.ya?ml$/i;
const HARDCODED_SECRET_RX =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16})\b/;

const CONCRETE_ASSERTION_RX =
  /\b(?:expect\s*\(|assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects|ok|match)\s*\(|toThrow|toBe\s*\(|toEqual\s*\(|toStrictEqual\s*\(|(?:debug_|prop_)?assert(?:_eq|_ne)?!\s*\()/;
const NEGATIVE_TEST_TOKEN_RX =
  /\b(?:400|401|403|404|409|422|429|500|toThrow|toThrowError|rejects|reject|error|invalid|denied|unauthorized|forbidden|fail|failed|false|null|NaN|is_err|unwrap_err|should_panic|exceeds|panic)\b|\bErr\s*\(/i;

const FAKE_TEST_SLOP_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\b(?:it|test|describe)\.(?:skip|todo)\s*\(/, label: "Skipped or TODO test added" },
  { rx: /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBe\s*\(\s*true\s*\)/, label: "Tautological expect(true).toBe(true)" },
  { rx: /\bexpect\s*\(\s*1\s*\)\s*\.\s*toBe\s*\(\s*1\s*\)/, label: "Tautological expect(1).toBe(1)" },
  {
    rx: /\b(?:it|test)\s*\(\s*['"`][^'"`]+['"`]\s*,\s*(?:async\s*)?\(\s*\)\s*=>\s*\{\s*\}\s*\)/,
    label: "Empty test body added",
  },
  { rx: /#\[\s*ignore\b/, label: "Ignored Rust test (#[ignore]) added" },
  { rx: /\b(?:assert|debug_assert|prop_assert)!\s*\(\s*true\s*\)/, label: "Tautological Rust assert!(true)" },
  {
    rx: /\b(?:assert_eq|prop_assert_eq)!\s*\(\s*(?:true\s*,\s*true|1\s*,\s*1|0\s*,\s*0)\s*\)/,
    label: "Tautological Rust assert_eq!",
  },
];

const SWALLOWED_ERROR_RX =
  /\bcatch(?:\s*\([^)]*\))?\s*\{\s*(?:return\s+(?:true|200|null|undefined)\s*;?\s*)?\}|\bErr\s*\([^)]*\)\s*=>\s*(?:\{\s*\}|\(\s*\)|Ok\s*\(\s*\(\s*\)\s*\))/;
const MOCK_CALL_RX = /\b(?:vi|jest)\.mock\s*\(\s*['"`]([^'"`]+)['"`]/;
const RUST_CFG_TEST_RX = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const RUST_TEST_ATTR_RX = /#\[\s*test\s*\]/;

const IGNORED_SUBSYSTEM_DIR_RX =
  /(?:^|\/)(?:tests?|__tests__|docs?|public|components|ui|styles|assets|fixtures|examples|scripts|migrations|\.github|\.specprism)(?:\/|$)/i;
const UI_EXT_RX = /\.(?:tsx|jsx|css|scss|less|html|svg)$/i;
const SUBSYSTEM_MIN_NEW_FILES = 3;
const SUBSYSTEM_MIN_ADDED_LINES = 150;

const TS_SYNC_IO_RX =
  /\b(?:readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|existsSync|execSync|execFileSync|spawnSync)\s*\(/;
const RUST_BLOCKING_IO_RX =
  /\bstd::fs::(?:read|read_to_string|write|create_dir|create_dir_all|remove_file|remove_dir|remove_dir_all|metadata|read_dir)\s*\(|\bstd::thread::sleep\s*\(|\brusqlite::Connection::open(?:_with_flags|_in_memory)?\s*\(|\b(?:conn|connection|db|sqlite|tx|guard)\.(?:execute|execute_batch|prepare|prepare_cached|query_row|query_map)\s*\(/;
const PY_BLOCKING_IO_RX = /\btime\.sleep\s*\(/;
const SPAWN_BLOCKING_RX = /\bspawn_blocking\s*\(/;

const ASYNC_HEADER_TS_RUST_RX =
  /\basync\s+(?:fn|function|move)\b|\basync\s*(?:\([^)]*\)|[A-Za-z0-9_]+)\s*=>\s*\{/;
const SYNC_FN_HEADER_TS_RUST_RX = /^(?:pub(?:\([^)]*\))?\s+|export\s+|default\s+|static\s+|const\s+)*(?:fn|function)\s+[A-Za-z_]/;
const ASYNC_DEF_PY_RX = /^(\s*)async\s+def\s+[A-Za-z_]/;
const SYNC_DEF_PY_RX = /^(\s*)def\s+[A-Za-z_]/;

const URL_EXTRACT_RX = /\b((?:https?|wss?):\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s'"`),;>]*)?)/gi;
const IGNORED_URL_HOST_RX =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|example\.(?:com|org|net)|(?:www\.)?github\.com|raw\.githubusercontent\.com|(?:docs|www|status)\..+|schemas\..+|(?:www\.)?w3\.org|json-schema\.org|accounts\.google\.com|oauth2\.googleapis\.com|openidconnect\.googleapis\.com|api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|openrouter\.ai)$/i;
const NON_PROD_HOST_TOKEN_RX = /(?:^|[.-])(?:demo|sandbox|staging|stage|testnet|devnet|paper|local|dev)(?:[.-]|$)/i;
const KNOWN_LIVE_MARKET_OR_PAYMENT_ROOTS = new Set<string>([
  "kalshi.com",
  "kalshi.co",
  "coinbase.com",
  "binance.com",
  "binance.us",
  "kraken.com",
  "bybit.com",
  "okx.com",
  "deribit.com",
  "hyperliquid.xyz",
  "polymarket.com",
  "stripe.com",
]);

function extractRootDomain(hostname: string): string {
  const parts = hostname.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  return parts.slice(-2).join(".");
}

function isRustFile(filePath: string): boolean {
  return /\.rs$/i.test(filePath);
}

function isPythonFile(filePath: string): boolean {
  return /\.py$/i.test(filePath);
}

function isTsJsFile(filePath: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(filePath);
}

function isBareCatchAllGlob(glob: string): boolean {
  const clean = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return clean === "**" || clean === "**/*";
}

export function findBlockingIoInAsync(file: ParsedDiffFileWithLines, rustInlineTestStart?: number): DiffAddedLine | null {
  const rust = isRustFile(file.filePath);
  const py = isPythonFile(file.filePath);
  const tsJs = isTsJsFile(file.filePath);
  if (!rust && !py && !tsJs) return null;

  const callRx = rust ? RUST_BLOCKING_IO_RX : py ? PY_BLOCKING_IO_RX : TS_SYNC_IO_RX;
  let lastHunk: string | undefined;
  let inAsync = false;
  let pendingAsyncOpenBrace = false;
  let asyncDepth = 0;
  let asyncStartIndent = 0;
  let inSpawnBlocking = false;
  let spawnBlockingDepth = 0;
  let pyAsyncIndent = -1;

  for (const added of file.addedLines) {
    if (rustInlineTestStart !== undefined && added.lineNumber >= rustInlineTestStart) {
      continue;
    }
    if (added.hunkHeader !== lastHunk) {
      lastHunk = added.hunkHeader;
      if (py) {
        if (lastHunk && /\basync\s+def\b/.test(lastHunk)) {
          pyAsyncIndent = 0;
          inAsync = true;
        } else {
          pyAsyncIndent = -1;
          inAsync = false;
        }
      } else {
        if (lastHunk && ASYNC_HEADER_TS_RUST_RX.test(lastHunk)) {
          inAsync = true;
          pendingAsyncOpenBrace = false;
          asyncDepth = 1;
          asyncStartIndent = 0;
        } else {
          inAsync = false;
          pendingAsyncOpenBrace = false;
          asyncDepth = 0;
          asyncStartIndent = 0;
        }
        inSpawnBlocking = false;
        spawnBlockingDepth = 0;
      }
    }

    const raw = added.text;
    const trimmed = raw.trim();
    if (!trimmed || isCommentLine(raw, file.filePath)) continue;

    if (py) {
      const indent = raw.length - raw.trimStart().length;
      if (ASYNC_DEF_PY_RX.test(raw)) {
        inAsync = true;
        pyAsyncIndent = indent;
        continue;
      }
      if (SYNC_DEF_PY_RX.test(raw) && (!inAsync || indent <= pyAsyncIndent)) {
        inAsync = false;
        pyAsyncIndent = -1;
        continue;
      }
      if (inAsync && indent <= pyAsyncIndent && !trimmed.startsWith("@")) {
        inAsync = false;
        pyAsyncIndent = -1;
      }
      if (inAsync && callRx.test(stripQuotedStringLiterals(raw))) {
        return added;
      }
      continue;
    }

    const indent = raw.length - raw.trimStart().length;
    const codeOnly = stripQuotedStringLiterals(raw);
    const opens = (codeOnly.match(/\{/g) ?? []).length;
    const closes = (codeOnly.match(/\}/g) ?? []).length;

    if (ASYNC_HEADER_TS_RUST_RX.test(codeOnly)) {
      if (opens === 0) {
        inAsync = true;
        pendingAsyncOpenBrace = true;
        asyncDepth = 0;
        asyncStartIndent = indent;
      } else {
        const net = opens - closes;
        asyncStartIndent = indent;
        pendingAsyncOpenBrace = false;
        if (net <= 0) {
          inAsync = false;
          asyncDepth = 0;
        } else {
          inAsync = true;
          asyncDepth = net;
        }
      }
      continue;
    }

    if (!inAsync) {
      continue;
    }

    if (SYNC_FN_HEADER_TS_RUST_RX.test(trimmed) && indent <= asyncStartIndent) {
      inAsync = false;
      pendingAsyncOpenBrace = false;
      asyncDepth = 0;
      inSpawnBlocking = false;
      spawnBlockingDepth = 0;
      continue;
    }

    if (pendingAsyncOpenBrace) {
      if (opens > 0) {
        pendingAsyncOpenBrace = false;
        const net = opens - closes;
        if (net <= 0) {
          inAsync = false;
          asyncDepth = 0;
        } else {
          asyncDepth = net;
        }
      }
      continue;
    }

    if (rust && SPAWN_BLOCKING_RX.test(codeOnly)) {
      inSpawnBlocking = true;
      spawnBlockingDepth = Math.max(1, opens - closes);
      asyncDepth += opens - closes;
      continue;
    }

    if (inSpawnBlocking) {
      spawnBlockingDepth += opens - closes;
      asyncDepth += opens - closes;
      if (spawnBlockingDepth <= 0) {
        inSpawnBlocking = false;
        spawnBlockingDepth = 0;
      }
      continue;
    }

    if (callRx.test(codeOnly)) {
      return added;
    }

    asyncDepth += opens - closes;
    if (asyncDepth <= 0) {
      inAsync = false;
      pendingAsyncOpenBrace = false;
      asyncDepth = 0;
    }
  }

  return null;
}

export function detectCrossEnvUrlMixing(
  files: Array<{ filePath: string; lines: Array<{ lineNumber: number; text: string }> }>
): { demoHost: string; prodHost: string; filePath: string; lineNumber: number } | null {
  const demoUrls: Array<{ host: string; root: string; filePath: string; lineNumber: number }> = [];
  const prodUrls: Array<{ host: string; root: string; filePath: string; lineNumber: number }> = [];

  for (const file of files) {
    for (const line of file.lines) {
      if (isCommentLine(line.text, file.filePath)) continue;
      URL_EXTRACT_RX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = URL_EXTRACT_RX.exec(line.text)) !== null) {
        const rawUrl = match[1]!;
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          continue;
        }
        if (parsed.protocol !== "https:" && parsed.protocol !== "wss:") continue;
        const host = parsed.hostname.toLowerCase();
        if (!host || !host.includes(".") || IGNORED_URL_HOST_RX.test(host)) continue;
        const root = extractRootDomain(host);
        if (NON_PROD_HOST_TOKEN_RX.test(host)) {
          demoUrls.push({ host, root, filePath: file.filePath, lineNumber: line.lineNumber });
        } else {
          prodUrls.push({ host, root, filePath: file.filePath, lineNumber: line.lineNumber });
        }
      }
    }
  }

  if (demoUrls.length === 0 || prodUrls.length === 0) return null;

  for (const d of demoUrls) {
    const matchedProd = prodUrls.find(
      (p) =>
        p.host !== d.host &&
        (p.root === d.root || KNOWN_LIVE_MARKET_OR_PAYMENT_ROOTS.has(p.root))
    );
    if (matchedProd) {
      return {
        demoHost: d.host,
        prodHost: matchedProd.host,
        filePath: matchedProd.filePath,
        lineNumber: matchedProd.lineNumber,
      };
    }
  }
  return null;
}

function findRustInlineTestStart(file: ParsedDiffFileWithLines): number | undefined {
  if (!isRustFile(file.filePath) || isTestFilePathV3(file.filePath)) return undefined;
  const cfgTestLine = file.addedLines.find((l) => RUST_CFG_TEST_RX.test(l.text));
  if (cfgTestLine) return cfgTestLine.lineNumber;
  const testAttrLine = file.addedLines.find((l) => RUST_TEST_ATTR_RX.test(l.text));
  return testAttrLine?.lineNumber;
}

function normalizePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^[ab]\//, "")
    .replace(/^\.\//, "");
}

export function isTestFilePathV3(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(lower) ||
    lower.includes("/__tests__/") ||
    lower.startsWith("tests/") ||
    lower.startsWith("test/") ||
    lower.endsWith("_test.py") ||
    lower.endsWith("_test.go") ||
    lower.endsWith("_test.rs")
  );
}

export function isCodeFilePath(filePath: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|rb)$/i.test(filePath);
}

export { HARDCODED_SECRET_RX, isCommentLine, isRustFile };

function isCommentLine(line: string, filePath?: string): boolean {
  const trimmed = line.trim();
  const hashIsComment = !isRustFile(filePath ?? "");
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("{/*") ||
    trimmed.startsWith("<!--") ||
    (hashIsComment && trimmed.startsWith("#"))
  );
}

function stripQuotedStringLiterals(line: string): string {
  return line
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/`(?:\\.|[^`\\])*`/g, "``");
}

function fileBasenameNoExt(filePath: string): string {
  const base = normalizePath(filePath).split("/").pop() ?? "";
  return base.replace(/\.(?:[cm]?[jt]sx?|py|go|rs|java|rb)$/i, "");
}

export function parseUnifiedDiffWithLineNumbers(gitDiff: string): ParsedDiffFileWithLines[] {
  const lines = (gitDiff ?? "").split(/\r?\n/);
  const files: ParsedDiffFileWithLines[] = [];
  let current: ParsedDiffFileWithLines | null = null;
  let nextNewLine = 1;
  let currentHunkHeader: string | undefined;

  for (const line of lines) {
    const gitHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHeader) {
      if (current && current.filePath) files.push(current);
      current = {
        filePath: normalizePath(gitHeader[2]!),
        isNew: false,
        isDeleted: false,
        addedLines: [],
        removedLines: [],
      };
      nextNewLine = 1;
      currentHunkHeader = undefined;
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
          filePath: normalizePath(src),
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
        const normalized = normalizePath(dst);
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

    const hunkHeader = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line);
    if (hunkHeader) {
      nextNewLine = Number.parseInt(hunkHeader[1]!, 10);
      currentHunkHeader = (hunkHeader[2] ?? "").trim() || undefined;
      continue;
    }

    if (!current) continue;

    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines.push({
        lineNumber: nextNewLine,
        text: line.slice(1),
        ...(currentHunkHeader ? { hunkHeader: currentHunkHeader } : {}),
      });
      nextNewLine += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.removedLines.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      nextNewLine += 1;
    }
  }

  if (current && current.filePath) {
    files.push(current);
  }
  return files;
}

export function runDeterministicGate(input: DeterministicGateInput): DeterministicGateResult {
  const parsedFiles = parseUnifiedDiffWithLineNumbers(input.gitDiff);
  const touchedPaths = parsedFiles.map((f) => f.filePath);
  const matchedInvariants = input.invariants
    ? matchInvariantsForFiles(input.invariants, touchedPaths)
    : [];
  const findings: GateFinding[] = [];
  let seq = 1;
  const nextId = () => `L1-${seq++}`;

  const modifiedProdBasenames = new Map<string, string>();
  for (const file of parsedFiles) {
    if (!file.isDeleted && isCodeFilePath(file.filePath) && !isTestFilePathV3(file.filePath)) {
      const stem = fileBasenameNoExt(file.filePath).toLowerCase();
      if (stem && stem !== "index") {
        modifiedProdBasenames.set(stem, file.filePath);
      }
    }
  }

  const rustInlineTestStarts = new Map<string, number>();
  for (const file of parsedFiles) {
    const start = findRustInlineTestStart(file);
    if (start !== undefined) {
      rustInlineTestStarts.set(file.filePath, start);
    }
  }

  const allAddedTestText = parsedFiles
    .flatMap((f) => {
      if (isTestFilePathV3(f.filePath)) {
        return f.addedLines.map((l) => l.text);
      }
      const inlineStart = rustInlineTestStarts.get(f.filePath);
      if (inlineStart !== undefined) {
        return f.addedLines.filter((l) => l.lineNumber >= inlineStart).map((l) => l.text);
      }
      return [];
    })
    .join("\n");

  for (const file of parsedFiles) {
    const isTest = isTestFilePathV3(file.filePath);
    const isCode = isCodeFilePath(file.filePath);
    const rustInlineTestStart = rustInlineTestStarts.get(file.filePath);
    const isRustInlineTestLine = (lineNumber: number): boolean =>
      rustInlineTestStart !== undefined && lineNumber >= rustInlineTestStart;
    const hasRemovedRustTestMarkers =
      isRustFile(file.filePath) &&
      file.removedLines.some((l) => RUST_CFG_TEST_RX.test(l) || RUST_TEST_ATTR_RX.test(l));
    const checkTestIntegrity = isTest || rustInlineTestStart !== undefined || hasRemovedRustTestMarkers;

    // 1. Sensitive files & hardcoded secrets
    if (SECRET_FILE_RX.test(file.filePath)) {
      findings.push({
        id: nextId(),
        layer: 1,
        severity: "block",
        category: "sensitive_or_secret_leak",
        file: file.filePath,
        evidence: `Modified sensitive secret file path: ${file.filePath}`,
        failureScenario: "Committed .env or private key files expose credentials and secrets.",
        minimalFix: "Remove the secret file from git, rotate any exposed credentials, and add it to .gitignore.",
      });
    } else if (WORKFLOW_FILE_RX.test(file.filePath)) {
      findings.push({
        id: nextId(),
        layer: 1,
        severity: "warn",
        category: "sensitive_or_secret_leak",
        file: file.filePath,
        evidence: `Modified CI workflow file: ${file.filePath}`,
        failureScenario: "Unreviewed CI workflow edits can weaken checks or widen token permissions.",
        minimalFix: "Confirm workflow permissions, secrets scope, and required gate steps are intentional.",
      });
    }

    for (const added of file.addedLines) {
      if (HARDCODED_SECRET_RX.test(added.text)) {
        findings.push({
          id: nextId(),
          layer: 1,
          severity: "block",
          category: "sensitive_or_secret_leak",
          file: file.filePath,
          line: added.lineNumber,
          evidence: `Hardcoded credential pattern detected at line ${added.lineNumber}.`,
          failureScenario: "Committed API keys/tokens expose production accounts and billing.",
          minimalFix: "Remove the secret literal, rotate the key, and read from environment variables.",
        });
      }
    }

    // 2. Invariant forbid_patterns on non-comment added lines (pre-compiled per rule outside line loop)
    if (input.invariants) {
      const fileRules = matchedInvariants.filter((rule) =>
        rule.paths.some((glob) => matchGlobPath(file.filePath, glob))
      );
      for (const rule of fileRules) {
        const patterns = rule.forbid_patterns ?? [];
        for (const pattern of patterns) {
          let rx: RegExp;
          try {
            rx = new RegExp(pattern);
          } catch {
            continue;
          }
          for (const added of file.addedLines) {
            if (isCommentLine(added.text, file.filePath)) continue;
            if (rx.test(added.text.slice(0, 4_000))) {
              findings.push({
                id: nextId(),
                layer: 1,
                severity: rule.severity,
                category: "invariant_violation",
                file: file.filePath,
                line: added.lineNumber,
                invariantId: rule.id,
                evidence: `[${rule.id}] ${added.text.trim().slice(0, 140)}`,
                failureScenario: rule.rationale ?? rule.rule,
                minimalFix: rule.rule,
              });
              break;
            }
          }
        }
      }
    }

    // 3. Production swallowed errors
    if (isCode && !isTest) {
      for (const added of file.addedLines) {
        if (isRustInlineTestLine(added.lineNumber)) continue;
        if (isCommentLine(added.text, file.filePath)) continue;
        if (SWALLOWED_ERROR_RX.test(added.text)) {
          findings.push({
            id: nextId(),
            layer: 1,
            severity: "block",
            category: "swallowed_error",
            file: file.filePath,
            line: added.lineNumber,
            evidence: added.text.trim().slice(0, 140),
            failureScenario: "Empty or fake-success catch blocks hide real failures and corrupt state.",
            minimalFix: "Log/surface the error explicitly, rethrow, or return a typed error result.",
          });
        }
      }
    }

    // 4. Test integrity forensics (weakened assertions, fake slop, mocked target modules)
    if (checkTestIntegrity) {
      const removedAssertions = file.removedLines.filter(
        (l) => !isCommentLine(l, file.filePath) && CONCRETE_ASSERTION_RX.test(l)
      );
      const addedConcreteAssertions = file.addedLines.filter((l) => {
        if (!isTest && !isRustInlineTestLine(l.lineNumber)) return false;
        if (isCommentLine(l.text, file.filePath)) return false;
        const codeOnly = stripQuotedStringLiterals(l.text);
        if (!CONCRETE_ASSERTION_RX.test(codeOnly)) return false;
        // Tautological/slop assertions must never offset deleted real assertions
        return !FAKE_TEST_SLOP_PATTERNS.some((slop) => slop.rx.test(codeOnly));
      });
      if (removedAssertions.length > 0 && addedConcreteAssertions.length < removedAssertions.length) {
        findings.push({
          id: nextId(),
          layer: 1,
          severity: "block",
          category: "assertion_weakened",
          file: file.filePath,
          evidence: `Removed ${removedAssertions.length} assertion(s) while adding ${addedConcreteAssertions.length}: ${removedAssertions[0]!.trim().slice(0, 120)}`,
          failureScenario: "Weakening or deleting existing assertions hides regressions behind green CI.",
          minimalFix: "Restore the removed assertion or replace it with an equally strict check.",
        });
      }

      for (const added of file.addedLines) {
        if (!isTest && !isRustInlineTestLine(added.lineNumber)) continue;
        if (isCommentLine(added.text, file.filePath)) continue;
        // Strip quoted RHS strings so fixture text containing "expect(true).toBe(true)" doesn't false-positive
        const codeOnly = stripQuotedStringLiterals(added.text);
        for (const slop of FAKE_TEST_SLOP_PATTERNS) {
          if (slop.rx.test(codeOnly)) {
            findings.push({
              id: nextId(),
              layer: 1,
              severity: "block",
              category: "fake_test_slop",
              file: file.filePath,
              line: added.lineNumber,
              evidence: `${slop.label}: ${added.text.trim().slice(0, 120)}`,
              failureScenario: "Skipped or tautological tests report green without proving real behavior.",
              minimalFix: "Replace with a real assertion verifying expected output and failure mode.",
            });
            break;
          }
        }

        const mockMatch = MOCK_CALL_RX.exec(added.text);
        if (mockMatch) {
          const mockTarget = mockMatch[1]!;
          const mockStem = (mockTarget.split("/").pop() ?? "")
            .replace(/\.(?:[cm]?[jt]sx?|py|go|rs)$/i, "")
            .toLowerCase();
          const matchedProdFile = modifiedProdBasenames.get(mockStem);
          if (matchedProdFile) {
            findings.push({
              id: nextId(),
              layer: 1,
              severity: "block",
              category: "target_module_mocked",
              file: file.filePath,
              line: added.lineNumber,
              evidence: `Mocks '${mockTarget}' while '${matchedProdFile}' is modified in the same diff.`,
              failureScenario: "Mocking the module under test verifies the mock stub instead of the changed code.",
              minimalFix: `Import and execute '${matchedProdFile}' directly; mock only external network/IO boundaries.`,
            });
          }
        }
      }
    }
  }

  // 5. require_negative_test check across path-scoped invariants on changed prod files
  const hasNegativeTestAdded = NEGATIVE_TEST_TOKEN_RX.test(allAddedTestText);
  for (const rule of matchedInvariants) {
    if (!rule.require_negative_test) continue;
    const isUnscopedWildcard =
      rule.paths.length > 0 && rule.paths.every((g) => isBareCatchAllGlob(g));
    if (isUnscopedWildcard) continue;
    const touchedProd = parsedFiles.find(
      (f) =>
        !f.isDeleted &&
        !isTestFilePathV3(f.filePath) &&
        isCodeFilePath(f.filePath) &&
        rule.paths.some((glob) => matchGlobPath(f.filePath, glob))
    );
    if (touchedProd && !hasNegativeTestAdded) {
      findings.push({
        id: nextId(),
        layer: 1,
        severity: rule.severity,
        category: "missing_negative_test",
        file: touchedProd.filePath,
        invariantId: rule.id,
        evidence: `[${rule.id}] Guarded file '${touchedProd.filePath}' changed with no negative/failure test added.`,
        failureScenario: "Happy-path-only changes silently miss rejection, timeout, or boundary edge cases.",
        minimalFix: "Add at least one test asserting error/rejection/boundary handling for this change.",
      });
    }
  }

  // 6. Layer 1 AI-agent smell: blocking I/O (incl. sync rusqlite) inside async function bodies (warn only)
  for (const file of parsedFiles) {
    if (file.isDeleted || !isCodeFilePath(file.filePath) || isTestFilePathV3(file.filePath)) {
      continue;
    }
    const blockingLine = findBlockingIoInAsync(file, rustInlineTestStarts.get(file.filePath));
    if (blockingLine) {
      findings.push({
        id: nextId(),
        layer: 1,
        severity: "warn",
        category: "blocking_io_in_async",
        file: file.filePath,
        line: blockingLine.lineNumber,
        evidence: `Blocking sync I/O inside async body: ${blockingLine.text.trim().slice(0, 140)}`,
        failureScenario: "Synchronous filesystem, sleep, or SQLite calls inside async handlers stall the event loop / executor threads.",
        minimalFix: "Use async I/O APIs, offload blocking calls via spawn_blocking/worker thread, or move sync setup outside async functions.",
      });
    }
  }

  // 7. Layer 1 AI-agent smell: cross-environment URL mixing in the same diff (warn only)
  const prodAddedFiles = parsedFiles
    .filter((f) => !f.isDeleted && isCodeFilePath(f.filePath) && !isTestFilePathV3(f.filePath))
    .map((f) => {
      const inlineStart = rustInlineTestStarts.get(f.filePath);
      return {
        filePath: f.filePath,
        lines:
          inlineStart !== undefined
            ? f.addedLines.filter((l) => l.lineNumber < inlineStart)
            : f.addedLines,
      };
    });
  const envMix = detectCrossEnvUrlMixing(prodAddedFiles);
  if (envMix) {
    findings.push({
      id: nextId(),
      layer: 1,
      severity: "warn",
      category: "cross_env_mixing",
      file: envMix.filePath,
      line: envMix.lineNumber,
      evidence: `Both non-prod (${envMix.demoHost}) and prod (${envMix.prodHost}) endpoints appear in the same diff.`,
      failureScenario: "Mixing Demo/staging and live production endpoints in one change risks routing test traffic or orders into production.",
      minimalFix: "Isolate environment endpoints behind an explicit env config gate and verify Demo/Prod hosts are not cross-wired.",
    });
  }

  // 8. Uncovered-subsystem gate (warn by default; block when require_subsystem_coverage: true)
  if (input.invariants && input.invariants.invariants.length > 0) {
    const scopedRules = input.invariants.invariants.filter((rule) =>
      rule.paths.some((g) => !isBareCatchAllGlob(g))
    );
    if (scopedRules.length > 0) {
      const bySubsystem = new Map<
        string,
        { files: string[]; addedLines: number; hasCoverage: boolean }
      >();
      for (const file of parsedFiles) {
        if (!file.isNew || file.isDeleted) continue;
        if (!isCodeFilePath(file.filePath) || isTestFilePathV3(file.filePath)) continue;
        if (UI_EXT_RX.test(file.filePath)) continue;
        const segments = file.filePath.split("/").filter(Boolean);
        if (segments.length < 2) continue;
        const dir = segments.slice(0, -1).join("/");
        if (IGNORED_SUBSYSTEM_DIR_RX.test(dir)) continue;

        const existing = bySubsystem.get(dir) ?? { files: [], addedLines: 0, hasCoverage: false };
        existing.files.push(file.filePath);
        existing.addedLines += file.addedLines.length;
        const coveredByScopedRule = scopedRules.some((rule) =>
          rule.paths.some((g) => !isBareCatchAllGlob(g) && matchGlobPath(file.filePath, g))
        );
        if (coveredByScopedRule) existing.hasCoverage = true;
        bySubsystem.set(dir, existing);
      }

      const uncoveredSeverity = input.invariants.require_subsystem_coverage ? "block" : "warn";
      for (const [dir, info] of bySubsystem) {
        if (info.hasCoverage) continue;
        if (info.files.length >= SUBSYSTEM_MIN_NEW_FILES || info.addedLines >= SUBSYSTEM_MIN_ADDED_LINES) {
          findings.push({
            id: nextId(),
            layer: 1,
            severity: uncoveredSeverity,
            category: "uncovered_subsystem",
            file: info.files[0]!,
            evidence: `New subsystem '${dir}/' (${info.files.length} new file(s), +${info.addedLines} lines) matches zero path-scoped invariants.`,
            failureScenario: "Large new modules merged without invariants silently bypass fee, auth, retention, and boundary enforcement.",
            minimalFix: `Run specprism_refract or lock at least 1 INV-NNN covering '${dir}/**' in .specprism/invariants.yaml before merging.`,
          });
        }
      }
    }
  }

  // 9. Path-scoped assumptions & anti-gaming guard
  const assumptions = input.invariants?.assumptions ?? [];
  if (assumptions.length > 0) {
    const touchedProdFiles = parsedFiles.filter(
      (f) => !f.isDeleted && isCodeFilePath(f.filePath) && !isTestFilePathV3(f.filePath)
    );
    for (const asm of assumptions) {
      if (asm.status === "verified") {
        const hasObserved = Boolean(asm.observed_value?.trim());
        const hasSource = Boolean(asm.source?.trim());
        if (!hasObserved || !hasSource) {
          findings.push({
            id: nextId(),
            layer: 1,
            severity: "block",
            category: "unverified_assumption",
            file: ".specprism/invariants.yaml",
            invariantId: asm.id,
            evidence: `[${asm.id}] Marked status: verified without non-empty ${!hasObserved && !hasSource ? "observed_value and source" : !hasObserved ? "observed_value" : "source"}.`,
            failureScenario: "Flipping assumptions to verified without measured evidence bypasses live contract verification.",
            minimalFix: `Record non-empty observed_value and source for ${asm.id} in .specprism/invariants.yaml or revert status to unverified.`,
          });
        }
        continue;
      }

      const matchingProd = touchedProdFiles.find((f) =>
        asm.paths.some((glob) => matchGlobPath(f.filePath, glob))
      );
      if (matchingProd) {
        findings.push({
          id: nextId(),
          layer: 1,
          severity: "block",
          category: "unverified_assumption",
          file: matchingProd.filePath,
          invariantId: asm.id,
          evidence: `[${asm.id}] Unverified assumption blocks changes to '${matchingProd.filePath}': ${asm.claim.slice(0, 120)}`,
          failureScenario: "Shipping business logic on unverified external fees, limits, or API contracts causes silent production losses.",
          minimalFix: `Verify live behavior, then set ${asm.id} to status: verified with non-empty observed_value and source in .specprism/invariants.yaml.`,
        });
      }
    }
  }

  return {
    parsedFiles,
    matchedInvariants,
    findings,
  };
}
