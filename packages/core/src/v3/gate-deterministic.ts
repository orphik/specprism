import { z } from "zod";
import { maskStringsAndComments } from "../audit/code-masker.js";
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

const ENV_TEMPLATE_FILE_RX = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;
const SECRET_FILE_RX = /(?:^|\/)\.env(?:\.[A-Za-z0-9_-]+)?$|(?:^|\/)id_(?:rsa|ed25519)$/i;
const WORKFLOW_FILE_RX = /^\.github\/workflows\/.+\.ya?ml$/i;
const HARDCODED_SECRET_RX =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{16,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-or-v1-[0-9a-fA-F]{32,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;

const CONCRETE_ASSERTION_RX =
  /\b(?:expect\s*\(|assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects|ok|match)\s*\(|toThrow|toBe\s*\(|toEqual\s*\(|toStrictEqual\s*\(|(?:debug_|prop_)?assert(?:_eq|_ne)?!\s*\()/;
const PY_CONCRETE_ASSERTION_RX =
  /^\s*assert\s+\S|\bpytest\.raises\s*\(|\bself\.assert(?:Equal|NotEqual|True|False|Is|IsNot|IsNone|IsNotNone|In|NotIn|Raises|AlmostEqual|Greater|GreaterEqual|Less|LessEqual|Regex|CountEqual)\s*\(/;
const GO_CONCRETE_ASSERTION_RX =
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\b(?:assert|require)\.(?:Equal|NotEqual|EqualValues|NoError|Error|ErrorIs|ErrorAs|ErrorContains|True|False|Nil|NotNil|Len|Empty|NotEmpty|Contains|Panics|JSONEq|Greater|Less)\s*\(/;
const WEAK_EXISTENCE_ASSERTION_RX =
  /\bexpect\s*\([^)]*\)\s*\.\s*(?:toBeDefined|toBeTruthy|toBeFalsy)\s*\(\s*\)/;
const NEGATIVE_TEST_TOKEN_RX =
  /\b(?:400|401|403|404|409|422|429|500|toThrow|toThrowError|rejects|reject|error|invalid|denied|unauthorized|forbidden|fail|failed|false|null|NaN|is_err|unwrap_err|should_panic|exceeds|panic|raises|assertRaises|ValueError|TypeError|RuntimeError|PermissionError|KeyError)\b|\bErr\s*\(|\berr\s*==\s*nil\b/i;

const FAKE_TEST_SLOP_PATTERNS: Array<{ rx: RegExp; label: string; lang?: "py" | "go" }> = [
  { rx: /\b(?:it|test|describe)\.(?:skip|todo|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/, label: "Skipped, TODO, or .only test added" },
  {
    rx: /\bexpect\s*\(\s*true\s*\)\s*\.\s*(?:toBe\s*\(\s*true\s*\)|toEqual\s*\(\s*true\s*\)|toBeTruthy\s*\(\s*\))/,
    label: "Tautological expect(true).toBe(true)",
  },
  { rx: /\bexpect\s*\(\s*1\s*\)\s*\.\s*(?:toBe|toEqual)\s*\(\s*1\s*\)/, label: "Tautological expect(1).toBe(1)" },
  {
    rx: /\b(?:it|test)\s*\(\s*['"`][^'"`]*['"`]\s*,\s*(?:async\s*)?\(\s*\)\s*=>\s*\{\s*\}\s*\)/,
    label: "Empty test body added",
  },
  { rx: /#\[\s*ignore\b/, label: "Ignored Rust test (#[ignore]) added" },
  { rx: /\b(?:assert|debug_assert|prop_assert)!\s*\(\s*true\s*\)/, label: "Tautological Rust assert!(true)" },
  {
    rx: /\b(?:assert_eq|prop_assert_eq)!\s*\(\s*(?:true\s*,\s*true|1\s*,\s*1|0\s*,\s*0)\s*\)/,
    label: "Tautological Rust assert_eq!",
  },
  {
    rx: /@\s*(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip(?:If|Unless)?)\b|\b(?:pytest\.skip|self\.skipTest)\s*\(/,
    label: "Skipped or xfail Python test added",
    lang: "py",
  },
  {
    rx: /^\s*assert\s+(?:True(?:\s*,|\s*$)|1\s*==\s*1\b|0\s*==\s*0\b|True\s*==\s*True\b)|\bself\.assert(?:True\s*\(\s*True\s*\)|Equal\s*\(\s*(?:True\s*,\s*True|1\s*,\s*1|0\s*,\s*0)\s*\))/,
    label: "Tautological Python assertion",
    lang: "py",
  },
  {
    rx: /^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\([^)]*\)\s*(?:->[^:]+)?:\s*(?:pass|\.\.\.)\s*$/,
    label: "Empty Python test body added",
    lang: "py",
  },
  { rx: /\bt\.Skip(?:f|Now)?\s*\(/, label: "Skipped Go test (t.Skip) added", lang: "go" },
  {
    rx: /\b(?:assert|require)\.(?:True\s*\(\s*t\s*,\s*true\s*\)|Equal\s*\(\s*t\s*,\s*(?:true\s*,\s*true|1\s*,\s*1|0\s*,\s*0)\s*\))/,
    label: "Tautological Go assertion",
    lang: "go",
  },
  {
    rx: /\bfunc\s+Test[A-Za-z0-9_]*\s*\([^)]*\*testing\.T\s*\)\s*\{\s*\}/,
    label: "Empty Go test body added",
    lang: "go",
  },
];

const SWALLOWED_ERROR_RX =
  /\bcatch(?:\s*\([^)]*\))?\s*\{\s*(?:return\s+(?:true|200|null|undefined)\s*;?\s*)?\}|\.catch\s*\(\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*(?:\{\s*return\s+(?:true|200)\s*;?\s*\}|true|200)\s*\)|\bErr\s*\([^)]*\)\s*=>\s*(?:\{\s*(?:return\s+Ok\s*\(\s*(?:\(\s*\)|true)\s*\)\s*;?\s*)?\}|\(\s*\)|Ok\s*\(\s*(?:\(\s*\)|true)\s*\))|\bif\s+let\s+Err\s*\([^)]*\)\s*=\s*[^\{]+\{\s*\}/;
const PY_SWALLOWED_ERROR_SINGLE_RX =
  /^\s*except(?:\s+(?:Base)?Exception(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)?\s*:\s*(?:pass|\.\.\.|return\s+(?:True|None|200))\s*$/;
const PY_EXCEPT_HEADER_RX =
  /^(\s*)except(?:\s+(?:Base)?Exception(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)?\s*:\s*$/;
const PY_SWALLOWED_BODY_RX = /^(?:pass|\.\.\.|return\s+(?:True|None|200))\s*$/;
const GO_SWALLOWED_ERROR_SINGLE_RX =
  /\bif\s+(?:[^;{}\n]+;\s*)?err\s*!=\s*nil\s*\{\s*(?:return\s+(?:nil|true|true\s*,\s*nil)\s*;?\s*)?\}/;
const GO_ERR_IF_HEADER_RX = /\bif\s+(?:[^;{}\n]+;\s*)?err\s*!=\s*nil\s*\{\s*$/;
const GO_SWALLOWED_RETURN_RX = /^return\s+(?:nil|true|true\s*,\s*nil)\s*$/;
const JS_CATCH_OPEN_RX = /\bcatch(?:\s*\([^)]*\))?\s*\{\s*$/;
const JS_SWALLOWED_RETURN_RX = /^return\s+(?:true|200)\s*;?\s*$/;
const RUST_ERR_OPEN_RX = /\bErr\s*\([^)]*\)\s*=>\s*\{\s*$/;
const RUST_SWALLOWED_BODY_RX = /^(?:return\s+)?Ok\s*\(\s*(?:\(\s*\)|true)\s*\)\s*;?\s*$/;

const MOCK_CALL_RX = /\b(?:vi|jest)\.(?:mock|doMock)\s*\(\s*['"`]([^'"`]+)['"`]/;
const PY_PATCH_STR_RX =
  /\b(?:(?:unittest\.)?mock\.)?patch\s*\(\s*['"]([^'"]+)['"]|\bmonkeypatch\.setattr\s*\(\s*['"]([^'"]+)['"]/;
const PY_PATCH_OBJ_RX =
  /\b(?:(?:unittest\.)?mock\.)?patch\.object\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]|\bmonkeypatch\.setattr\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/;
const PY_DEF_SYMBOL_RX = /\b(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;
const PY_EXTERNAL_MOCK_NAMES = new Set([
  "requests",
  "httpx",
  "urllib",
  "aiohttp",
  "boto3",
  "redis",
  "psycopg",
  "psycopg2",
  "sqlite3",
  "smtplib",
  "time",
  "datetime",
  "os",
  "open",
  "sleep",
  "fetch",
  "client",
  "http_client",
  "session",
]);
const RUST_CFG_TEST_RX = /#\[\s*cfg\s*\(\s*test\s*\)\s*\]/;
const RUST_TEST_ATTR_RX = /#\[\s*test\s*\]/;

const IGNORED_SUBSYSTEM_DIR_RX =
  /(?:^|\/)(?:tests?|__tests__|docs?|public|components|ui|styles|assets|fixtures|examples|scripts|migrations|\.github|\.specprism)(?:\/|$)/i;
const UI_EXT_RX = /\.(?:tsx|jsx|css|scss|less|html|svg)$/i;
const SUBSYSTEM_MIN_NEW_FILES = 3;
const SUBSYSTEM_MIN_ADDED_LINES = 150;

const TS_SYNC_IO_RX =
  /\b(?:readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|existsSync|execSync|execFileSync|spawnSync)\s*\(/;
const RUST_UNCONDITIONAL_BLOCKING_IO_RX =
  /\bstd::fs::(?:read|read_to_string|write|create_dir|create_dir_all|remove_file|remove_dir|remove_dir_all|metadata|read_dir|File::(?:open|create))\s*\(|\bstd::thread::sleep\s*\(|\brusqlite::Connection::open(?:_with_flags|_in_memory)?\s*\(|\breqwest::blocking::/;
const RUST_EXECUTOR_BLOCKING_IO_RX =
  /\b(?:conn|connection|db|sqlite|tx|guard)\.(?:execute|execute_batch|prepare|prepare_cached|query_row|query_map)\s*\(/;
const PY_BLOCKING_IO_RX =
  /\b(?:time\.sleep|requests\.(?:get|post|put|delete|patch|head|request)|urllib\.request\.urlopen|subprocess\.(?:run|call|check_call|check_output)|sqlite3\.connect)\s*\(/;
const PY_OFFLOADED_IO_RX = /\b(?:asyncio\.to_thread|run_in_executor)\s*\(/;
const SPAWN_BLOCKING_RX = /\bspawn_blocking\s*\(/;

const ASYNC_HEADER_TS_RUST_RX =
  /\basync\s+(?:fn|function|move)\b|\basync\s*(?:\([^)]*\)(?:\s*:\s*[^={]+?)?|[A-Za-z0-9_]+)\s*=>|^\s*(?:(?:public|private|protected|static|override|readonly|export|default)\s+)*async\s+(?!function\b|fn\b|move\b)[A-Za-z_$][A-Za-z0-9_$]*\s*(?:<[^>]*>)?\s*\(/;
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

function isGoFile(filePath: string): boolean {
  return /\.go$/i.test(filePath);
}

function isTsJsFile(filePath: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(filePath);
}

function isNonProdHost(host: string): boolean {
  if (/\.local$/i.test(host)) return true;
  const lastDot = host.lastIndexOf(".");
  const hostWithoutTld = lastDot > 0 ? host.slice(0, lastDot) : host;
  return NON_PROD_HOST_TOKEN_RX.test(hostWithoutTld);
}

function isBareCatchAllGlob(glob: string): boolean {
  const clean = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return clean === "**" || clean === "**/*";
}

function isRustCallAwaited(
  addedLines: DiffAddedLine[],
  startIdx: number,
  firstCodeOnly: string,
  filePath: string
): boolean {
  if (/\.await\b/.test(firstCodeOnly)) return true;

  // Track parentheses from the executor method call across continuation lines (up to 8 lines)
  const callMatch = RUST_EXECUTOR_BLOCKING_IO_RX.exec(firstCodeOnly);
  if (!callMatch) return false;
  let parenDepth = 0;
  let seenOpen = false;
  const scanLine = (lineCode: string, fromIdx: number): "awaited" | "closed" | "open" | "terminated" => {
    for (let i = fromIdx; i < lineCode.length; i += 1) {
      const ch = lineCode[i]!;
      if (ch === "(") {
        parenDepth += 1;
        seenOpen = true;
      } else if (ch === ")") {
        parenDepth -= 1;
        if (seenOpen && parenDepth <= 0) {
          const rest = lineCode.slice(i + 1);
          if (/^\s*\.await\b/.test(rest)) return "awaited";
          if (rest.includes(";")) return "terminated";
          return "closed";
        }
      } else if (ch === ";" && (!seenOpen || parenDepth <= 0)) {
        return "terminated";
      }
    }
    return seenOpen && parenDepth <= 0 ? "closed" : "open";
  };

  let state = scanLine(firstCodeOnly, callMatch.index);
  if (state === "awaited") return true;
  if (state === "terminated") return false;

  const maxLookahead = Math.min(addedLines.length, startIdx + 9);
  for (let j = startIdx + 1; j < maxLookahead; j += 1) {
    const raw = addedLines[j]!.text;
    if (!raw.trim() || isCommentLine(raw, filePath)) continue;
    const code = stripQuotedStringLiterals(raw);
    if (state === "closed") {
      return /^\s*\.await\b/.test(code);
    }
    state = scanLine(code, 0);
    if (state === "awaited") return true;
    if (state === "terminated") return false;
  }
  return false;
}

function matchesBlockingCall(
  codeOnly: string,
  addedLines: DiffAddedLine[],
  idx: number,
  filePath: string,
  lang: "rust" | "py" | "ts"
): boolean {
  if (lang === "py") {
    if (PY_OFFLOADED_IO_RX.test(codeOnly)) return false;
    return PY_BLOCKING_IO_RX.test(codeOnly);
  }
  if (lang === "ts") {
    return TS_SYNC_IO_RX.test(codeOnly);
  }
  if (RUST_UNCONDITIONAL_BLOCKING_IO_RX.test(codeOnly)) {
    return true;
  }
  if (RUST_EXECUTOR_BLOCKING_IO_RX.test(codeOnly)) {
    return !isRustCallAwaited(addedLines, idx, codeOnly, filePath);
  }
  return false;
}

export function findBlockingIoInAsync(file: ParsedDiffFileWithLines, rustInlineTestStart?: number): DiffAddedLine | null {
  const rust = isRustFile(file.filePath);
  const py = isPythonFile(file.filePath);
  const tsJs = isTsJsFile(file.filePath);
  if (!rust && !py && !tsJs) return null;

  const lang: "rust" | "py" | "ts" = rust ? "rust" : py ? "py" : "ts";
  let lastHunk: string | undefined;
  let inAsync = false;
  let pendingAsyncOpenBrace = false;
  let asyncDepth = 0;
  let asyncStartIndent = 0;
  let inSpawnBlocking = false;
  let spawnBlockingDepth = 0;
  let pyAsyncIndent = -1;
  let pyPendingSignatureClose = false;

  for (let idx = 0; idx < file.addedLines.length; idx += 1) {
    const added = file.addedLines[idx]!;
    if (rustInlineTestStart !== undefined && added.lineNumber >= rustInlineTestStart) {
      continue;
    }
    if (added.hunkHeader !== lastHunk) {
      lastHunk = added.hunkHeader;
      if (py) {
        if (lastHunk && /\basync\s+def\b/.test(lastHunk)) {
          pyAsyncIndent = 0;
          inAsync = true;
          pyPendingSignatureClose = false;
        } else {
          pyAsyncIndent = -1;
          inAsync = false;
          pyPendingSignatureClose = false;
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
      const codeOnly = stripQuotedStringLiterals(raw).replace(/#.*$/, "");
      if (ASYNC_DEF_PY_RX.test(raw)) {
        inAsync = true;
        pyAsyncIndent = indent;
        pyPendingSignatureClose = !/:\s*$/.test(codeOnly.trim());
        continue;
      }
      if (inAsync && pyPendingSignatureClose) {
        if (/:\s*$/.test(codeOnly.trim())) {
          pyPendingSignatureClose = false;
        }
        continue;
      }
      if (SYNC_DEF_PY_RX.test(raw) && (!inAsync || indent <= pyAsyncIndent)) {
        inAsync = false;
        pyAsyncIndent = -1;
        pyPendingSignatureClose = false;
        continue;
      }
      if (inAsync && indent <= pyAsyncIndent && !trimmed.startsWith("@")) {
        inAsync = false;
        pyAsyncIndent = -1;
        pyPendingSignatureClose = false;
      }
      if (inAsync && matchesBlockingCall(codeOnly, file.addedLines, idx, file.filePath, "py")) {
        return added;
      }
      continue;
    }

    const indent = raw.length - raw.trimStart().length;
    const codeOnly = stripQuotedStringLiterals(raw);
    const opens = (codeOnly.match(/\{/g) ?? []).length;
    const closes = (codeOnly.match(/\}/g) ?? []).length;

    if (ASYNC_HEADER_TS_RUST_RX.test(codeOnly)) {
      const hasInlineSpawnBlocking = rust && SPAWN_BLOCKING_RX.test(codeOnly);
      if (
        !hasInlineSpawnBlocking &&
        matchesBlockingCall(codeOnly, file.addedLines, idx, file.filePath, lang)
      ) {
        return added;
      }
      const isSingleLineExprArrow =
        tsJs && /=>/.test(codeOnly) && opens === 0 && !/=>\s*$/.test(codeOnly.trim());
      if (isSingleLineExprArrow) {
        inAsync = false;
        pendingAsyncOpenBrace = false;
        asyncDepth = 0;
        continue;
      }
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
      const net = opens - closes;
      asyncDepth += net;
      if (net > 0) {
        inSpawnBlocking = true;
        spawnBlockingDepth = net;
      }
      if (asyncDepth <= 0) {
        inAsync = false;
        pendingAsyncOpenBrace = false;
        asyncDepth = 0;
        inSpawnBlocking = false;
        spawnBlockingDepth = 0;
      }
      continue;
    }

    if (inSpawnBlocking) {
      spawnBlockingDepth += opens - closes;
      asyncDepth += opens - closes;
      if (spawnBlockingDepth <= 0) {
        inSpawnBlocking = false;
        spawnBlockingDepth = 0;
      }
      if (asyncDepth <= 0) {
        inAsync = false;
        pendingAsyncOpenBrace = false;
        asyncDepth = 0;
      }
      continue;
    }

    if (matchesBlockingCall(codeOnly, file.addedLines, idx, file.filePath, lang)) {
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
        if (isNonProdHost(host)) {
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
    lower.includes("/tests/") ||
    lower.includes("/test/") ||
    /(?:^|\/)test_[^/]+\.py$/.test(lower) ||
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
  const fp = filePath ?? "";
  const hashIsComment = !isRustFile(fp) && !isTsJsFile(fp) && !isGoFile(fp);
  return (
    trimmed.startsWith("//") ||
    trimmed === "*" ||
    trimmed.startsWith("* ") ||
    trimmed.startsWith("*/") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("{/*") ||
    trimmed.startsWith("<!--") ||
    trimmed.startsWith("#!") ||
    (hashIsComment && trimmed.startsWith("#"))
  );
}

function charClassMatchesChar(charClassBody: string, ch: string): boolean {
  const negated = charClassBody.startsWith("^");
  const body = negated ? charClassBody.slice(1) : charClassBody;
  let matched = false;
  for (let i = 0; i < body.length; i += 1) {
    let cur = body[i]!;
    if (cur === "\\" && i + 1 < body.length) {
      const esc = body[i + 1]!;
      i += 1;
      if (esc === "w" && /[A-Za-z0-9_]/.test(ch)) matched = true;
      else if (esc === "d" && /[0-9]/.test(ch)) matched = true;
      else if (esc === "s" && /\s/.test(ch)) matched = true;
      else if (esc === ch) matched = true;
      continue;
    }
    if (i + 2 < body.length && body[i + 1] === "-" && body[i + 2] !== "]") {
      let end = body[i + 2]!;
      if (end === "\\" && i + 3 < body.length) {
        end = body[i + 3]!;
        i += 3;
      } else {
        i += 2;
      }
      if (ch.charCodeAt(0) >= cur.charCodeAt(0) && ch.charCodeAt(0) <= end.charCodeAt(0)) {
        matched = true;
      }
      continue;
    }
    if (cur === ch) {
      matched = true;
    }
  }
  return negated ? !matched : matched;
}

function isSafeDelimitedQuantifiedGroup(rawInner: string): boolean {
  const inner = rawInner.replace(/^\?(?::|<[^>]+>)/, "");
  if (!inner) return false;

  const splitTopLevelAlternation = (expr: string): string[] => {
    const branches: string[] = [];
    let depth = 0;
    let inClass = false;
    let start = 0;
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i]!;
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (inClass) {
        if (ch === "]") inClass = false;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      else if (ch === "|" && depth === 0) {
        branches.push(expr.slice(start, i));
        start = i + 1;
      }
    }
    branches.push(expr.slice(start));
    return branches;
  };

  // Fixed non-whitespace keyword group(s) followed by mandatory \s+
  // e.g. (?:(?:public|private|static)\s+)* or (?:pub(?:\([^)]*\))?\s+|export\s+|static\s+)*
  const isPureIdentifier = (s: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
  const isKeywordWithOptionalParenAndSpace = (branch: string): boolean => {
    if (!branch.endsWith("\\s+")) return false;
    const stem = branch.slice(0, -3);
    if (isPureIdentifier(stem)) return true;
    const parenIdx = stem.indexOf("(?:\\(");
    if (parenIdx > 0 && isPureIdentifier(stem.slice(0, parenIdx))) {
      const rest = stem.slice(parenIdx);
      return rest === "(?:\\([^)]*\\))?";
    }
    return false;
  };

  if (inner.endsWith("\\s+")) {
    const head = inner.slice(0, -3);
    const unwrapped =
      head.startsWith("(?:") && head.endsWith(")")
        ? head.slice(3, -1)
        : head.startsWith("(") && head.endsWith(")")
          ? head.slice(1, -1)
          : head;
    const kwBranches = splitTopLevelAlternation(unwrapped);
    if (kwBranches.length > 0 && kwBranches.every(isPureIdentifier)) {
      return true;
    }
  }

  const topBranches = splitTopLevelAlternation(inner);
  if (topBranches.length > 1) {
    return topBranches.every(isKeywordWithOptionalParenAndSpace);
  }

  const atomMatchesDelim = (atomToken: string, delimChar: string): boolean => {
    if (atomToken.startsWith("[") && atomToken.endsWith("]")) {
      return charClassMatchesChar(atomToken.slice(1, -1), delimChar);
    }
    if (atomToken === "\\w") return /[A-Za-z0-9_]/.test(delimChar);
    if (atomToken === "\\d") return /[0-9]/.test(delimChar);
    if (atomToken === "\\s") return /\s/.test(delimChar);
    if (atomToken.length === 1 && atomToken !== ".") return atomToken === delimChar;
    if (atomToken.length === 2 && atomToken[0] === "\\") return atomToken[1] === delimChar;
    return true;
  };

  const extractDelimChar = (delimToken: string): string | null => {
    if (delimToken.length === 1) {
      if (delimToken === "." || delimToken === "^" || delimToken === "$") return null;
      return delimToken;
    }
    if (delimToken.length === 2 && delimToken[0] === "\\") {
      const esc = delimToken[1]!;
      if ("wdsWDSbB0123456789".includes(esc)) return null;
      return esc;
    }
    return null;
  };

  // Match <delim>(?:<prefixAtom>)?<atom>[+*] or <atom>[+*]<delim>
  const leading =
    /^(\\[\/.\-_,:;=@#|]|[^\\()[\]{}.*+?|^$])(\[(?:\\.|[^\]\\])+\])?(\[(?:\\.|[^\]\\])+\]|\\[wds]|\\.|[^\\()[\]{}.*+?|^$])[+*]$/.exec(
      inner
    );
  if (leading) {
    const delimChar = extractDelimChar(leading[1]!);
    if (
      delimChar !== null &&
      (!leading[2] || !atomMatchesDelim(leading[2], delimChar)) &&
      !atomMatchesDelim(leading[3]!, delimChar)
    ) {
      return true;
    }
  }

  const trailing =
    /^(\[(?:\\.|[^\]\\])+\]|\\[wds]|\\.|[^\\()[\]{}.*+?|^$])[+*](\\[\/.\-_,:;=@#|]|[^\\()[\]{}.*+?|^$])$/.exec(
      inner
    );
  if (trailing) {
    const delimChar = extractDelimChar(trailing[2]!);
    if (delimChar !== null && !atomMatchesDelim(trailing[1]!, delimChar)) {
      return true;
    }
  }

  return false;
}

function hasOverlappingAlternation(rawInner: string): boolean {
  const inner = rawInner.replace(/^\?(?::|<[^>]+>)/, "");
  const branches: string[] = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "|" && depth === 0) {
      branches.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(inner.slice(start));
  if (branches.length < 2) return false;

  for (let i = 0; i < branches.length; i += 1) {
    for (let j = i + 1; j < branches.length; j += 1) {
      const a = branches[i]!;
      const b = branches[j]!;
      if (!a || !b) return true;
      if (a === b) return true;
      if (/^[A-Za-z0-9_.-]+$/.test(a) && /^[A-Za-z0-9_.-]+$/.test(b)) {
        if (a.startsWith(b) || b.startsWith(a)) return true;
      }
      if (
        (a === "\\w" && b === "\\d") ||
        (a === "\\d" && b === "\\w") ||
        a.startsWith(".") ||
        b.startsWith(".")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function detectCatastrophicReDoS(pattern: string): string | null {
  if (!pattern || pattern.length > 500) return null;

  // Strip character classes so literals like [.*] never false-positive, while keeping \s, \w, \d intact
  const outsideClasses = pattern.replace(/\[(?:\\.|[^\]\\])*\]/g, "C");
  if (
    /\.\*\.\*|\.\+\.\+|\\s\*\\s\*|\\s\+\\s\+|\\w\*\\w\*|\\w\+\\w\+|\\d\*\\d\*|\\d\+\\d\+/.test(
      outsideClasses
    )
  ) {
    return "adjacent unbounded quantifiers";
  }

  const stack: Array<{ startIdx: number; hasUnboundedQuantifier: boolean; hasAlternation: boolean }> = [];
  let inClass = false;
  let classStart = -1;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]" && i > classStart + 1) {
        inClass = false;
        classStart = -1;
      }
      continue;
    }
    if (ch === "[") {
      inClass = true;
      classStart = i;
      continue;
    }
    if (ch === "(") {
      stack.push({ startIdx: i + 1, hasUnboundedQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      const inner = pattern.slice(frame.startIdx, i);
      const next = pattern[i + 1];
      let outerRepeats = next === "+" || next === "*";
      if (!outerRepeats && next === "{") {
        const bound = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i + 1));
        if (bound) {
          const min = Number(bound[1]);
          const max = bound[2] === undefined ? min : bound[2] === "" ? Infinity : Number(bound[2]);
          if (max >= 2 && (max === Infinity || min >= 2 || max >= 10)) {
            outerRepeats = true;
          }
        }
      }
      if (outerRepeats) {
        if (frame.hasUnboundedQuantifier && !isSafeDelimitedQuantifiedGroup(inner)) {
          return "nested unbounded quantifiers";
        }
        if (frame.hasAlternation && hasOverlappingAlternation(inner)) {
          return "quantified overlapping alternation";
        }
      }
      if (frame.hasUnboundedQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasUnboundedQuantifier = true;
      }
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1]!.hasAlternation = true;
      continue;
    }
    if (ch === "+" || ch === "*") {
      for (const frame of stack) frame.hasUnboundedQuantifier = true;
    } else if (ch === "{") {
      if (/^\{\d+,\s*\}/.test(pattern.slice(i))) {
        for (const frame of stack) frame.hasUnboundedQuantifier = true;
      }
    }
  }
  return null;
}

function extractTsJsRegexPatterns(line: string): string[] {
  const patterns: string[] = [];

  // 1. new RegExp("...") / RegExp("...")
  const ctorRx = /\b(?:new\s+)?RegExp\s*\(\s*(['"])((?:\\.|(?!\1).)+)\1/g;
  let ctorMatch: RegExpExecArray | null;
  while ((ctorMatch = ctorRx.exec(line)) !== null) {
    patterns.push(ctorMatch[2]!.replace(/\\\\/g, "\\"));
  }

  // 2. JS/TS regex literals /.../flags (skipping strings, comments, JSX closing tags, and division)
  const n = line.length;
  let i = 0;
  let prevSigToken = "";
  const REGEX_PREFIX_CHARS = new Set(["", "=", "(", ",", ":", "[", "!", "&", "|", "?", ";", "{", "~", "^", "+", "-", "*"]);
  const REGEX_PREFIX_KEYWORDS = new Set(["return", "throw", "case", "yield", "await", "typeof", "void", "delete", "in", "of"]);

  while (i < n) {
    const ch = line[i]!;
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i += 1;
      while (i < n) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      prevSigToken = "STR";
      continue;
    }
    if (ch === "/") {
      const canStartRegex =
        REGEX_PREFIX_CHARS.has(prevSigToken) || REGEX_PREFIX_KEYWORDS.has(prevSigToken);
      if (canStartRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const c = line[j]!;
          if (c === "\\") {
            j += 2;
            continue;
          }
          if (inClass) {
            if (c === "]") inClass = false;
            j += 1;
            continue;
          }
          if (c === "[") {
            inClass = true;
            j += 1;
            continue;
          }
          if (c === "/") {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed && j > i + 1) {
          const body = line.slice(i + 1, j);
          patterns.push(body);
          i = j + 1;
          while (i < n && /[dgimsuvy]/.test(line[i]!)) i += 1;
          prevSigToken = "REGEX";
          continue;
        }
      }
      prevSigToken = "/";
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1;
      prevSigToken = line.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9._]/.test(line[j]!)) j += 1;
      prevSigToken = "NUM";
      i = j;
      continue;
    }
    prevSigToken = ch;
    i += 1;
  }

  return patterns;
}

function findReDoSPatternInLine(line: string, filePath: string): { pattern: string; reason: string } | null {
  const candidates: string[] = [];
  if (isTsJsFile(filePath)) {
    candidates.push(...extractTsJsRegexPatterns(line));
  } else if (isPythonFile(filePath)) {
    const pyRx =
      /\bre\.(?:compile|match|search|fullmatch|findall|finditer|sub|subn|split)\s*\(\s*(r|u|b|rb|br)?(['"])((?:\\.|(?!\2).)+)\2/gi;
    let m: RegExpExecArray | null;
    while ((m = pyRx.exec(line)) !== null) {
      const prefix = (m[1] ?? "").toLowerCase();
      const raw = m[3]!;
      candidates.push(prefix.includes("r") ? raw : raw.replace(/\\\\/g, "\\"));
    }
  } else if (isRustFile(filePath)) {
    const fancyRx = /\bfancy_regex::Regex::new\s*\(\s*(?:r#*"([^"]+)"#*|"(?:\\.|[^"\\])+")/g;
    let m: RegExpExecArray | null;
    while ((m = fancyRx.exec(line)) !== null) {
      if (m[1]) candidates.push(m[1]);
    }
  } else if (isGoFile(filePath)) {
    const rx2 = /\bregexp2\.(?:Must)?Compile\s*\(\s*(?:`([^`]+)`|"((?:\\.|[^"\\])+)")/g;
    let m: RegExpExecArray | null;
    while ((m = rx2.exec(line)) !== null) {
      const raw = m[1] ?? (m[2] ? m[2].replace(/\\\\/g, "\\") : "");
      if (raw) candidates.push(raw);
    }
  }

  for (const pat of candidates) {
    const reason = detectCatastrophicReDoS(pat);
    if (reason) return { pattern: pat, reason };
  }
  return null;
}

function isConcreteAssertionLine(codeOnly: string, filePath: string): boolean {
  if (CONCRETE_ASSERTION_RX.test(codeOnly)) return true;
  if (isPythonFile(filePath) && PY_CONCRETE_ASSERTION_RX.test(codeOnly)) return true;
  if (isGoFile(filePath) && GO_CONCRETE_ASSERTION_RX.test(codeOnly)) return true;
  return false;
}

function matchesFakeTestSlop(
  codeOnly: string,
  filePath: string
): { rx: RegExp; label: string } | null {
  const isPy = isPythonFile(filePath);
  const isGo = isGoFile(filePath);
  for (const slop of FAKE_TEST_SLOP_PATTERNS) {
    if (slop.lang === "py" && !isPy) continue;
    if (slop.lang === "go" && !isGo) continue;
    if (slop.rx.test(codeOnly)) return slop;
  }
  return null;
}

function computeSkippedTestLineNumbers(file: ParsedDiffFileWithLines): Set<number> {
  const skipped = new Set<number>();
  const isTs = isTsJsFile(file.filePath);
  const isPy = isPythonFile(file.filePath);
  const isRust = isRustFile(file.filePath);

  let braceSkipDepth = 0;
  let pySkipPending = false;
  let pySkipIndent = -1;
  let rustIgnorePending = false;
  let rustSkipDepth = 0;

  for (const added of file.addedLines) {
    const raw = added.text;
    const trimmed = raw.trim();
    if (!trimmed || isCommentLine(raw, file.filePath)) continue;
    const codeOnly = stripQuotedStringLiterals(raw);

    if (isTs) {
      const opens = (codeOnly.match(/\{/g) ?? []).length;
      const closes = (codeOnly.match(/\}/g) ?? []).length;
      if (braceSkipDepth > 0) {
        skipped.add(added.lineNumber);
        braceSkipDepth += opens - closes;
        if (braceSkipDepth < 0) braceSkipDepth = 0;
        continue;
      }
      if (/\b(?:it|test|describe)\.(?:skip|todo)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/.test(codeOnly)) {
        skipped.add(added.lineNumber);
        const net = opens - closes;
        if (net > 0) braceSkipDepth = net;
        continue;
      }
    } else if (isPy) {
      const indent = raw.length - raw.trimStart().length;
      if (/@\s*(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip(?:If|Unless)?)\b/.test(codeOnly)) {
        skipped.add(added.lineNumber);
        pySkipPending = true;
        pySkipIndent = indent;
        continue;
      }
      if (pySkipPending) {
        if (/^\s*(?:async\s+)?def\s+/.test(raw)) {
          skipped.add(added.lineNumber);
          pySkipPending = false;
          pySkipIndent = indent;
          continue;
        }
        if (trimmed.startsWith("@")) {
          skipped.add(added.lineNumber);
          continue;
        }
        pySkipPending = false;
        pySkipIndent = -1;
      } else if (pySkipIndent >= 0) {
        if (indent > pySkipIndent) {
          skipped.add(added.lineNumber);
          continue;
        }
        pySkipIndent = -1;
      }
    } else if (isRust) {
      const opens = (codeOnly.match(/\{/g) ?? []).length;
      const closes = (codeOnly.match(/\}/g) ?? []).length;
      if (rustSkipDepth > 0) {
        skipped.add(added.lineNumber);
        rustSkipDepth += opens - closes;
        if (rustSkipDepth < 0) rustSkipDepth = 0;
        continue;
      }
      if (/#\[\s*ignore\b/.test(codeOnly)) {
        skipped.add(added.lineNumber);
        rustIgnorePending = true;
        continue;
      }
      if (rustIgnorePending) {
        skipped.add(added.lineNumber);
        if (opens > closes) {
          rustIgnorePending = false;
          rustSkipDepth = opens - closes;
        } else if (!trimmed.startsWith("#[")) {
          rustIgnorePending = false;
        }
      }
    }
  }
  return skipped;
}

function findSwallowedErrorLines(
  file: ParsedDiffFileWithLines,
  rustInlineTestStart?: number
): DiffAddedLine[] {
  const hits: DiffAddedLine[] = [];
  if (file.addedLines.length === 0) return hits;

  const py = isPythonFile(file.filePath);
  const go = isGoFile(file.filePath);
  const rust = isRustFile(file.filePath);
  const tsJs = isTsJsFile(file.filePath);

  // Mask multi-line strings, template literals, raw strings & comments per contiguous hunk run
  const maskedPerLine: string[] = new Array(file.addedLines.length);
  let runStart = 0;
  while (runStart < file.addedLines.length) {
    let runEnd = runStart + 1;
    while (
      runEnd < file.addedLines.length &&
      file.addedLines[runEnd]!.lineNumber === file.addedLines[runEnd - 1]!.lineNumber + 1
    ) {
      runEnd += 1;
    }
    const chunk = file.addedLines
      .slice(runStart, runEnd)
      .map((l) => l.text)
      .join("\n");
    const maskedLines = maskStringsAndComments(chunk, file.filePath).split("\n");
    for (let k = 0; k < runEnd - runStart; k += 1) {
      maskedPerLine[runStart + k] = maskedLines[k] ?? "";
    }
    runStart = runEnd;
  }

  const nextNonBlankIndex = (from: number): number => {
    for (let j = from; j < file.addedLines.length; j += 1) {
      if (file.addedLines[j]!.text.trim().length > 0) return j;
    }
    return -1;
  };

  for (let i = 0; i < file.addedLines.length; i += 1) {
    const added = file.addedLines[i]!;
    if (rustInlineTestStart !== undefined && added.lineNumber >= rustInlineTestStart) continue;
    if (isCommentLine(added.text, file.filePath)) continue;

    const codeOnly = maskedPerLine[i]!;
    if (!codeOnly.trim()) continue;

    if (py) {
      if (PY_SWALLOWED_ERROR_SINGLE_RX.test(codeOnly)) {
        hits.push(added);
        continue;
      }
      const hdr = PY_EXCEPT_HEADER_RX.exec(codeOnly);
      if (hdr) {
        const exceptIndent = hdr[1]!.length;
        const bodyLines: string[] = [];
        let hasCommentInBody = false;
        for (let j = i + 1; j < file.addedLines.length; j += 1) {
          const lineText = file.addedLines[j]!.text;
          const trimmed = lineText.trim();
          if (!trimmed) continue;
          const indent = lineText.length - lineText.trimStart().length;
          if (indent <= exceptIndent) break;
          if (trimmed.startsWith("#")) {
            hasCommentInBody = true;
            continue;
          }
          bodyLines.push(maskedPerLine[j]!.trim());
        }
        if (
          bodyLines.length === 1 &&
          PY_SWALLOWED_BODY_RX.test(bodyLines[0]!) &&
          !hasCommentInBody
        ) {
          hits.push(added);
        }
      }
      continue;
    }

    if (go) {
      if (GO_SWALLOWED_ERROR_SINGLE_RX.test(codeOnly)) {
        hits.push(added);
        continue;
      }
      if (GO_ERR_IF_HEADER_RX.test(codeOnly)) {
        const j1 = nextNonBlankIndex(i + 1);
        if (j1 >= 0) {
          const t1 = file.addedLines[j1]!.text.trim();
          if (t1 === "}") {
            hits.push(added);
            continue;
          }
          if (!isCommentLine(t1, file.filePath) && GO_SWALLOWED_RETURN_RX.test(maskedPerLine[j1]!.trim())) {
            const j2 = nextNonBlankIndex(j1 + 1);
            if (j2 >= 0 && file.addedLines[j2]!.text.trim() === "}") {
              hits.push(added);
            }
          }
        }
      }
      continue;
    }

    if (SWALLOWED_ERROR_RX.test(codeOnly)) {
      hits.push(added);
      continue;
    }

    if (tsJs && JS_CATCH_OPEN_RX.test(codeOnly)) {
      const j1 = nextNonBlankIndex(i + 1);
      if (j1 >= 0) {
        const t1 = file.addedLines[j1]!.text.trim();
        if (t1 === "}") {
          hits.push(added);
          continue;
        }
        if (!isCommentLine(t1, file.filePath) && JS_SWALLOWED_RETURN_RX.test(maskedPerLine[j1]!.trim())) {
          const j2 = nextNonBlankIndex(j1 + 1);
          if (j2 >= 0 && file.addedLines[j2]!.text.trim() === "}") {
            hits.push(added);
          }
        }
      }
      continue;
    }

    if (rust && RUST_ERR_OPEN_RX.test(codeOnly)) {
      const j1 = nextNonBlankIndex(i + 1);
      if (j1 >= 0) {
        const t1 = file.addedLines[j1]!.text.trim();
        if (t1 === "}" || t1 === "},") {
          hits.push(added);
          continue;
        }
        if (!isCommentLine(t1, file.filePath) && RUST_SWALLOWED_BODY_RX.test(maskedPerLine[j1]!.trim())) {
          const j2 = nextNonBlankIndex(j1 + 1);
          if (j2 >= 0 && (file.addedLines[j2]!.text.trim() === "}" || file.addedLines[j2]!.text.trim() === "},")) {
            hits.push(added);
          }
        }
      }
    }
  }

  return hits;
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
  const modifiedPySymbols = new Map<string, Set<string>>();
  const modifiedPyClassToFile = new Map<string, string>();
  for (const file of parsedFiles) {
    if (!file.isDeleted && isCodeFilePath(file.filePath) && !isTestFilePathV3(file.filePath)) {
      const stem = fileBasenameNoExt(file.filePath).toLowerCase();
      if (stem && stem !== "index" && stem !== "mod" && stem !== "__init__") {
        modifiedProdBasenames.set(stem, file.filePath);
        if (isPythonFile(file.filePath)) {
          const syms = modifiedPySymbols.get(stem) ?? new Set<string>();
          for (const added of file.addedLines) {
            const defMatch = PY_DEF_SYMBOL_RX.exec(added.text);
            if (defMatch) {
              syms.add(defMatch[1]!);
              if (/\bclass\s+/.test(defMatch[0]!)) {
                modifiedPyClassToFile.set(defMatch[1]!, file.filePath);
              }
            }
            if (added.hunkHeader) {
              const hunkDef = PY_DEF_SYMBOL_RX.exec(added.hunkHeader);
              if (hunkDef) syms.add(hunkDef[1]!);
            }
          }
          modifiedPySymbols.set(stem, syms);
        }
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

  const skippedTestLinesByFile = new Map<string, Set<number>>();
  for (const file of parsedFiles) {
    if (isTestFilePathV3(file.filePath) || rustInlineTestStarts.has(file.filePath)) {
      skippedTestLinesByFile.set(file.filePath, computeSkippedTestLineNumbers(file));
    }
  }

  const allAddedTestText = parsedFiles
    .flatMap((f) => {
      const skipped = skippedTestLinesByFile.get(f.filePath);
      if (isTestFilePathV3(f.filePath)) {
        return f.addedLines
          .filter((l) => !skipped?.has(l.lineNumber))
          .map((l) => l.text);
      }
      const inlineStart = rustInlineTestStarts.get(f.filePath);
      if (inlineStart !== undefined) {
        return f.addedLines
          .filter((l) => l.lineNumber >= inlineStart && !skipped?.has(l.lineNumber))
          .map((l) => l.text);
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
    if (SECRET_FILE_RX.test(file.filePath) && !ENV_TEMPLATE_FILE_RX.test(file.filePath)) {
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

    // 3. Production swallowed errors & catastrophic ReDoS regexes
    if (isCode && !isTest) {
      for (const swallowed of findSwallowedErrorLines(file, rustInlineTestStart)) {
        findings.push({
          id: nextId(),
          layer: 1,
          severity: "block",
          category: "swallowed_error",
          file: file.filePath,
          line: swallowed.lineNumber,
          evidence: swallowed.text.trim().slice(0, 140),
          failureScenario: "Empty or fake-success catch/error handlers hide real failures and corrupt state.",
          minimalFix: "Log/surface the error explicitly, rethrow/propagate, or return a typed error result.",
        });
      }

      for (const added of file.addedLines) {
        if (isRustInlineTestLine(added.lineNumber)) continue;
        if (isCommentLine(added.text, file.filePath)) continue;
        const redosHit = findReDoSPatternInLine(added.text, file.filePath);
        if (redosHit) {
          findings.push({
            id: nextId(),
            layer: 1,
            severity: "block",
            category: "security_or_auth_hole",
            file: file.filePath,
            line: added.lineNumber,
            evidence: `Catastrophic ReDoS regex (${redosHit.reason}): ${redosHit.pattern.slice(0, 120)}`,
            failureScenario: "Exponential backtracking on untrusted input stalls the event loop or worker thread (ReDoS).",
            minimalFix: "Remove nested/overlapping quantifiers, require disjoint delimiters between repetitions, or bound input length.",
          });
        }
      }
    }

    // 4. Test integrity forensics (weakened assertions, fake slop, mocked target modules)
    if (checkTestIntegrity) {
      const skippedLines = skippedTestLinesByFile.get(file.filePath);
      const removedAssertions = file.removedLines.filter((l) => {
        if (isCommentLine(l, file.filePath)) return false;
        return isConcreteAssertionLine(stripQuotedStringLiterals(l), file.filePath);
      });
      const addedConcreteAssertions = file.addedLines.filter((l) => {
        if (!isTest && !isRustInlineTestLine(l.lineNumber)) return false;
        if (skippedLines?.has(l.lineNumber)) return false;
        if (isCommentLine(l.text, file.filePath)) return false;
        const codeOnly = stripQuotedStringLiterals(l.text);
        if (!isConcreteAssertionLine(codeOnly, file.filePath)) return false;
        // Tautological/slop assertions must never offset deleted real assertions
        return !matchesFakeTestSlop(codeOnly, file.filePath);
      });
      const removedStrictAssertions = removedAssertions.filter(
        (l) => !WEAK_EXISTENCE_ASSERTION_RX.test(stripQuotedStringLiterals(l))
      );
      const addedStrictAssertions = addedConcreteAssertions.filter(
        (l) => !WEAK_EXISTENCE_ASSERTION_RX.test(stripQuotedStringLiterals(l.text))
      );
      if (
        (removedAssertions.length > 0 && addedConcreteAssertions.length < removedAssertions.length) ||
        (removedStrictAssertions.length > 0 && addedStrictAssertions.length < removedStrictAssertions.length)
      ) {
        findings.push({
          id: nextId(),
          layer: 1,
          severity: "block",
          category: "assertion_weakened",
          file: file.filePath,
          evidence: `Removed ${removedAssertions.length} assertion(s) while adding ${addedStrictAssertions.length} strict assertion(s): ${removedAssertions[0]!.trim().slice(0, 120)}`,
          failureScenario: "Weakening or deleting existing assertions hides regressions behind green CI.",
          minimalFix: "Restore the removed assertion or replace it with an equally strict check.",
        });
      }

      for (const added of file.addedLines) {
        if (!isTest && !isRustInlineTestLine(added.lineNumber)) continue;
        if (isCommentLine(added.text, file.filePath)) continue;
        // Strip quoted RHS strings so fixture text containing "expect(true).toBe(true)" doesn't false-positive
        const codeOnly = stripQuotedStringLiterals(added.text);
        const slop = matchesFakeTestSlop(codeOnly, file.filePath);
        if (slop) {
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
        } else if (isPythonFile(file.filePath)) {
          const pyStrMatch = PY_PATCH_STR_RX.exec(added.text);
          const pyObjMatch = !pyStrMatch ? PY_PATCH_OBJ_RX.exec(added.text) : null;
          let matchedProdFile: string | undefined;
          let mockTargetLabel = "";

          if (pyStrMatch) {
            const target = (pyStrMatch[1] ?? pyStrMatch[2] ?? "").trim();
            mockTargetLabel = target;
            const parts = target.split(".").filter(Boolean);
            const last = parts[parts.length - 1] ?? "";
            const prev = parts.length >= 2 ? parts[parts.length - 2]!.toLowerCase() : "";
            if (modifiedProdBasenames.has(last.toLowerCase())) {
              matchedProdFile = modifiedProdBasenames.get(last.toLowerCase());
            } else if (prev && modifiedProdBasenames.has(prev)) {
              const definedSyms = modifiedPySymbols.get(prev);
              if (
                (definedSyms && definedSyms.size > 0 && definedSyms.has(last)) ||
                ((!definedSyms || definedSyms.size === 0) && !PY_EXTERNAL_MOCK_NAMES.has(last.toLowerCase()))
              ) {
                matchedProdFile = modifiedProdBasenames.get(prev);
              }
            }
          } else if (pyObjMatch) {
            const obj = pyObjMatch[1] ?? pyObjMatch[3] ?? "";
            const attr = pyObjMatch[2] ?? pyObjMatch[4] ?? "";
            mockTargetLabel = `${obj}.${attr}`;
            const objLower = obj.toLowerCase();
            if (modifiedPyClassToFile.has(obj)) {
              matchedProdFile = modifiedPyClassToFile.get(obj);
            } else if (modifiedProdBasenames.has(objLower)) {
              const definedSyms = modifiedPySymbols.get(objLower);
              if (
                (definedSyms && definedSyms.size > 0 && definedSyms.has(attr)) ||
                ((!definedSyms || definedSyms.size === 0) && !PY_EXTERNAL_MOCK_NAMES.has(attr.toLowerCase()))
              ) {
                matchedProdFile = modifiedProdBasenames.get(objLower);
              }
            }
          }

          if (matchedProdFile) {
            findings.push({
              id: nextId(),
              layer: 1,
              severity: "block",
              category: "target_module_mocked",
              file: file.filePath,
              line: added.lineNumber,
              evidence: `Mocks '${mockTargetLabel}' while '${matchedProdFile}' is modified in the same diff.`,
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
