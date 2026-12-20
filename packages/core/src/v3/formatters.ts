import type { GateReport } from "./gate-adversarial.js";
import type { RefractionResult } from "./refract.js";

function sanitizeMdInline(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/```/g, "`\u200b`\u200b`")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

function sanitizeFenceBlock(text: string): string {
  return text.replace(/```/g, "``\u200b`");
}

export function formatGateReportMarkdown(report: GateReport): string {
  // Anti-noise Silence Rule: single crisp line on clean PASS
  if (report.verdict === "PASS" && report.findings.length === 0) {
    const mutSuffix = report.mutantsRun > 0 ? `, ${report.mutantsRun} mutants killed` : "";
    return `SpecPrism Gate: PASS (${report.invariantsChecked} invariants checked, ${report.filesChecked} files${mutSuffix}, 0 violations)`;
  }

  const lines: string[] = [
    `## SpecPrism Gate: ${report.verdict}`,
    `Checked ${report.filesChecked} file(s) · ${report.invariantsChecked} invariant(s)` +
      (report.mutantsRun > 0 ? ` · ${report.mutantsRun} mutant(s)` : "") +
      ` · Showing ${report.findings.length}/${report.totalFindingsBeforeClamp} finding(s) (cap ${report.maxFindings})`,
    "",
  ];

  for (const f of report.findings) {
    const loc = sanitizeMdInline(f.line ? `${f.file}:${f.line}` : f.file).replace(/`/g, "");
    const badge = f.severity === "block" ? "BLOCK" : "WARN";
    lines.push(
      `### [${badge}] ${f.category} — \`${loc}\` (Layer ${f.layer}${f.invariantId ? ` · ${f.invariantId}` : ""})`
    );
    lines.push(`- **Evidence:** ${sanitizeMdInline(f.evidence)}`);
    lines.push(`- **Failure mode:** ${sanitizeMdInline(f.failureScenario)}`);
    lines.push(`- **Minimal fix:** ${sanitizeMdInline(f.minimalFix)}`);
    lines.push("");
  }

  if (
    report.comprehensionBrief.riskiestChanges.length > 0 ||
    report.comprehensionBrief.verifyQuestions.length > 0
  ) {
    lines.push("### Comprehension Brief");
    for (const rc of report.comprehensionBrief.riskiestChanges) {
      lines.push(`- Risk: ${sanitizeMdInline(rc)}`);
    }
    for (const q of report.comprehensionBrief.verifyQuestions) {
      lines.push(`- Verify: ${sanitizeMdInline(q)}`);
    }
  }

  return lines.join("\n");
}

export function formatRefractionMarkdown(result: RefractionResult): string {
  const lines: string[] = [
    `## SpecPrism Refract: ${sanitizeMdInline(result.projectName)}`,
    sanitizeMdInline(result.problemStatement),
    "",
    "### Architectural Forks",
  ];

  for (const fork of result.forks) {
    const rec = fork.recommended ? " *(recommended)*" : "";
    lines.push(
      `- **${fork.tier.toUpperCase()} — ${sanitizeMdInline(fork.label)}${rec}:** ${sanitizeMdInline(fork.summary)} (~${fork.estimatedFiles} files, $${fork.monthlyInfraCostUsd}/mo). First failure mode: ${sanitizeMdInline(fork.firstFailureMode)}`
    );
  }

  lines.push("", "### Scope Cuts (Do NOT Build in v1)");
  for (const cut of result.scopeCuts) {
    lines.push(`- **Cut ${sanitizeMdInline(cut.cut)}:** ${sanitizeMdInline(cut.why)}`);
  }

  lines.push("", `### Starter Invariants (${result.starterInvariants.length})`);
  for (const inv of result.starterInvariants) {
    lines.push(
      `- **${inv.id}** [${inv.severity}/${inv.category}] (${inv.paths.map(sanitizeMdInline).join(", ")}): ${sanitizeMdInline(inv.rule)}`
    );
  }

  if (result.assumptionsToVerify && result.assumptionsToVerify.length > 0) {
    lines.push("", `### Assumptions to Verify Live (${result.assumptionsToVerify.length})`);
    for (const asm of result.assumptionsToVerify) {
      lines.push(
        `- **${asm.id}** [${asm.status}] (${asm.paths.map(sanitizeMdInline).join(", ")}): ${sanitizeMdInline(asm.claim)}`
      );
    }
  }

  return lines.join("\n");
}

export function formatBootstrapCharterMarkdown(
  result: RefractionResult,
  invariantsYaml: string
): string {
  const recommended = result.forks.find((f) => f.recommended) ?? result.forks[0]!;
  const lines: string[] = [
    `# Project Bootstrap Charter: ${sanitizeMdInline(result.projectName)}`,
    "",
    sanitizeMdInline(result.problemStatement),
    "",
    "## 1. Recommended Architecture (Start Here)",
    `- **Fork:** ${recommended.tier.toUpperCase()} — ${sanitizeMdInline(recommended.label)}`,
    `- **Summary:** ${sanitizeMdInline(recommended.summary)}`,
    `- **Estimated footprint:** ~${recommended.estimatedFiles} files · $${recommended.monthlyInfraCostUsd}/mo`,
    `- **First failure mode:** ${sanitizeMdInline(recommended.firstFailureMode)}`,
    "",
    "## 2. Explicit v1 Scope Cuts (Do NOT Build)",
    ...result.scopeCuts.map((c) => `- **Cut ${sanitizeMdInline(c.cut)}:** ${sanitizeMdInline(c.why)}`),
    "",
    "## 3. Locked Non-Negotiable Invariants (`.specprism/invariants.yaml`)",
    "Save this exact contract before writing application code:",
    "",
    "```yaml",
    sanitizeFenceBlock(invariantsYaml.trim()),
    "```",
    "",
    "## 4. Mandatory Zero-Bypass Verification Gate",
    ...(result.assumptionsToVerify && result.assumptionsToVerify.length > 0
      ? [
          "Verify every `ASM-*` assumption live and record `observed_value` + `source` in `.specprism/invariants.yaml` before merging guarded code:",
          ...result.assumptionsToVerify.map(
            (a) => `- **${a.id}** (\`${a.paths.join(", ")}\`): ${sanitizeMdInline(a.claim)}`
          ),
          "",
        ]
      : []),
    "Never bypass pre-push hooks (`--no-verify` is forbidden). Every PR must pass:",
    "",
    "```bash",
    "npx specprism@latest gate --base main --invariants .specprism/invariants.yaml",
    "```",
  ];
  return lines.join("\n");
}
