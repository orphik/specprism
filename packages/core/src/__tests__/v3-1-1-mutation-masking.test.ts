import { describe, expect, it } from "vitest";
import { maskStringsAndComments } from "../audit/code-masker.js";
import { generateTargetedMutants } from "../audit/mutation-sanity-runner.js";
import { generateDiffScopedMutants } from "../v3/gate-mutation.js";

function allLineNumbers(source: string): Set<number> {
  const count = source.split(/\r?\n/).length;
  return new Set(Array.from({ length: count }, (_, i) => i + 1));
}

describe("SpecPrism v3.1.1 — Mutation Lexer Masking (strings, raw strings, templates & comments)", () => {
  it("never mutates Rust format!() or standard string literals containing > 0 / < 0", () => {
    const source = [
      "pub fn validate_qty(name: &str) -> Result<(), String> {",
      '    let err = format!("{} must be > 0", name);',
      '    let msg = "delta must not be < 0";',
      "    Err(format!(\"{}; {}\", err, msg))",
      "}",
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/risk/validate.rs",
      sourceCode: source,
      changedLineNumbers: allLineNumbers(source),
      maxMutants: 10,
    });

    expect(mutants).toHaveLength(0);
  });

  it("never mutates inside Rust multi-line raw strings (r#\"...\"# and r##\"...\"##)", () => {
    const source = [
      "pub const PORTAL_HTML: &str = r#\"",
      "<script>",
      "  if (qty > 0) {",
      '    alert("value must be < 0 or > 0");',
      "  }",
      "</script>",
      '"#;',
      "pub const NESTED_HTML: &str = r##\"",
      '  const x = qty > 0 ? "#\\"" : "ok";',
      '"##;',
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/portal/mod.rs",
      sourceCode: source,
      changedLineNumbers: allLineNumbers(source),
      maxMutants: 10,
    });

    expect(mutants).toHaveLength(0);
  });

  it("preserves Rust lifetimes while still mutating real comparisons and keeping strings intact", () => {
    const source = [
      "pub fn check<'a>(label: &'a str, qty: i64) -> Result<&'a str, String> {",
      '    if qty > 0 { return Ok(label); } else { return Err(format!("qty must be > 0")); }',
      "}",
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/margin/check.rs",
      sourceCode: source,
      changedLineNumbers: allLineNumbers(source),
      maxMutants: 10,
    });

    expect(mutants.length).toBeGreaterThanOrEqual(1);
    const gtMutant = mutants.find((m) => m.lineNumber === 2 && m.mutatedLine.includes("qty >= 0"));
    expect(gtMutant).toBeDefined();
    expect(gtMutant!.mutatedLine).toContain('format!("qty must be > 0")');
  });

  it("masks JS/TS single-quoted, double-quoted, template literals, and inline/block comments", () => {
    const source = [
      'const err = "amount must be > 0";',
      "const err2 = 'value < 0';",
      "const html = `<script>if (x > 0) { return x < 0; }</script>`;",
      "const x = 1; // must be > 0",
      "/* if (x > 0) { return false; } */",
    ].join("\n");

    const mutants = generateDiffScopedMutants({
      filePath: "src/portal/client.ts",
      sourceCode: source,
      changedLineNumbers: allLineNumbers(source),
      maxMutants: 10,
    });

    expect(mutants).toHaveLength(0);
  });

  it("keeps JS/TS template interpolation expressions mutable while masking surrounding text", () => {
    const source = "const label = `must be > 0: ${qty > 0}`;";
    const mutants = generateDiffScopedMutants({
      filePath: "src/ui/format.ts",
      sourceCode: source,
      changedLineNumbers: new Set([1]),
      maxMutants: 5,
    });

    expect(mutants).toHaveLength(1);
    expect(mutants[0]!.mutatedLine).toBe("const label = `must be > 0: ${qty >= 0}`;");
  });

  it("uses offset splicing so string operands before real comparisons are never mutated", () => {
    const source = 'if (msg !== "> 0" && qty > 0) { return true; }';
    const mutants = generateDiffScopedMutants({
      filePath: "src/validator.ts",
      sourceCode: source,
      changedLineNumbers: new Set([1]),
      maxMutants: 5,
    });

    const gtMutant = mutants.find((m) => m.operator === "boundary_comparison_relax");
    expect(gtMutant).toBeDefined();
    expect(gtMutant!.mutatedLine).toBe('if (msg !== "> 0" && qty >= 0) { return true; }');
  });

  it("preserves exact character lengths and line breaks across languages", () => {
    const rustSrc = "/* a /* b */ c */\r\nlet s = r#\"x > 0\"#;\r\nlet c = '>';\r\n";
    const maskedRust = maskStringsAndComments(rustSrc, "src/lib.rs");
    expect(maskedRust.length).toBe(rustSrc.length);
    expect(maskedRust.split("\r\n").length).toBe(rustSrc.split("\r\n").length);
  });

  it("prevents generateTargetedMutants from mutating status/bool strings while mutating real code", () => {
    const source = [
      'const doc = "Return { status: 401, ok: true } on error";',
      "export function fail() {",
      "  return { status: 401 };",
      "}",
    ].join("\n");

    const mutants = generateTargetedMutants({
      filePath: "src/api/handler.ts",
      sourceCode: source,
      maxMutants: 5,
    });

    expect(mutants).toHaveLength(1);
    expect(mutants[0]!.lineNumber).toBe(3);
    expect(mutants[0]!.mutatedLine).toBe("return { status: 200 };");
  });
});
