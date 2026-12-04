#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyInlineSpecEdit,
  applyRedTeamHardeningPatches,
  assertVerticalStorySlices,
  auditGitDiffAgainstSpec,
  type BrownfieldSourceFile,
  BUILTIN_DIALECT_PROFILES,
  compileFailingBugTickets,
  compileIssueTrackerBacklog,
  compileUatRepairPrompt,
  computeDeterministicSpecDelta,
  exportSpecBundleFiles,
  formatDiffAuditMarkdown,
  formatMcpGradeMarkdown,
  formatMutationSanityMarkdown,
  generateCiSpecDriftReport,
  gradeMcpServerCompliance,
  importExternalMarkdownSpec,
  ingestUatReport,
  MCP_PROTOCOL_VERSION,
  type McpComplianceSnapshot,
  normalizePushedSurfaceJson,
  probeRemoteMcpServerSsrfSafe,
  redTeamSpecAdversarially,
  reverseExtractBrownfieldSpec,
  runTargetedMutationSanity,
  SPECPRISM_CORE_VERSION,
  SpecIterationDocumentSchema,
} from "@specprism/core";
import { runStdioMcpServer } from "@specprism/mcp-server";

export function formatCliBanner(): string {
  return `SpecPrism CLI v${SPECPRISM_CORE_VERSION} (MCP ${MCP_PROTOCOL_VERSION} Stateless Ready)`;
}

export function formatCliHelp(): string {
  return [
    formatCliBanner(),
    "",
    "Usage:",
    "  specprism init                                    Create .specprism/ workspace folder",
    "  specprism validate <path-to-spec.json>            Validate vertical slices & REQ-to-TC coverage",
    "  specprism audit-diff [spec.json] [patch.diff]     Audit git diff vs Regression Shields, route-touch & slop",
    "  specprism mutate-check <spec.json> <src> --test-cmd \"...\"  Run targeted SHALL fault-injection sanity",
    "  specprism import <md-or-dir> [--out spec.json]    Import spec-kit, OpenSpec, or Markdown PRD + loophole score",
    "  specprism adopt <dir-or-file> [--out spec.json]   Reverse-extract brownfield routes/schemas/tests -> spec.json",
    "  specprism redteam [spec.json] [--apply]           Run adversarial Red-Team loophole jury & 1-click shields",
    "  specprism audit-mcp <https-url> [--server-json]   Grade MCP server TDQS, handshake & Registry readiness",
    "  specprism ci-guard [spec.json] [--base v1.json]   Generate PR Spec-Drift Markdown & gate CI",
    "  specprism verify-run <spec.json> <report.json>    Ingest Vitest/Playwright/JUnit UAT [--sync] [--strict]",
    "  specprism sync-surface <project-id> [surface.json] Push .specprism/surface.json to cloud via sp_pat_*",
    "  specprism issues [spec.json] [--out BACKLOG.md]   Export US-* stories to Linear/GitHub Issues & gh CLI",
    "  specprism edit-req <spec.json> <REQ-ID> \"<EARS>\"  Surgically edit an EARS clause & re-verify",
    "  specprism edit-asm <spec.json> <ASM-ID> \"<text>\"  Surgically edit a locked ASM-* assumption",
    "  specprism export <path-to-spec.json> [dir]        Export TRACEABILITY.md, .feature & test files",
    "  specprism delta <v1.json> <v2.json>               Compute DLT-* diffs & Regression Shields",
    "  specprism mcp                                     Start stateless MCP 2026-07-28 stdio server",
    "  specprism --version                               Print CLI & MCP protocol version",
    "",
    "Visual Web Workbench, How-To Guide & Cloud Sync: https://spec-prism.app/guide",
  ].join("\n");
}

interface ParsedVerifyRunArgs {
  specRel: string;
  reportRel: string;
  outRel: string;
  repairRel: string;
  bugsRel: string;
  dialectReq: string;
  strict: boolean;
  sync: boolean;
  projectId: string;
  token: string;
  apiUrl: string;
  commitSha: string;
}

function parseVerifyRunArgs(argv: string[]): ParsedVerifyRunArgs {
  const parsed: ParsedVerifyRunArgs = {
    specRel: "",
    reportRel: "",
    outRel: "",
    repairRel: "",
    bugsRel: "",
    dialectReq: "",
    strict: false,
    sync: false,
    projectId: process.env.SPECPRISM_PROJECT_ID?.trim() ?? "",
    token: process.env.SPECPRISM_TOKEN?.trim() ?? "",
    apiUrl: (process.env.SPECPRISM_API_URL?.trim() || "https://spec-prism.app").replace(/\/+$/, ""),
    commitSha: process.env.GITHUB_SHA?.trim() ?? "",
  };

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--out" && argv[i + 1]) parsed.outRel = argv[++i]!;
    else if (tok === "--repair-out" && argv[i + 1]) parsed.repairRel = argv[++i]!;
    else if (tok === "--bugs-out" && argv[i + 1]) parsed.bugsRel = argv[++i]!;
    else if (tok === "--dialect" && argv[i + 1]) parsed.dialectReq = argv[++i]!;
    else if (tok === "--project-id" && argv[i + 1]) parsed.projectId = argv[++i]!.trim();
    else if (tok === "--token" && argv[i + 1]) parsed.token = argv[++i]!.trim();
    else if (tok === "--api-url" && argv[i + 1])
      parsed.apiUrl = argv[++i]!.trim().replace(/\/+$/, "");
    else if (tok === "--commit" && argv[i + 1]) parsed.commitSha = argv[++i]!.trim();
    else if (tok === "--sync") parsed.sync = true;
    else if (tok === "--strict") parsed.strict = true;
    else if (!tok.startsWith("--")) {
      if (!parsed.specRel) parsed.specRel = tok;
      else if (!parsed.reportRel) parsed.reportRel = tok;
    }
  }
  return parsed;
}

function buildGitHubRunUrlFromEnv(): string | undefined {
  const server = process.env.GITHUB_SERVER_URL?.trim();
  const repo = process.env.GITHUB_REPOSITORY?.trim();
  const runId = process.env.GITHUB_RUN_ID?.trim();
  if (server && repo && runId) {
    return `${server.replace(/\/+$/, "")}/${repo}/actions/runs/${runId}`;
  }
  return undefined;
}

export async function syncUatReportToCloud(params: {
  apiUrl: string;
  projectId: string;
  token: string;
  rawReport: string;
  commitSha?: string;
  ciRunUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ synced: boolean; warning?: string }> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const endpoint = `${params.apiUrl.replace(/\/+$/, "")}/api/specs/${encodeURIComponent(
    params.projectId
  )}/uat`;

  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.token}`,
      },
      body: JSON.stringify({
        report: params.rawReport,
        commitSha: params.commitSha || undefined,
        ciRunUrl: params.ciRunUrl || undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      const warning = `Cloud UAT sync returned HTTP ${res.status}: ${
        errBody.error ?? "remote rejected request"
      }`;
      console.warn(`[specprism:verify-run] WARNING: ${warning}`);
      return { synced: false, warning };
    }

    console.log(`[specprism:verify-run] Cloud UAT Scorecard synced -> ${params.apiUrl}/projects/${params.projectId}`);
    return { synced: true };
  } catch (err) {
    const warning = `Cloud UAT sync skipped (${
      err instanceof Error ? err.message : "network error"
    }) — local UAT gate unaffected.`;
    console.warn(`[specprism:verify-run] WARNING: ${warning}`);
    return { synced: false, warning };
  }
}

export function runCli(argv: string[]): number {
  const [cmd, arg1, arg2, arg3] = argv;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(formatCliHelp());
    return 0;
  }

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(formatCliBanner());
    return 0;
  }

  if (cmd === "init") {
    const dir = resolve(process.cwd(), ".specprism");
    mkdirSync(dir, { recursive: true });
    console.log(`[specprism] Initialized ${dir}`);
    return 0;
  }

  if (cmd === "mcp") {
    const localSpecPath = resolve(process.cwd(), ".specprism/spec.json");
    void runStdioMcpServer({
      async listUserSpecs() {
        if (!existsSync(localSpecPath)) return [];
        const parsed = SpecIterationDocumentSchema.safeParse(
          JSON.parse(readFileSync(localSpecPath, "utf8").replace(/^\uFEFF/, ""))
        );
        return parsed.success
          ? [
              {
                id: parsed.data.projectId,
                title: parsed.data.triage.projectTitle || "Local Workspace Spec",
                stage: parsed.data.stage,
              },
            ]
          : [];
      },
      async loadSpecById(id) {
        if (!existsSync(localSpecPath)) return null;
        const parsed = SpecIterationDocumentSchema.safeParse(
          JSON.parse(readFileSync(localSpecPath, "utf8").replace(/^\uFEFF/, ""))
        );
        return parsed.success && parsed.data.projectId === id ? parsed.data : null;
      },
    });
    return 0;
  }

  if (cmd === "validate") {
    const target = resolve(process.cwd(), arg1 ?? ".specprism/spec.json");
    if (!existsSync(target)) {
      console.error(`[specprism] File not found: ${target}`);
      return 1;
    }
    const raw = JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, "")) as unknown;
    const parsed = SpecIterationDocumentSchema.safeParse(raw);
    if (!parsed.success) {
      console.error(
        "[specprism] Validation failed:\n" +
          parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n")
      );
      return 1;
    }
    try {
      assertVerticalStorySlices(parsed.data.features);
    } catch (err) {
      console.error(`[specprism] ${err instanceof Error ? err.message : "Verticality check failed"}`);
      return 1;
    }
    console.log(
      `[specprism] OK: Verified ${parsed.data.criteria.length} REQ-* -> ${parsed.data.testCases.length} TC-* with 0 orphans.`
    );
    return 0;
  }

  if (cmd === "issues") {
    let specRel = ".specprism/spec.json";
    let outRel = "ISSUES_BACKLOG.md";
    let ghRel = "";
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--gh-script" && argv[i + 1]) ghRel = argv[++i]!;
      else if (!tok.startsWith("--")) specRel = tok;
    }
    const target = resolve(process.cwd(), specRel);
    if (!existsSync(target)) {
      console.error(`[specprism:issues] File not found: ${target}`);
      return 1;
    }
    const doc = SpecIterationDocumentSchema.parse(
      JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, ""))
    );
    const exported = compileIssueTrackerBacklog(doc);
    const outPath = resolve(process.cwd(), outRel);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, exported.backlogMarkdown, "utf8");
    if (ghRel) {
      const ghPath = resolve(process.cwd(), ghRel);
      mkdirSync(dirname(ghPath), { recursive: true });
      writeFileSync(ghPath, exported.ghCliScript, "utf8");
    }
    console.log(
      `[specprism:issues] Exported ${exported.tickets.length} vertical story ticket(s) to ${outPath}`
    );
    return 0;
  }

  if (cmd === "verify-run") {
    const vArgs = parseVerifyRunArgs(argv);
    if (!vArgs.specRel || !vArgs.reportRel) {
      console.error(
        "Usage: specprism verify-run <spec.json> <vitest-playwright-or-junit-report> [--out UAT_REPORT.md] [--repair-out REPAIR_PROMPT.md] [--bugs-out UAT_BUGS.md] [--sync] [--project-id <id>] [--token <sp_pat_*>] [--strict]"
      );
      return 1;
    }

    const specPath = resolve(process.cwd(), vArgs.specRel);
    const reportPath = resolve(process.cwd(), vArgs.reportRel);
    if (!existsSync(specPath) || !existsSync(reportPath)) {
      console.error("[specprism:verify-run] Spec or test report file not found.");
      return 1;
    }

    try {
      const doc = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(specPath, "utf8").replace(/^\uFEFF/, ""))
      );
      const rawReport = readFileSync(reportPath, "utf8");
      const uatRun = ingestUatReport(doc, rawReport);
      const chosenDialectId = vArgs.dialectReq || doc.targetDialectId || "anthropic-claude";
      const dialect =
        BUILTIN_DIALECT_PROFILES.find((d) => d.id === chosenDialectId) ??
        BUILTIN_DIALECT_PROFILES[0]!;
      const repair = compileUatRepairPrompt(doc, uatRun, dialect);
      const bugs = compileFailingBugTickets(doc, uatRun);

      if (vArgs.outRel) {
        const p = resolve(process.cwd(), vArgs.outRel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, uatRun.summaryMarkdown, "utf8");
      }
      if (vArgs.repairRel) {
        const p = resolve(process.cwd(), vArgs.repairRel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, repair.prompt, "utf8");
      }
      if (vArgs.bugsRel) {
        const p = resolve(process.cwd(), vArgs.bugsRel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, bugs.bugsMarkdown, "utf8");
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, uatRun.summaryMarkdown + "\n", "utf8");
      }

      console.log(
        `[specprism:verify-run] ${uatRun.releaseReady ? "READY" : "ITERATION_REQUIRED"}: ${
          uatRun.overallPassRatePct
        }% verified (${uatRun.verifiedReqIds.length}/${doc.criteria.length} REQ-*, ${
          uatRun.failingReqIds.length
        } failing).`
      );
      if (vArgs.strict && !uatRun.releaseReady) {
        return 1;
      }
      return 0;
    } catch (err) {
      console.error(
        `[specprism:verify-run] ${err instanceof Error ? err.message : "UAT verification failed."}`
      );
      return 1;
    }
  }

  if (cmd === "ci-guard") {
    let specRel = ".specprism/spec.json";
    let baseRel = "";
    let outRel = "";
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--base" && argv[i + 1]) baseRel = argv[++i]!;
      else if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (!tok.startsWith("--")) specRel = tok;
    }
    const target = resolve(process.cwd(), specRel);
    if (!existsSync(target)) {
      console.error(`[specprism:ci-guard] File not found: ${target}`);
      return 1;
    }
    const currentRaw = JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, "")) as unknown;
    const basePath = baseRel ? resolve(process.cwd(), baseRel) : "";
    const baselineRaw =
      basePath && existsSync(basePath)
        ? (JSON.parse(readFileSync(basePath, "utf8").replace(/^\uFEFF/, "")) as unknown)
        : undefined;

    const report = generateCiSpecDriftReport({
      currentDoc: currentRaw,
      baselineDoc: baselineRaw,
      specPath: specRel,
    });

    if (outRel) {
      const outPath = resolve(process.cwd(), outRel);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, report.markdownSummary, "utf8");
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.markdownSummary + "\n", "utf8");
    }

    if (!report.passed) {
      console.error(
        `[specprism:ci-guard] BLOCKED (${report.orphanReqIds.length} orphan REQs):\n` +
          report.issues.map((i) => `  - ${i}`).join("\n")
      );
      return 1;
    }
    console.log(
      `[specprism:ci-guard] PASSED: ${report.storyCount} US-* · ${report.reqCount} REQ-* · ${report.testCount} TC-* · 0 orphans.`
    );
    return 0;
  }

  if (cmd === "edit-req") {
    if (!arg1 || !arg2 || !arg3) {
      console.error('Usage: specprism edit-req <spec.json> <REQ-ID> "<new EARS clause>"');
      return 1;
    }
    const target = resolve(process.cwd(), arg1);
    if (!existsSync(target)) {
      console.error(`[specprism] File not found: ${target}`);
      return 1;
    }
    try {
      const doc = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, ""))
      );
      const existing = doc.criteria.find((c) => c.id === arg2);
      if (!existing) {
        console.error(`[specprism] Acceptance criterion ${arg2} not found.`);
        return 1;
      }
      const { document: nextDoc, audit } = applyInlineSpecEdit(doc, {
        kind: "criterion",
        reqId: arg2,
        title: existing.title,
        category: existing.category,
        earsRendered: arg3,
        gwtGiven: existing.gwt.given,
        gwtWhen: existing.gwt.when,
        gwtThen: existing.gwt.then,
      });
      writeFileSync(target, JSON.stringify(nextDoc, null, 2) + "\n", "utf8");
      console.log(
        `[specprism] Updated ${arg2} EARS clause (${audit.orphanReqIds.length} orphan REQs).`
      );
      return 0;
    } catch (err) {
      console.error(`[specprism] ${err instanceof Error ? err.message : "Inline edit failed"}`);
      return 1;
    }
  }

  if (cmd === "edit-asm") {
    if (!arg1 || !arg2 || !arg3) {
      console.error('Usage: specprism edit-asm <spec.json> <ASM-ID> "<new statement>"');
      return 1;
    }
    const target = resolve(process.cwd(), arg1);
    if (!existsSync(target)) {
      console.error(`[specprism] File not found: ${target}`);
      return 1;
    }
    try {
      const doc = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, ""))
      );
      const { document: nextDoc } = applyInlineSpecEdit(doc, {
        kind: "assumption",
        assumptionId: arg2,
        statement: arg3,
      });
      writeFileSync(target, JSON.stringify(nextDoc, null, 2) + "\n", "utf8");
      console.log(`[specprism] Updated locked assumption ${arg2}.`);
      return 0;
    } catch (err) {
      console.error(`[specprism] ${err instanceof Error ? err.message : "Inline edit failed"}`);
      return 1;
    }
  }

  if (cmd === "delta") {
    if (!arg1 || !arg2) {
      console.error("Usage: specprism delta <v1-spec.json> <v2-spec.json>");
      return 1;
    }
    const basePath = resolve(process.cwd(), arg1);
    const nextPath = resolve(process.cwd(), arg2);
    if (!existsSync(basePath) || !existsSync(nextPath)) {
      console.error("[specprism] Base or target spec.json not found.");
      return 1;
    }
    const baseDoc = SpecIterationDocumentSchema.parse(
      JSON.parse(readFileSync(basePath, "utf8").replace(/^\uFEFF/, ""))
    );
    const nextDoc = SpecIterationDocumentSchema.parse(
      JSON.parse(readFileSync(nextPath, "utf8").replace(/^\uFEFF/, ""))
    );
    const delta = computeDeterministicSpecDelta(baseDoc, nextDoc, "CLI Iterative Delta");
    const shields = delta.testImpacts.filter((t) => t.status === "regression_shield").length;
    console.log(
      `[specprism] Delta v${baseDoc.iterationNumber} -> v${nextDoc.iterationNumber}: ${delta.requirementDeltas.length} DLT-* change(s), ${shields} Regression Shield(s).`
    );
    return 0;
  }

  if (cmd === "export") {
    const target = resolve(process.cwd(), arg1 ?? ".specprism/spec.json");
    const outRoot = resolve(process.cwd(), arg2 ?? "./specprism-out");
    if (!existsSync(target)) {
      console.error(`[specprism] File not found: ${target}`);
      return 1;
    }
    const doc = SpecIterationDocumentSchema.parse(
      JSON.parse(readFileSync(target, "utf8").replace(/^\uFEFF/, ""))
    );
    const dialect =
      BUILTIN_DIALECT_PROFILES.find((d) => d.id === doc.targetDialectId) ??
      BUILTIN_DIALECT_PROFILES[0]!;
    const files = exportSpecBundleFiles(doc, dialect);
    for (const file of files) {
      const dest = join(outRoot, file.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.content, "utf8");
    }
    console.log(`[specprism] Exported ${files.length} verified bundle files to ${outRoot}`);
    return 0;
  }

  if (cmd === "audit-diff") {
    let specRel = "";
    let diffRel = "";
    let baseRel = "";
    let outRel = "";
    let strictScope = false;

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--base" && argv[i + 1]) baseRel = argv[++i]!;
      else if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--strict-scope") strictScope = true;
      else if (!tok.startsWith("--")) {
        if (!specRel) specRel = tok;
        else if (!diffRel) diffRel = tok;
      }
    }

    const defaultSpecCandidates = [".specprism/spec.json", "specprism/spec.json"];
    const resolvedSpecPath = specRel
      ? resolve(process.cwd(), specRel)
      : defaultSpecCandidates.map((c) => resolve(process.cwd(), c)).find((p) => existsSync(p)) ??
        resolve(process.cwd(), ".specprism/spec.json");

    if (!existsSync(resolvedSpecPath)) {
      console.error(`[specprism:audit-diff] Spec file not found: ${resolvedSpecPath}`);
      return 1;
    }

    let rawDiff = "";
    if (diffRel) {
      const diffPath = resolve(process.cwd(), diffRel);
      if (!existsSync(diffPath)) {
        console.error(`[specprism:audit-diff] Diff file not found: ${diffPath}`);
        return 1;
      }
      rawDiff = readFileSync(diffPath, "utf8");
    } else {
      try {
        rawDiff = execFileSync("git", ["diff", "HEAD"], {
          cwd: process.cwd(),
          encoding: "utf8",
          maxBuffer: 10 * 1024 * 1024,
        });
      } catch (err) {
        console.error(
          `[specprism:audit-diff] Could not read git diff HEAD (${
            err instanceof Error ? err.message : "git error"
          }). Pass a patch file explicitly.`
        );
        return 1;
      }
    }

    try {
      const spec = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(resolvedSpecPath, "utf8").replace(/^\uFEFF/, ""))
      );
      const baseSpec =
        baseRel && existsSync(resolve(process.cwd(), baseRel))
          ? SpecIterationDocumentSchema.parse(
              JSON.parse(
                readFileSync(resolve(process.cwd(), baseRel), "utf8").replace(/^\uFEFF/, "")
              )
            )
          : undefined;

      const report = auditGitDiffAgainstSpec({
        spec,
        gitDiff: rawDiff,
        baseSpec,
        strictScope,
      });
      const md = formatDiffAuditMarkdown(report);

      if (outRel) {
        const outPath = resolve(process.cwd(), outRel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, md, "utf8");
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n", "utf8");
      }

      console.log(`[specprism:audit-diff] ${report.summary}`);
      for (const v of report.violations) {
        console.log(`  - [${v.severity.toUpperCase()}] ${v.code} (${v.filePath}): ${v.message}`);
      }
      return report.pass ? 0 : 1;
    } catch (err) {
      console.error(
        `[specprism:audit-diff] ${err instanceof Error ? err.message : "Diff audit failed."}`
      );
      return 1;
    }
  }

  if (cmd === "import") {
    let sourceRel = "";
    let outRel = ".specprism/spec.json";
    let auditOutRel = "";
    let titleOverride = "";
    let dialectId = "";

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--audit-out" && argv[i + 1]) auditOutRel = argv[++i]!;
      else if (tok === "--title" && argv[i + 1]) titleOverride = argv[++i]!;
      else if (tok === "--dialect" && argv[i + 1]) dialectId = argv[++i]!;
      else if (!tok.startsWith("--") && !sourceRel) sourceRel = tok;
    }

    if (!sourceRel) {
      console.error(
        "Usage: specprism import <spec.md | .specify | openspec> [--out .specprism/spec.json] [--audit-out LOOPHOLE_AUDIT.md]"
      );
      return 1;
    }

    const sourcePath = resolve(process.cwd(), sourceRel);
    if (!existsSync(sourcePath)) {
      console.error(`[specprism:import] Source path not found: ${sourcePath}`);
      return 1;
    }

    function collectMarkdownFromDir(dir: string, bucket: string[]): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") && entry.name !== ".specify") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          collectMarkdownFromDir(full, bucket);
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          bucket.push(readFileSync(full, "utf8"));
        }
      }
    }

    try {
      let markdown = "";
      if (statSync(sourcePath).isDirectory()) {
        const chunks: string[] = [];
        collectMarkdownFromDir(sourcePath, chunks);
        markdown = chunks.join("\n\n");
      } else {
        markdown = readFileSync(sourcePath, "utf8");
      }

      const result = importExternalMarkdownSpec({
        markdown,
        projectTitle: titleOverride || undefined,
        targetDialectId: dialectId || undefined,
      });

      const outPath = resolve(process.cwd(), outRel);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(result.spec, null, 2) + "\n", "utf8");

      if (auditOutRel) {
        const auditPath = resolve(process.cwd(), auditOutRel);
        mkdirSync(dirname(auditPath), { recursive: true });
        writeFileSync(auditPath, result.auditMarkdown + "\n", "utf8");
      }

      console.log(
        `[specprism:import] Upgraded ${result.detectedFormat} -> ${outPath} (Loophole Immunity: ${result.preImportImmunityScore}/100 -> ${result.postImportImmunityScore}/100, ${result.spec.criteria.length} REQ-* -> ${result.spec.testCases.length} TC-*, 0 orphans).`
      );
      return 0;
    } catch (err) {
      console.error(
        `[specprism:import] ${err instanceof Error ? err.message : "Spec import failed."}`
      );
      return 1;
    }
  }

  if (cmd === "adopt") {
    let sourceRel = "";
    let outRel = ".specprism/spec.json";
    let auditOutRel = "";
    let titleOverride = "";
    let dialectId = "";

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--audit-out" && argv[i + 1]) auditOutRel = argv[++i]!;
      else if (tok === "--title" && argv[i + 1]) titleOverride = argv[++i]!;
      else if (tok === "--dialect" && argv[i + 1]) dialectId = argv[++i]!;
      else if (!tok.startsWith("--") && !sourceRel) sourceRel = tok;
    }

    if (!sourceRel) {
      console.error(
        "Usage: specprism adopt <dir-or-file> [--out .specprism/spec.json] [--audit-out BROWNFIELD_GAPS.md] [--title \"...\"]"
      );
      return 1;
    }

    const sourcePath = resolve(process.cwd(), sourceRel);
    if (!existsSync(sourcePath)) {
      console.error(`[specprism:adopt] Path not found: ${sourcePath}`);
      return 1;
    }

    const IGNORED_DIRS = new Set([
      "node_modules",
      ".git",
      ".next",
      "dist",
      "build",
      "coverage",
      ".turbo",
    ]);

    function toAdoptedRelativePath(fullPath: string, adoptRoot: string, isDirRoot: boolean): string {
      const fromCwd = relative(process.cwd(), fullPath);
      if (fromCwd && !fromCwd.startsWith("..") && !isAbsolute(fromCwd)) {
        return fromCwd.replace(/\\/g, "/");
      }
      if (isDirRoot) {
        const fromAdoptRoot = relative(adoptRoot, fullPath).replace(/\\/g, "/");
        if (fromAdoptRoot && !fromAdoptRoot.startsWith("..") && !isAbsolute(fromAdoptRoot)) {
          return fromAdoptRoot;
        }
      }
      const normFull = fullPath.replace(/\\/g, "/");
      const appOrSrcMatch = /\/((?:app|src|pages|routes|api)\/.+)$/i.exec(normFull);
      return appOrSrcMatch ? appOrSrcMatch[1]! : basename(fullPath);
    }

    function collectBrownfieldFiles(
      dir: string,
      adoptRoot: string,
      bucket: BrownfieldSourceFile[]
    ): void {
      if (bucket.length >= 60) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (bucket.length >= 60) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          collectBrownfieldFiles(full, adoptRoot, bucket);
        } else if (
          entry.isFile() &&
          /\.(?:[cm]?[jt]sx?|py|go|prisma|sql)$/i.test(entry.name) &&
          !entry.name.endsWith(".d.ts")
        ) {
          const st = statSync(full);
          if (st.size <= 128 * 1024) {
            bucket.push({
              path: toAdoptedRelativePath(full, adoptRoot, true),
              content: readFileSync(full, "utf8"),
            });
          }
        }
      }
    }

    try {
      const files: BrownfieldSourceFile[] = [];
      if (statSync(sourcePath).isDirectory()) {
        collectBrownfieldFiles(sourcePath, sourcePath, files);
      } else {
        files.push({
          path: toAdoptedRelativePath(sourcePath, sourcePath, false),
          content: readFileSync(sourcePath, "utf8"),
        });
      }

      const result = reverseExtractBrownfieldSpec({
        files,
        projectTitle: titleOverride || undefined,
        targetDialectId: dialectId || undefined,
      });

      const outPath = resolve(process.cwd(), outRel);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(result.spec, null, 2) + "\n", "utf8");

      if (auditOutRel) {
        const auditPath = resolve(process.cwd(), auditOutRel);
        mkdirSync(dirname(auditPath), { recursive: true });
        writeFileSync(auditPath, result.summaryMarkdown + "\n", "utf8");
      }

      console.log(
        `[specprism:adopt] Extracted ${result.extractedEndpoints.length} endpoint(s) -> ${outPath} (Health: ${result.brownfieldHealthScore}/100, ${result.existingShieldCount} Regression Shield(s), ${result.uncoveredGaps.length} uncovered gap(s) hardened).`
      );
      return 0;
    } catch (err) {
      console.error(
        `[specprism:adopt] ${err instanceof Error ? err.message : "Brownfield adoption failed."}`
      );
      return 1;
    }
  }

  if (cmd === "mutate-check") {
    let specRel = "";
    let targetSrcRel = "";
    let testCmd = "";
    let outRel = "";
    let maxMutants = 3;

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--test-cmd" && argv[i + 1]) testCmd = argv[++i]!;
      else if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--max-mutants" && argv[i + 1]) maxMutants = Number(argv[++i]!) || 3;
      else if (!tok.startsWith("--")) {
        if (!specRel) specRel = tok;
        else if (!targetSrcRel) targetSrcRel = tok;
      }
    }

    if (!specRel || !targetSrcRel || !testCmd.trim()) {
      console.error(
        "Usage: specprism mutate-check <spec.json> <source-file> --test-cmd \"npx vitest run ...\" [--out MUTATION_SANITY.md] [--max-mutants 3]"
      );
      return 1;
    }

    const specPath = resolve(process.cwd(), specRel);
    const targetPath = resolve(process.cwd(), targetSrcRel);
    if (!existsSync(specPath) || !existsSync(targetPath)) {
      console.error("[specprism:mutate-check] Spec or target source file not found.");
      return 1;
    }

    try {
      const spec = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(specPath, "utf8").replace(/^\uFEFF/, ""))
      );
      const report = runTargetedMutationSanity({
        spec,
        targetFilePath: targetPath,
        testCommand: testCmd,
        maxMutants,
      });
      const md = formatMutationSanityMarkdown(report);
      if (outRel) {
        const outPath = resolve(process.cwd(), outRel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, md + "\n", "utf8");
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n", "utf8");
      }
      console.log(`[specprism:mutate-check] ${report.summary}`);
      return report.pass ? 0 : 1;
    } catch (err) {
      console.error(
        `[specprism:mutate-check] ${err instanceof Error ? err.message : "Mutation sanity check failed."}`
      );
      return 1;
    }
  }

  console.error(`Unknown command '${cmd}'. Run 'specprism --help' for usage.`);
  return 1;
}

export async function runCliAsync(argv: string[]): Promise<number> {
  const [cmd] = argv;

  if (cmd === "mcp") {
    const localSpecPath = resolve(process.cwd(), ".specprism/spec.json");
    await runStdioMcpServer({
      async listUserSpecs() {
        if (!existsSync(localSpecPath)) return [];
        const parsed = SpecIterationDocumentSchema.safeParse(
          JSON.parse(readFileSync(localSpecPath, "utf8").replace(/^\uFEFF/, ""))
        );
        return parsed.success
          ? [
              {
                id: parsed.data.projectId,
                title: parsed.data.triage.projectTitle || "Local Workspace Spec",
                stage: parsed.data.stage,
              },
            ]
          : [];
      },
      async loadSpecById(id) {
        if (!existsSync(localSpecPath)) return null;
        const parsed = SpecIterationDocumentSchema.safeParse(
          JSON.parse(readFileSync(localSpecPath, "utf8").replace(/^\uFEFF/, ""))
        );
        return parsed.success && parsed.data.projectId === id ? parsed.data : null;
      },
    });
    return 0;
  }

  if (cmd === "audit-mcp") {
    let target = "";
    let serverJsonRel = "";
    let outRel = "";
    let strict = false;

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--server-json" && argv[i + 1]) serverJsonRel = argv[++i]!;
      else if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--strict") strict = true;
      else if (!tok.startsWith("--") && !target) target = tok.trim();
    }

    if (!target) {
      console.error(
        "Usage: specprism audit-mcp <https-mcp-url | snapshot.json> [--server-json server.json] [--out MCP_AUDIT.md] [--strict]"
      );
      return 1;
    }

    try {
      let serverJson: Record<string, unknown> | undefined;
      if (serverJsonRel) {
        const sjPath = resolve(process.cwd(), serverJsonRel);
        if (!existsSync(sjPath)) {
          console.error(`[specprism:audit-mcp] server.json not found: ${sjPath}`);
          return 1;
        }
        serverJson = JSON.parse(readFileSync(sjPath, "utf8").replace(/^\uFEFF/, "")) as Record<
          string,
          unknown
        >;
      }

      let snapshot: McpComplianceSnapshot;
      if (/^https?:\/\//i.test(target)) {
        snapshot = await probeRemoteMcpServerSsrfSafe(target, { serverJson });
      } else {
        const snapPath = resolve(process.cwd(), target);
        if (!existsSync(snapPath)) {
          console.error(`[specprism:audit-mcp] Snapshot file not found: ${snapPath}`);
          return 1;
        }
        const rawSnap = JSON.parse(
          readFileSync(snapPath, "utf8").replace(/^\uFEFF/, "")
        ) as McpComplianceSnapshot;
        snapshot = serverJson ? { ...rawSnap, serverJson } : rawSnap;
      }

      const report = gradeMcpServerCompliance(snapshot);
      const md = formatMcpGradeMarkdown(report);

      if (outRel) {
        const outPath = resolve(process.cwd(), outRel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, md + "\n", "utf8");
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n", "utf8");
      }

      console.log(
        `[specprism:audit-mcp] Grade ${report.letterGrade} (${report.overallScore}/100) — ${report.toolCount} tool(s) audited on ${report.targetLabel}`
      );
      for (const f of report.findings.filter((x) => !x.passed)) {
        console.log(`  - [FAIL] ${f.checkId}: ${f.summary}`);
      }

      if (strict && report.overallScore < 90) {
        return 1;
      }
      return 0;
    } catch (err) {
      console.error(
        `[specprism:audit-mcp] ${err instanceof Error ? err.message : "MCP audit failed."}`
      );
      return 1;
    }
  }

  if (cmd === "redteam") {
    let specRel = "";
    let outRel = "";
    let applyPatches = false;
    let strict = false;
    let dialectOverride = "";

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--adversary" && argv[i + 1]) dialectOverride = argv[++i]!;
      else if (tok === "--apply") applyPatches = true;
      else if (tok === "--strict") strict = true;
      else if (!tok.startsWith("--") && !specRel) specRel = tok;
    }

    const defaultCandidates = [".specprism/spec.json", "specprism/spec.json"];
    const specPath = specRel
      ? resolve(process.cwd(), specRel)
      : defaultCandidates.map((c) => resolve(process.cwd(), c)).find((p) => existsSync(p)) ??
        resolve(process.cwd(), ".specprism/spec.json");

    if (!existsSync(specPath)) {
      console.error(`[specprism:redteam] Spec file not found: ${specPath}`);
      return 1;
    }

    try {
      const spec = SpecIterationDocumentSchema.parse(
        JSON.parse(readFileSync(specPath, "utf8").replace(/^\uFEFF/, ""))
      );
      const report = await redTeamSpecAdversarially({
        spec,
        adversaryDialectOverride: dialectOverride || undefined,
      });

      if (outRel) {
        const outPath = resolve(process.cwd(), outRel);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, report.reportMarkdown + "\n", "utf8");
      }
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.reportMarkdown + "\n", "utf8");
      }

      if (applyPatches && report.exploits.length > 0) {
        const hardened = applyRedTeamHardeningPatches(spec, report);
        writeFileSync(specPath, JSON.stringify(hardened, null, 2) + "\n", "utf8");
        console.log(
          `[specprism:redteam] Applied ${report.exploits.length} Red-Team shield(s) -> ${specPath} (v${hardened.iterationNumber}, ${hardened.criteria.length} REQ-* -> ${hardened.testCases.length} TC-*, 0 orphans).`
        );
      } else {
        console.log(
          `[specprism:redteam] Loophole Immunity: ${report.loopholeImmunityScore}/100 (${report.exploits.length} exploit vector(s) via ${report.adversaryDialectId} · ${report.evaluationMode}).`
        );
      }

      if (strict && report.exploits.length > 0 && !applyPatches) {
        return 1;
      }
      return 0;
    } catch (err) {
      console.error(
        `[specprism:redteam] ${err instanceof Error ? err.message : "Red-Team audit failed."}`
      );
      return 1;
    }
  }

  if (cmd === "sync-surface") {
    let projectId = process.env.SPECPRISM_PROJECT_ID?.trim() ?? "";
    let surfaceRel = ".specprism/surface.json";
    let token = process.env.SPECPRISM_TOKEN?.trim() ?? "";
    let apiUrl = (process.env.SPECPRISM_API_URL?.trim() || "https://spec-prism.app").replace(
      /\/+$/,
      ""
    );

    const positional: string[] = [];
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--token" && argv[i + 1]) token = argv[++i]!.trim();
      else if (tok === "--api-url" && argv[i + 1])
        apiUrl = argv[++i]!.trim().replace(/\/+$/, "");
      else if (tok === "--project-id" && argv[i + 1]) projectId = argv[++i]!.trim();
      else if (!tok.startsWith("--")) positional.push(tok);
    }
    if (positional[0]) projectId = positional[0];
    if (positional[1]) surfaceRel = positional[1];

    if (!projectId || !token) {
      console.error(
        "Usage: specprism sync-surface <project-id> [surface.json] --token <sp_pat_*> (or set SPECPRISM_TOKEN)"
      );
      return 1;
    }

    const surfacePath = resolve(process.cwd(), surfaceRel);
    if (!existsSync(surfacePath)) {
      console.error(`[specprism:sync-surface] File not found: ${surfacePath}`);
      return 1;
    }

    try {
      const raw = JSON.parse(readFileSync(surfacePath, "utf8").replace(/^\uFEFF/, "")) as unknown;
      const normalized = normalizePushedSurfaceJson(raw, "mcp_push");
      const res = await fetch(`${apiUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "cli-sync-surface",
          method: "tools/call",
          params: {
            _meta: { protocolVersion: MCP_PROTOCOL_VERSION },
            name: "specprism_push_surface",
            arguments: {
              projectId,
              surface: normalized,
            },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) {
        console.error(`[specprism:sync-surface] Failed with HTTP ${res.status}.`);
        return 1;
      }
      console.log(
        `[specprism:sync-surface] Synced ${normalized.codeFileCount} files (${[
          ...normalized.frameworks,
          ...normalized.orms,
          ...normalized.testRunners,
        ].join(", ")}) -> ${apiUrl}/projects/${projectId}`
      );
      return 0;
    } catch (err) {
      console.error(
        `[specprism:sync-surface] ${
          err instanceof Error ? err.message : "Failed to push surface.json."
        }`
      );
      return 1;
    }
  }

  const exitCode = runCli(argv);

  if (cmd === "verify-run") {
    const vArgs = parseVerifyRunArgs(argv);
    const shouldSync = Boolean(vArgs.token && (vArgs.sync || vArgs.projectId));
    if (shouldSync && vArgs.specRel && vArgs.reportRel) {
      const specPath = resolve(process.cwd(), vArgs.specRel);
      const reportPath = resolve(process.cwd(), vArgs.reportRel);
      if (existsSync(specPath) && existsSync(reportPath)) {
        try {
          const doc = SpecIterationDocumentSchema.parse(
            JSON.parse(readFileSync(specPath, "utf8").replace(/^\uFEFF/, ""))
          );
          const targetProjectId = vArgs.projectId || doc.projectId;
          const rawReport = readFileSync(reportPath, "utf8");
          await syncUatReportToCloud({
            apiUrl: vArgs.apiUrl,
            projectId: targetProjectId,
            token: vArgs.token,
            rawReport,
            commitSha: vArgs.commitSha || undefined,
            ciRunUrl: buildGitHubRunUrlFromEnv(),
          });
        } catch {
          // Local runCli already reported schema or file errors
        }
      }
    }
  }

  return exitCode;
}

export function isDirectCliExecution(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
  realpathFn: (path: string) => string = realpathSync
): boolean {
  if (!argv1) return false;
  const directHref = pathToFileURL(resolve(argv1)).href;
  if (metaUrl === directHref) return true;
  try {
    const resolvedSymlinkHref = pathToFileURL(realpathFn(argv1)).href;
    return metaUrl === resolvedSymlinkHref;
  } catch {
    return false;
  }
}

if (isDirectCliExecution(import.meta.url)) {
  void runCliAsync(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
