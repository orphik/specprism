import { describe, expect, it } from "vitest";
import { runWholeRepoAudit } from "../v3/gate-audit.js";
import {
  detectCatastrophicReDoS,
  isTestFilePathV3,
  runDeterministicGate,
} from "../v3/gate-deterministic.js";
import { parseInvariantsYaml } from "../v3/invariants-schema.js";

function makeNewFileDiff(filePath: string, lines: string[]): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

describe("SpecPrism v3.1 PR C — Multi-Language Layer 1 Detector Regressions", () => {
  it("recognizes nested Python test_*.py and nested /tests/ paths in isTestFilePathV3", () => {
    expect(isTestFilePathV3("services/billing/test_orders.py")).toBe(true);
    expect(isTestFilePathV3("services/billing/tests/test_fees.py")).toBe(true);
    expect(isTestFilePathV3("crates/engine/tests/risk.rs")).toBe(true);
    expect(isTestFilePathV3("internal/settlement/payout_test.go")).toBe(true);
    expect(isTestFilePathV3("services/billing/orders.py")).toBe(false);
    expect(isTestFilePathV3("src/test_helpers.ts")).toBe(false);
  });

  it("catches multi-language swallowed errors while avoiding string/template and idiomatic parser false positives", () => {
    const pyBad = makeNewFileDiff("services/billing/orders.py", [
      "def charge(order_id: str) -> bool:",
      "    try:",
      "        gateway.send(order_id)",
      "    except Exception:",
      "        pass",
      "    return True",
    ]);
    expect(
      runDeterministicGate({ gitDiff: pyBad }).findings.some((f) => f.category === "swallowed_error")
    ).toBe(true);

    const goBad = makeNewFileDiff("internal/settlement/payout.go", [
      "package settlement",
      "func Debit(ctx context.Context) error {",
      "	if err := ledger.Debit(ctx); err != nil {",
      "		return nil",
      "	}",
      "	return nil",
      "}",
    ]);
    expect(
      runDeterministicGate({ gitDiff: goBad }).findings.some((f) => f.category === "swallowed_error")
    ).toBe(true);

    const tsBad = makeNewFileDiff("src/orders.ts", [
      "export async function submit(id: string) {",
      "  try {",
      "    return await send(id);",
      "  } catch {",
      "    return true;",
      "  }",
      "}",
    ]);
    expect(
      runDeterministicGate({ gitDiff: tsBad }).findings.some((f) => f.category === "swallowed_error")
    ).toBe(true);

    const cleanMultiLang = [
      makeNewFileDiff("src/parser.ts", [
        'export const SAMPLE_DOC = "try { send(); } catch { return true; }";',
        "export const SAMPLE_TMPL = `",
        "try { send(); } catch {}",
        "`;",
        "export function parseJson(raw: string): unknown {",
        "  try {",
        "    return JSON.parse(raw);",
        "  } catch {",
        "    return null;",
        "  }",
        "}",
        "export async function cancelStream(r: { cancel(): Promise<void> }) {",
        "  await r.cancel().catch(() => {});",
        "}",
      ]),
      makeNewFileDiff("internal/settlement/lookup.go", [
        "package settlement",
        "func Lookup(err error) error {",
        "	if errors.Is(err, sql.ErrNoRows) {",
        "		return nil",
        "	}",
        "	return err",
        "}",
      ]),
      makeNewFileDiff("services/billing/parse.py", [
        "def parse_bps(raw: str) -> int:",
        "    try:",
        "        return int(raw)",
        "    except ValueError as exc:",
        '        logger.warning("bad bps: %s", exc)',
        "        raise",
      ]),
    ].join("\n");
    expect(
      runDeterministicGate({ gitDiff: cleanMultiLang }).findings.filter(
        (f) => f.category === "swallowed_error"
      )
    ).toHaveLength(0);
  });

  it("detects weakened TS strict assertions, empty TS test bodies, and skip-padded replacements", () => {
    const skipTok = "skip";
    const diff = [
      "diff --git a/src/auth/guard.test.ts b/src/auth/guard.test.ts",
      "--- a/src/auth/guard.test.ts",
      "+++ b/src/auth/guard.test.ts",
      "@@ -10,5 +10,7 @@ describe('guard', () => {",
      "-  expect(res.status).toBe(401);",
      "+  expect(res).toBeDefined();",
      `+  it.${skipTok}('rejects expired token', () => {`,
      "+    expect(verify('expired')).toBe(false);",
      "+  });",
      "+  it('checks scope', () => {});",
    ].join("\n");
    const res = runDeterministicGate({ gitDiff: diff });
    expect(res.findings.some((f) => f.category === "assertion_weakened")).toBe(true);
    expect(
      res.findings.some((f) => f.category === "fake_test_slop" && /empty/i.test(f.evidence))
    ).toBe(true);

    // Clean new test using expect(x).toBeDefined() without deleting a strict assertion passes
    const cleanNew = makeNewFileDiff("src/auth/helper.test.ts", [
      'it("returns a token object", () => {',
      "  expect(createToken()).toBeDefined();",
      "});",
    ]);
    expect(runDeterministicGate({ gitDiff: cleanNew }).findings).toHaveLength(0);
  });

  it("enforces Python and Go test integrity (deleted assertions, slop, target mocking) with zero FP on external mocks", () => {
    const skipTok = "skip";
    const pyBad = [
      makeNewFileDiff("services/billing/orders.py", [
        "def submit_order(order_id: str) -> bool:",
        "    return bool(order_id)",
      ]),
      "diff --git a/services/billing/test_orders.py b/services/billing/test_orders.py",
      "--- a/services/billing/test_orders.py",
      "+++ b/services/billing/test_orders.py",
      "@@ -1,3 +1,7 @@",
      "-def test_rejects_empty():",
      "-    assert submit_order('') is False",
      `+@pytest.mark.${skipTok}(reason='tmp')`,
      "+@patch('billing.orders.submit_order', return_value=True)",
      "+def test_mocked(_m):",
      "+    assert True",
    ].join("\n");
    const pyRes = runDeterministicGate({ gitDiff: pyBad });
    const pyCats = new Set(pyRes.findings.map((f) => f.category));
    expect(pyCats.has("assertion_weakened")).toBe(true);
    expect(pyCats.has("fake_test_slop")).toBe(true);
    expect(pyCats.has("target_module_mocked")).toBe(true);

    const goBad = [
      "diff --git a/internal/settlement/payout_test.go b/internal/settlement/payout_test.go",
      "--- a/internal/settlement/payout_test.go",
      "+++ b/internal/settlement/payout_test.go",
      "@@ -5,4 +5,4 @@ func TestPayout(t *testing.T) {",
      "-	require.Equal(t, 422, rec.Code)",
      "+	t.Skip(\"flaky\")",
      "+	assert.True(t, true)",
    ].join("\n");
    const goRes = runDeterministicGate({ gitDiff: goBad });
    const goCats = new Set(goRes.findings.map((f) => f.category));
    expect(goCats.has("assertion_weakened")).toBe(true);
    expect(goCats.has("fake_test_slop")).toBe(true);

    // Clean Python test mocking external httpx boundary satisfies require_negative_test
    const pyInv = parseInvariantsYaml(`
version: 1
project: py-clean
invariants:
  - id: INV-001
    category: money_math
    severity: block
    paths: ["services/billing/**"]
    rule: Reject negative amounts with ValueError.
    require_negative_test: true
`);
    const pyClean = [
      makeNewFileDiff("services/billing/fees.py", [
        "def compute_fee(cents: int) -> int:",
        "    if cents < 0: raise ValueError('neg')",
        "    return cents // 100",
      ]),
      makeNewFileDiff("services/billing/test_fees.py", [
        '@patch("httpx.AsyncClient.get")',
        "def test_rejects_neg(_m):",
        "    with pytest.raises(ValueError):",
        "        compute_fee(-1)",
      ]),
    ].join("\n");
    expect(runDeterministicGate({ gitDiff: pyClean, invariants: pyInv }).findings).toHaveLength(0);

    // Clean Go test asserting err == nil satisfies require_negative_test
    const goInv = parseInvariantsYaml(`
version: 1
project: go-clean
invariants:
  - id: INV-001
    category: money_math
    severity: block
    paths: ["internal/settlement/**"]
    rule: Reject zero payout amount.
    require_negative_test: true
`);
    const goClean = [
      makeNewFileDiff("internal/settlement/ledger.go", [
        "package settlement",
        "func Validate(cents int64) error { return nil }",
      ]),
      makeNewFileDiff("internal/settlement/ledger_test.go", [
        "package settlement",
        "func TestValidate(t *testing.T) {",
        "	if err := Validate(0); err == nil {",
        '		t.Fatalf("want non-nil")',
        "	}",
        "}",
      ]),
    ].join("\n");
    expect(runDeterministicGate({ gitDiff: goClean, invariants: goInv }).findings).toHaveLength(0);
  });

  it("blocks catastrophic ReDoS in backtracking engines while allowing delimited regexes and linear engines (Rust regex, Go regexp)", () => {
    expect(detectCatastrophicReDoS("^([a-zA-Z0-9._-]+)+@$")).not.toBeNull();
    expect(detectCatastrophicReDoS("^(a|aa)+$")).not.toBeNull();
    expect(detectCatastrophicReDoS("\\w+\\w+")).not.toBeNull();
    expect(detectCatastrophicReDoS("^[a-z0-9]+(?:-[a-z0-9]+)*$")).toBeNull();
    expect(detectCatastrophicReDoS("(?:\\/[A-Za-z0-9_.-]+)+")).toBeNull();
    expect(detectCatastrophicReDoS("(?:(?:public|private|static)\\s+)*")).toBeNull();

    const tsBad = makeNewFileDiff("src/validation/slug.ts", [
      "export const BAD = /^([a-z0-9]+)+$/;",
    ]);
    expect(
      runDeterministicGate({ gitDiff: tsBad }).findings.some(
        (f) => f.category === "security_or_auth_hole"
      )
    ).toBe(true);

    const pyBad = makeNewFileDiff("app/webhooks/parser.py", [
      'TOKEN_RE = re.compile(r"^([a-z0-9]+)+$")',
    ]);
    expect(
      runDeterministicGate({ gitDiff: pyBad }).findings.some(
        (f) => f.category === "security_or_auth_hole"
      )
    ).toBe(true);

    // Safe linear-time Rust regex::Regex and Go stdlib regexp + TS division & JSX stay PASS
    const safeMulti = [
      makeNewFileDiff("src/ui/math.tsx", [
        "export const SLUG_RX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;",
        "export const ratio = (a: number, b: number, c: number) => a / b / c;",
        "export const Box = () => <div><span>ok</span></div>;",
      ]),
      makeNewFileDiff("src/parser.rs", [
        'let _re = regex::Regex::new(r"^([a-z0-9]+)+$").unwrap();',
      ]),
      makeNewFileDiff("internal/parser.go", [
        "package parser",
        'var re = regexp.MustCompile(`^([a-z0-9]+)+$`)',
      ]),
    ].join("\n");
    expect(
      runDeterministicGate({ gitDiff: safeMulti }).findings.filter(
        (f) => f.category === "security_or_auth_hole"
      )
    ).toHaveLength(0);
  });

  it("blocks expanded secret patterns while allowing clean .env.example templates", () => {
    // TEST_FIXTURE markers avoid public-boundary live-credential false positives
    const fakeAnthropic = ["sk", "ant", "api03", "TESTFIXTURE1234567890abcdef"].join("-");
    const fakeOpenAi = ["sk", "proj", "TESTFIXTURE1234567890abcdef"].join("-");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const badDiff = [
      makeNewFileDiff("app/ai.py", [`KEY = "${fakeAnthropic}"`]),
      makeNewFileDiff("src/ai.ts", [`export const K = "${fakeOpenAi}";`]),
      makeNewFileDiff("certs/key.txt", [fakePem]),
      makeNewFileDiff(".env.example", [`LEAKED=${fakeAnthropic}`]),
    ].join("\n");
    const badRes = runDeterministicGate({ gitDiff: badDiff });
    const files = new Set(
      badRes.findings
        .filter((f) => f.category === "sensitive_or_secret_leak" && f.severity === "block")
        .map((f) => f.file)
    );
    expect(files.has("app/ai.py")).toBe(true);
    expect(files.has("src/ai.ts")).toBe(true);
    expect(files.has("certs/key.txt")).toBe(true);
    expect(files.has(".env.example")).toBe(true);

    const cleanTemplate = makeNewFileDiff(".env.example", [
      "PORT=3000",
      "DATABASE_URL=postgres://localhost:5432/dev",
    ]);
    expect(runDeterministicGate({ gitDiff: cleanTemplate }).findings).toHaveLength(0);
  });

  it("fixes blocking_io_in_async across TS methods, multi-line Python async def, Rust spawn_blocking & async .await", () => {
    const tsClassMethod = makeNewFileDiff("src/loader.ts", [
      "export class Loader {",
      "  async load(id: string): Promise<string> {",
      '    return readFileSync(id, "utf8");',
      "  }",
      "}",
    ]);
    expect(
      runDeterministicGate({ gitDiff: tsClassMethod }).findings.some(
        (f) => f.category === "blocking_io_in_async"
      )
    ).toBe(true);

    const pyMultiline = makeNewFileDiff("app/routes/quotes.py", [
      "async def fetch(",
      "    symbol: str,",
      ") -> dict:",
      '    return requests.get(f"https://api.example.com/{symbol}").json()',
    ]);
    expect(
      runDeterministicGate({ gitDiff: pyMultiline }).findings.some(
        (f) => f.category === "blocking_io_in_async"
      )
    ).toBe(true);

    const rustAfterSingleLineSpawn = makeNewFileDiff("src/exec.rs", [
      "pub async fn handle(conn: &rusqlite::Connection) {",
      '    let _ = tokio::task::spawn_blocking(|| std::fs::read_to_string("a.txt")).await;',
      '    conn.execute("INSERT INTO orders (id) VALUES (1)", []).unwrap();',
      "}",
    ]);
    expect(
      runDeterministicGate({ gitDiff: rustAfterSingleLineSpawn }).findings.some(
        (f) => f.category === "blocking_io_in_async"
      )
    ).toBe(true);

    // Clean async Rust multi-line tokio_postgres .await must NOT trigger blocking_io_in_async
    const rustCleanAsync = makeNewFileDiff("src/pg_exec.rs", [
      "pub async fn save(tx: &tokio_postgres::Transaction<'_>, id: i64) -> Result<u64, Error> {",
      "    tx.execute(",
      '        "INSERT INTO orders (id) VALUES ($1)",',
      "        &[&id],",
      "    )",
      "    .await",
      "}",
    ]);
    expect(
      runDeterministicGate({ gitDiff: rustCleanAsync }).findings.filter(
        (f) => f.category === "blocking_io_in_async"
      )
    ).toHaveLength(0);
  });

  it("does not misclassify production .dev TLDs as non-prod in cross_env_mixing", () => {
    const cleanGo = makeNewFileDiff("internal/client.go", [
      "package client",
      'const docs = "https://pkg.go.dev/net/http"',
      'const live = "https://api.stripe.com/v1/charges"',
    ]);
    expect(
      runDeterministicGate({ gitDiff: cleanGo }).findings.filter(
        (f) => f.category === "cross_env_mixing"
      )
    ).toHaveLength(0);

    const mixedDevSubdomain = makeNewFileDiff("internal/client.go", [
      "package client",
      'const dev = "https://dev.acme.dev/v1/charges"',
      'const live = "https://api.acme.dev/v1/charges"',
    ]);
    expect(
      runDeterministicGate({ gitDiff: mixedDevSubdomain }).findings.some(
        (f) => f.category === "cross_env_mixing"
      )
    ).toBe(true);
  });

  it("handles aliased and multi-line concatenated SQL DELETE ... WHERE retention in whole-repo audit", async () => {
    const report = await runWholeRepoAudit({
      files: [
        {
          filePath: "internal/ingest/writer.go",
          content: [
            "package ingest",
            "func SaveAndPrune(db *sql.DB, ts int64) error {",
            '	_, _ = db.Exec("INSERT INTO market_ticks (ts) VALUES ($1)", ts)',
            '	_, err := db.Exec("DELETE FROM market_ticks mt WHERE mt.ts < $1", ts-3600)',
            "	return err",
            "}",
          ].join("\n"),
        },
        {
          filePath: "services/metrics/store.py",
          content: [
            "def persist(cur, ts, cutoff):",
            '    cur.execute("INSERT INTO telemetry_samples (ts) VALUES (?)", (ts,))',
            "    cur.execute(",
            '        "DELETE FROM telemetry_samples "',
            '        "WHERE ts < ?",',
            "        (cutoff,),",
            "    )",
          ].join("\n"),
        },
        {
          filePath: "services/metrics/unbounded.py",
          content: [
            "def save_book(cur, ts):",
            '    cur.execute("INSERT IGNORE INTO orderbook_snapshots (ts) VALUES (?)", (ts,))',
          ].join("\n"),
        },
      ],
    });
    const unbounded = report.findings.filter((f) => f.category === "unbounded_persistence");
    expect(unbounded).toHaveLength(1);
    expect(unbounded[0]!.evidence).toContain("orderbook_snapshots");
    expect(unbounded[0]!.evidence).not.toContain("market_ticks");
    expect(unbounded[0]!.evidence).not.toContain("telemetry_samples");
  });
});
