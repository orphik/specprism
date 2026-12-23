#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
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
  appendOrUpdateInvariant,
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
  createLlmProviderClient,
  exportSpecBundleFiles,
  formatDiffAuditMarkdown,
  formatBootstrapCharterMarkdown,
  formatGateReportMarkdown,
  formatMcpGradeMarkdown,
  formatMutationSanityMarkdown,
  formatRefractionMarkdown,
  generateCiSpecDriftReport,
  gradeMcpServerCompliance,
  type GuardrailPresetId,
  GuardrailPresetIdSchema,
  importExternalMarkdownSpec,
  ingestUatReport,
  type InvariantsFile,
  InvariantsFileSchema,
  type LlmProviderClient,
  MCP_PROTOCOL_VERSION,
  type McpComplianceSnapshot,
  normalizeCritiquePostureMode,
  normalizePushedSurfaceJson,
  parseInvariantsYaml,
  probeRemoteMcpServerSsrfSafe,
  redTeamSpecAdversarially,
  refractIdeaToInvariants,
  renderAntigravityColleagueRuleMarkdown,
  renderCursorCritiqueRuleMarkdown,
  reverseExtractBrownfieldSpec,
  runSpecPrismGate,
  runTargetedMutationSanity,
  runWholeRepoAudit,
  sanitizeCritiqueCustomRules,
  serializeInvariantsYaml,
  SPECPRISM_CORE_VERSION,
  type SpecIterationDocument,
  walkAuditRepoFiles,
  SpecIterationDocumentSchema,
  upsertClaudeMdCritiquePosture,
} from "@specprism/core";
import { runStdioMcpServer } from "@specprism/mcp-server";
import { scaffoldHooks } from "./hook-templates.js";

export function formatCliBanner(): string {
  return `SpecPrism CLI v${SPECPRISM_CORE_VERSION} (MCP ${MCP_PROTOCOL_VERSION} Stateless Ready)`;
}

export function formatCliHelp(): string {
  return [
    formatCliBanner(),
    "",
    "Usage:",
    "  specprism init [--posture adversarial|standard]   Create .specprism/ + .agents/rules/colleague.md, CLAUDE.md, .cursorrules",
    "  specprism init --hooks [--force]                  Also add Claude Code + Antigravity guard & Stop-gate hooks (keeps existing hook files)",
    "  specprism refract \"<idea>\" [--out <yaml>]         Refract idea -> 3 forks, scope cuts & .specprism/invariants.yaml",
    "  specprism gate [--base main] [--diff p] [--pr u] [--mutate --test-cmd \"...\"] [--timeout-ms n] [--json]  3-layer PR gate",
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
    "  specprism worktree <workspace-slug> <US-CODE>     Claim story & create isolated git worktree + fence contract",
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

function validateApiBaseUrl(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/\/+$/, "");
  const parsed = new URL(cleaned);
  const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = h === "localhost" || h === "127.0.0.1" || h === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(
      `Insecure API URL rejected ('${cleaned}'). Use https:// (http:// allowed only for localhost/127.0.0.1).`
    );
  }
  return cleaned;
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
  let safeApiUrl: string;
  try {
    safeApiUrl = validateApiBaseUrl(params.apiUrl);
  } catch (err) {
    return {
      synced: false,
      warning: err instanceof Error ? err.message : "Invalid API URL.",
    };
  }
  const endpoint = `${safeApiUrl}/api/specs/${encodeURIComponent(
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
    let postureMode: "adversarial" | "standard" = "adversarial";
    let customRules = "";
    let writeIdeRules = true;
    let forceCursorMdc = false;
    let withHooks = false;
    let forceHooks = false;

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--posture" && argv[i + 1]) {
        postureMode = normalizeCritiquePostureMode(argv[++i]!.trim().toLowerCase());
      } else if (tok === "--custom-rules" && argv[i + 1]) {
        customRules = sanitizeCritiqueCustomRules(argv[++i]!);
      } else if (tok === "--no-ide-rules") {
        writeIdeRules = false;
      } else if (tok === "--cursor-mdc") {
        forceCursorMdc = true;
      } else if (tok === "--hooks") {
        withHooks = true;
      } else if (tok === "--force") {
        forceHooks = true;
      }
    }
    if (forceHooks && !withHooks) {
      console.error("[specprism:init] --force only applies to hook files; use it with --hooks.");
      return 1;
    }

    const dir = resolve(process.cwd(), ".specprism");
    mkdirSync(dir, { recursive: true });

    const writtenFiles: string[] = [dir];
    if (writeIdeRules) {
      const postureOpts = { mode: postureMode, customRules };

      // 1. Antigravity always_on workspace rule (.agents/rules/colleague.md)
      const agyRulesDir = resolve(process.cwd(), ".agents", "rules");
      mkdirSync(agyRulesDir, { recursive: true });
      const colleaguePath = join(agyRulesDir, "colleague.md");
      writeFileSync(colleaguePath, renderAntigravityColleagueRuleMarkdown(postureOpts), "utf8");
      writtenFiles.push(".agents/rules/colleague.md");

      // 2. Claude Code (CLAUDE.md — idempotent marker upsert preserving existing sections)
      const claudeMdPath = resolve(process.cwd(), "CLAUDE.md");
      const existingClaude = existsSync(claudeMdPath) ? readFileSync(claudeMdPath, "utf8") : "";
      writeFileSync(
        claudeMdPath,
        upsertClaudeMdCritiquePosture(existingClaude, postureOpts),
        "utf8"
      );
      writtenFiles.push("CLAUDE.md");

      // 3. Cursor (.cursorrules + .cursor/rules/colleague.mdc when .cursor/ exists or --cursor-mdc)
      const cursorRulesPath = resolve(process.cwd(), ".cursorrules");
      writeFileSync(cursorRulesPath, renderCursorCritiqueRuleMarkdown(postureOpts), "utf8");
      writtenFiles.push(".cursorrules");

      const cursorDir = resolve(process.cwd(), ".cursor");
      if (forceCursorMdc || existsSync(cursorDir)) {
        const cursorMdcDir = join(cursorDir, "rules");
        mkdirSync(cursorMdcDir, { recursive: true });
        writeFileSync(
          join(cursorMdcDir, "colleague.mdc"),
          renderCursorCritiqueRuleMarkdown({ ...postureOpts, mdcFrontmatter: true }),
          "utf8"
        );
        writtenFiles.push(".cursor/rules/colleague.mdc");
      }
    }

    const hooks = withHooks
      ? scaffoldHooks(process.cwd(), SPECPRISM_CORE_VERSION, forceHooks)
      : { written: [], skipped: [] };
    writtenFiles.push(...hooks.written);

    console.log(
      `[specprism] Initialized ${writtenFiles.join(", ")} (Critique Posture: ${postureMode})`
    );
    for (const { path, content } of hooks.skipped) {
      console.warn(`[specprism:init] Kept existing ${path} (use --hooks --force to overwrite).`);
      if (path.endsWith(".json")) {
        console.warn(`To enable the hooks, merge this into ${path}:\n${content}`);
      }
    }
    return 0;
  }

  if (cmd === "mcp") {
    const localSpecPath =
      [".specprism/spec.json", "specprism/spec.json"]
        .map((c) => resolve(process.cwd(), c))
        .find((p) => existsSync(p)) ?? resolve(process.cwd(), ".specprism/spec.json");
    let localPosture: "adversarial" | "standard" = "adversarial";
    let localCustomRules: string | undefined;
    if (existsSync(localSpecPath)) {
      try {
        const parsedLocal = SpecIterationDocumentSchema.safeParse(
          JSON.parse(readFileSync(localSpecPath, "utf8").replace(/^\uFEFF/, ""))
        );
        if (parsedLocal.success) {
          localPosture = parsedLocal.data.critiquePosture ?? "adversarial";
          localCustomRules = parsedLocal.data.critiqueCustomRules;
        }
      } catch {
        // Ignore malformed local spec at startup
      }
    }
    void runStdioMcpServer({
      critiquePosture: localPosture,
      critiqueCustomRules: localCustomRules,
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
    mkdirSync(outRoot, { recursive: true });
    const realOutRoot = realpathSync(outRoot);
    for (const file of files) {
      if (
        !file.path ||
        isAbsolute(file.path) ||
        /^[A-Za-z]:/.test(file.path) ||
        file.path.includes("\\") ||
        file.path.split("/").includes("..")
      ) {
        console.error(`[specprism] Refusing unsafe export path: ${file.path}`);
        return 1;
      }
      const dest = resolve(realOutRoot, file.path);
      const rel = relative(realOutRoot, dest);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        console.error(`[specprism] Refusing path outside output directory: ${file.path}`);
        return 1;
      }
      mkdirSync(dirname(dest), { recursive: true });
      const realParent = realpathSync(dirname(dest));
      const parentRel = relative(realOutRoot, realParent);
      if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
        console.error(`[specprism] Refusing symlink destination outside output directory: ${file.path}`);
        return 1;
      }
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
        if ((tok.endsWith(".diff") || tok.endsWith(".patch")) && !diffRel) diffRel = tok;
        else if (!specRel) specRel = tok;
        else if (!diffRel) diffRel = tok;
      }
    }

    const defaultSpecCandidates = [".specprism/spec.json", "specprism/spec.json"];
    const resolvedSpecPath = specRel
      ? resolve(process.cwd(), specRel)
      : defaultSpecCandidates.map((c) => resolve(process.cwd(), c)).find((p) => existsSync(p)) ??
        null;

    if (specRel && (!resolvedSpecPath || !existsSync(resolvedSpecPath))) {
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
      const spec =
        resolvedSpecPath && existsSync(resolvedSpecPath)
          ? SpecIterationDocumentSchema.parse(
              JSON.parse(readFileSync(resolvedSpecPath, "utf8").replace(/^\uFEFF/, ""))
            )
          : undefined;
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
        strictScope: Boolean(spec) && strictScope,
        verifyEntryTouch: Boolean(spec),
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

export interface StoryWorktreeContractPayload {
  workspaceSlug: string;
  code: string;
  title: string;
  cardKind: string;
  branchName: string;
  summary: string;
  requirements: Array<{ id: string; ears: string; category?: string }>;
  testCases: Array<{ id: string; title: string; targetFilePath: string; verifiesReqIds: string[] }>;
  lockedPaths: string[];
  allowedPaths: string[];
  architectureRules: string[];
}

export async function planAndExecuteStoryWorktree(params: {
  workspaceSlug: string;
  cardCode: string;
  repoRoot?: string;
  worktreeDir?: string;
  baseRef?: string;
  dryRun?: boolean;
  token?: string;
  apiUrl?: string;
  offlineSpecDoc?: SpecIterationDocument;
  fetchImpl?: typeof fetch;
  gitExec?: (args: string[], cwd: string) => string;
}): Promise<{
  branchName: string;
  worktreeDir: string;
  claimedOnCloud: boolean;
  contract: StoryWorktreeContractPayload;
}> {
  const cleanSlug = params.workspaceSlug.trim();
  if (!/^[A-Za-z0-9_.-]{2,64}$/.test(cleanSlug)) {
    throw new Error(`Invalid workspace slug '${params.workspaceSlug}'.`);
  }

  const normalizedCode = params.cardCode.trim().toUpperCase();
  if (!/^US-\d{1,5}$/.test(normalizedCode)) {
    throw new Error(
      `Invalid story code '${params.cardCode}'. Expected format 'US-001' with zero shell characters.`
    );
  }

  const branchName = `studio/${normalizedCode.toLowerCase()}`;
  const repoRoot = resolve(params.repoRoot ?? process.cwd());
  const defaultSibling = resolve(
    dirname(repoRoot),
    `${basename(repoRoot)}-wt-${normalizedCode.toLowerCase()}`
  );
  const worktreeDir = params.worktreeDir ? resolve(params.worktreeDir) : defaultSibling;
  const baseRef = params.baseRef?.trim() || "HEAD";
  if (
    baseRef.startsWith("-") ||
    !/^[A-Za-z0-9._/@~^-]{1,120}$/.test(baseRef) ||
    baseRef.includes("..")
  ) {
    throw new Error(`Invalid base Git ref '${baseRef}'.`);
  }

  let contract: StoryWorktreeContractPayload | null = null;
  let claimedOnCloud = false;

  if (params.offlineSpecDoc) {
    const doc = params.offlineSpecDoc;
    const allStories = doc.features.flatMap((f) => f.stories);
    const story = allStories.find((s) => s.id.toUpperCase() === normalizedCode);
    if (!story) {
      throw new Error(`Story '${normalizedCode}' not found in offline spec document.`);
    }
    const reqs = doc.criteria
      .filter((r) => r.storyId.toUpperCase() === normalizedCode)
      .map((r) => ({ id: r.id, ears: r.ears.rendered, category: r.category }));
    const reqIdSet = new Set(reqs.map((r) => r.id));
    const tcs = doc.testCases
      .filter((tc) => tc.verifiesReqIds.some((id) => reqIdSet.has(id)))
      .map((tc) => ({
        id: tc.id,
        title: tc.title,
        targetFilePath: tc.targetFilePath,
        verifiesReqIds: tc.verifiesReqIds,
      }));
    const pathMatches = [
      story.touchpoints.entrySurface,
      story.touchpoints.domainLogic,
      story.touchpoints.persistenceOrExternal,
    ]
      .join(" ")
      .match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+/g);
    const inferredLocks = [...new Set(pathMatches ?? [])];

    contract = {
      workspaceSlug: cleanSlug,
      code: normalizedCode,
      title: story.title,
      cardKind: "story",
      branchName,
      summary: `As a ${story.asA}, I want ${story.iWant} so that ${story.soThat}.`,
      requirements: reqs,
      testCases: tcs,
      lockedPaths: inferredLocks,
      allowedPaths: [...new Set([...inferredLocks, ...tcs.map((t) => t.targetFilePath)])],
      architectureRules: doc.triage.lockedAssumptions.map((a) => a.statement),
    };
  } else {
    const token = (params.token ?? process.env.SPECPRISM_TOKEN ?? "").trim();
    if (!token) {
      throw new Error(
        "SPECPRISM_TOKEN (sp_pat_*) is required for cloud board worktree claim, or pass --offline-spec <spec.json>."
      );
    }
    const apiUrl = (params.apiUrl ?? process.env.SPECPRISM_API_URL ?? "https://spec-prism.app").replace(
      /\/+$/,
      ""
    );
    const fetchFn = params.fetchImpl ?? globalThis.fetch;

    if (!params.dryRun) {
      const claimRes = await fetchFn(`${apiUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `wt-claim-${normalizedCode}`,
          method: "tools/call",
          params: {
            _meta: { protocolVersion: MCP_PROTOCOL_VERSION },
            name: "specprism_board",
            arguments: {
              action: "claim_card",
              workspaceSlug: cleanSlug,
              cardCode: normalizedCode,
              branchName,
              agentHarness: "SpecPrism Worktree CLI",
            },
          },
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const claimJson = (await claimRes.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      if (!claimRes.ok || claimJson.error) {
        throw new Error(
          claimJson.error?.message ?? `Unable to claim ${normalizedCode} (HTTP ${claimRes.status}).`
        );
      }
      claimedOnCloud = true;
    }

    const contractRes = await fetchFn(`${apiUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `wt-contract-${normalizedCode}`,
        method: "tools/call",
        params: {
          _meta: { protocolVersion: MCP_PROTOCOL_VERSION },
          name: "specprism_board",
          arguments: {
            action: "get_contract",
            workspaceSlug: cleanSlug,
            cardCode: normalizedCode,
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const contractJson = (await contractRes.json().catch(() => ({}))) as {
      result?: {
        title?: string;
        cardKind?: string;
        summary?: string;
        requirements?: StoryWorktreeContractPayload["requirements"];
        testCases?: StoryWorktreeContractPayload["testCases"];
        lockedPaths?: string[];
        allowedPaths?: string[];
        architectureSummary?: { architectureRules?: string[] };
      };
      error?: { message?: string };
    };
    if (!contractRes.ok || contractJson.error || !contractJson.result) {
      throw new Error(
        contractJson.error?.message ??
          `Unable to fetch contract for ${normalizedCode} (HTTP ${contractRes.status}).`
      );
    }

    contract = {
      workspaceSlug: cleanSlug,
      code: normalizedCode,
      title: contractJson.result.title ?? normalizedCode,
      cardKind: contractJson.result.cardKind ?? "story",
      branchName,
      summary: contractJson.result.summary ?? "",
      requirements: contractJson.result.requirements ?? [],
      testCases: contractJson.result.testCases ?? [],
      lockedPaths: contractJson.result.lockedPaths ?? [],
      allowedPaths: contractJson.result.allowedPaths ?? [],
      architectureRules: contractJson.result.architectureSummary?.architectureRules ?? [],
    };
  }

  if (!params.dryRun) {
    const runGit =
      params.gitExec ??
      ((args: string[], cwd: string) =>
        execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }));

    runGit(["worktree", "add", "-B", branchName, worktreeDir, baseRef], repoRoot);

    const specDir = join(worktreeDir, ".specprism");
    mkdirSync(specDir, { recursive: true });

    const mdLines = [
      `# Active Story Worktree Contract — ${contract.code}: ${contract.title}`,
      "",
      `- **Workspace:** \`${contract.workspaceSlug}\``,
      `- **Isolated Branch:** \`${contract.branchName}\``,
      `- **Card Type:** \`${contract.cardKind}\``,
      "",
      "## Exclusive File Fences (Do NOT Modify Files Outside These Paths)",
      `- **Locked Write Targets:** ${
        contract.lockedPaths.length > 0
          ? contract.lockedPaths.map((p) => `\`${p}\``).join(", ")
          : "_None_"
      }`,
      `- **Allowed Scope:** ${
        contract.allowedPaths.length > 0
          ? contract.allowedPaths.map((p) => `\`${p}\``).join(", ")
          : "_None_"
      }`,
      "",
      "## Acceptance Criteria (100% Must Pass)",
      ...contract.requirements.map((r) => `- **${r.id}**: ${r.ears}`),
      "",
      "## Verification Test Targets",
      ...contract.testCases.map(
        (tc) =>
          `- **${tc.id}** (\`${tc.targetFilePath}\` -> verifies ${tc.verifiesReqIds.join(", ")}): ${tc.title}`
      ),
      ...(contract.architectureRules.length > 0
        ? [
            "",
            "## Workspace Architecture Guardrails",
            ...contract.architectureRules.map((rule) => `- ${rule}`),
          ]
        : []),
      "",
    ];

    writeFileSync(join(specDir, "ACTIVE_STORY.md"), mdLines.join("\n"), "utf8");
    writeFileSync(join(specDir, "active-fence.json"), JSON.stringify(contract, null, 2), "utf8");
  }

  return {
    branchName,
    worktreeDir,
    claimedOnCloud,
    contract,
  };
}

function resolveCliLlmClient(explicitModel?: string): LlmProviderClient | undefined {
  const modelId = explicitModel?.trim() || process.env.SPECPRISM_MODEL?.trim() || "";
  if (!modelId) {
    return undefined;
  }
  if (process.env.OPENROUTER_API_KEY?.trim()) {
    return createLlmProviderClient({
      provider: "openrouter",
      apiKey: process.env.OPENROUTER_API_KEY.trim(),
      modelId,
    });
  }
  if (process.env.ANTHROPIC_API_KEY?.trim()) {
    return createLlmProviderClient({
      provider: "anthropic",
      apiKey: process.env.ANTHROPIC_API_KEY.trim(),
      modelId,
    });
  }
  if (process.env.OPENAI_API_KEY?.trim()) {
    return createLlmProviderClient({
      provider: "openai",
      apiKey: process.env.OPENAI_API_KEY.trim(),
      modelId,
    });
  }
  if (process.env.GOOGLE_API_KEY?.trim()) {
    return createLlmProviderClient({
      provider: "google",
      apiKey: process.env.GOOGLE_API_KEY.trim(),
      modelId,
    });
  }
  return undefined;
}

function isEscapingRelativePath(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/**
 * Resolve a CLI `gate` file argument. For repo-relative paths (including default
 * `.specprism/invariants.yaml`), enforce lexical and `realpathSync` containment
 * inside `cwd` so traversal segments and symlinks cannot escape the repository.
 * Absolute paths (e.g. `$RUNNER_TEMP/specprism-pr-claims.txt`) are allowed as-is.
 */
export function resolveContainedRepoFile(
  cwd: string,
  inputPath: string,
  label: string
): { path: string; exists: boolean } {
  if (inputPath.includes("\0")) {
    throw new Error(`Refusing invalid ${label} path.`);
  }
  const realCwd = realpathSync(cwd);
  const isRepoRelative = !isAbsolute(inputPath) && !/^[A-Za-z]:[\\/]/.test(inputPath);
  const candidate = isRepoRelative ? resolve(realCwd, inputPath) : resolve(inputPath);

  if (isRepoRelative) {
    const lexRel = relative(realCwd, candidate);
    if (isEscapingRelativePath(lexRel)) {
      throw new Error(`Refusing ${label} path outside working directory: ${inputPath}`);
    }
  }

  if (!existsSync(candidate)) {
    if (isRepoRelative) {
      let isSymlink = false;
      try {
        isSymlink = lstatSync(candidate).isSymbolicLink();
      } catch {
        isSymlink = false;
      }
      if (isSymlink) {
        throw new Error(`Refusing symlink ${label} path: ${inputPath}`);
      }
    }
    return { path: candidate, exists: false };
  }

  if (isRepoRelative) {
    const realCandidate = realpathSync(candidate);
    const realRel = relative(realCwd, realCandidate);
    if (isEscapingRelativePath(realRel)) {
      throw new Error(`Refusing ${label} symlink outside working directory: ${inputPath}`);
    }
    return { path: realCandidate, exists: true };
  }

  return { path: candidate, exists: true };
}

const MAX_UNTRACKED_FILES = 100;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 2 * 1024 * 1024;

function buildUntrackedFilesDiff(cwd: string): string {
  let rawList = "";
  try {
    rawList = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }

  const root = resolve(cwd);
  const relPaths = rawList.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_FILES);
  const chunks: string[] = [];
  let totalBytes = 0;

  for (const rel of relPaths) {
    const posixRel = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    const fullPath = resolve(root, rel);
    const containment = relative(root, fullPath);
    if (containment.startsWith("..") || isAbsolute(containment)) {
      continue;
    }

    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_FILE_BYTES) {
      continue;
    }
    if (totalBytes + st.size > MAX_UNTRACKED_TOTAL_BYTES) {
      break;
    }

    let buf: Buffer;
    try {
      buf = readFileSync(fullPath);
    } catch {
      continue;
    }
    if (buf.includes(0)) {
      continue;
    }

    const text = buf.toString("utf8").replace(/\r\n/g, "\n");
    const lines = text.split("\n");
    if (text.endsWith("\n")) {
      lines.pop();
    }
    if (lines.length === 0) {
      continue;
    }

    totalBytes += st.size;
    chunks.push(
      [
        `diff --git a/${posixRel} b/${posixRel}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${posixRel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
      ].join("\n")
    );
  }

  return chunks.join("\n");
}

export function resolveLocalGitDiff(cwd: string, baseRef: string): string {
  const trimmed = baseRef.trim();
  if (
    trimmed &&
    (trimmed.startsWith("-") ||
      !/^[A-Za-z0-9._/@~^-]{1,120}$/.test(trimmed) ||
      trimmed.includes(".."))
  ) {
    throw new Error(`Invalid git base ref '${trimmed}'.`);
  }
  const candidates = trimmed
    ? [
        trimmed,
        ...(trimmed.startsWith("origin/") || trimmed.startsWith("HEAD")
          ? []
          : [`origin/${trimmed}`]),
      ]
    : ["HEAD~1"];
  const execOpts = {
    cwd,
    encoding: "utf8" as const,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
  };

  let trackedDiff = "";
  let resolvedTracked = false;
  for (const ref of candidates) {
    try {
      const mergeBase = execFileSync("git", ["merge-base", "--end-of-options", ref, "HEAD"], execOpts).trim();
      if (mergeBase) {
        const diff = execFileSync("git", ["diff", "--end-of-options", mergeBase], execOpts);
        if (diff.trim()) {
          trackedDiff = diff;
          resolvedTracked = true;
          break;
        }
      }
    } catch {
      // Try next fallback
    }
    try {
      const diff = execFileSync("git", ["diff", "--end-of-options", `${ref}...HEAD`], execOpts);
      if (diff.trim()) {
        trackedDiff = diff;
        resolvedTracked = true;
        break;
      }
    } catch {
      // Try next candidate ref
    }
  }

  if (!resolvedTracked) {
    try {
      trackedDiff = execFileSync("git", ["diff", "HEAD"], execOpts);
    } catch {
      try {
        trackedDiff = execFileSync("git", ["diff"], execOpts);
      } catch {
        trackedDiff = "";
      }
    }
  }

  const untrackedDiff = buildUntrackedFilesDiff(cwd);
  const combined = [trackedDiff.trimEnd(), untrackedDiff.trimEnd()].filter(Boolean).join("\n");
  return combined ? `${combined}\n` : "";
}

async function fetchPublicGitHubPrDiff(rawPrUrl: string): Promise<string> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawPrUrl.trim());
  } catch {
    throw new Error(`Invalid GitHub PR URL: ${rawPrUrl}`);
  }
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "github.com") {
    throw new Error("Only https://github.com/<owner>/<repo>/pull/<number> URLs are allowed.");
  }
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(
    parsedUrl.pathname
  );
  if (!match) {
    throw new Error("URL must match https://github.com/<owner>/<repo>/pull/<number>.");
  }
  const [, owner, repo, prNumber] = match;
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3.diff",
    "User-Agent": "specprism-cli",
  };
  if (process.env.GITHUB_TOKEN?.trim()) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  }
  const res = await fetch(apiUrl, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`GitHub API returned HTTP ${res.status} fetching PR #${prNumber}.`);
  }
  const MAX_DIFF_BYTES = 512 * 1024;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = MAX_DIFF_BYTES - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  return (await res.text()).slice(0, MAX_DIFF_BYTES);
}

async function fetchPublicGitHubPrClaims(rawPrUrl: string): Promise<string> {
  try {
    const parsedUrl = new URL(rawPrUrl.trim());
    if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "github.com") return "";
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(
      parsedUrl.pathname
    );
    if (!match) return "";
    const [, owner, repo, prNumber] = match;
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "specprism-cli",
    };
    if (process.env.GITHUB_TOKEN?.trim()) {
      headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
    }
    const res = await fetch(apiUrl, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return "";
    const MAX_META_BYTES = 32 * 1024;
    let rawJson = "";
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const remaining = MAX_META_BYTES - total;
          if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            break;
          }
          if (value.byteLength > remaining) {
            chunks.push(value.subarray(0, remaining));
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      rawJson = Buffer.concat(chunks).toString("utf8");
    } else {
      rawJson = (await res.text()).slice(0, MAX_META_BYTES);
    }
    const data = JSON.parse(rawJson) as { title?: unknown; body?: unknown };
    const title = typeof data.title === "string" ? data.title.trim() : "";
    const body = typeof data.body === "string" ? data.body.trim() : "";
    return [title, body].filter(Boolean).join("\n\n").slice(0, 8_000);
  } catch {
    return "";
  }
}

export async function runCliAsync(argv: string[]): Promise<number> {
  const [cmd] = argv;

  if (cmd === "mcp") {
    await runStdioMcpServer({});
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

  if (cmd === "refract") {
    let ideaParts: string[] = [];
    let outRel = "";
    let charterOutRel = "";
    let projectName: string | undefined;
    let modelId: string | undefined;
    let posture: "adversarial" | "standard" = "adversarial";
    let noLlm = false;
    let writeYes = false;
    let asJson = false;
    const guardrailPresets: GuardrailPresetId[] = [];
    const customGuardrails: string[] = [];

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--out" && argv[i + 1]) outRel = argv[++i]!;
      else if (tok === "--charter-out" && argv[i + 1]) charterOutRel = argv[++i]!;
      else if (tok === "--project" && argv[i + 1]) projectName = argv[++i]!;
      else if (tok === "--model" && argv[i + 1]) modelId = argv[++i]!;
      else if (tok === "--preset" && argv[i + 1]) {
        const parsedPreset = GuardrailPresetIdSchema.safeParse(argv[++i]!);
        if (!parsedPreset.success) {
          console.error(
            `[specprism:refract] Invalid --preset value. Allowed: ${GuardrailPresetIdSchema.options.join(", ")}`
          );
          return 1;
        }
        guardrailPresets.push(parsedPreset.data);
      } else if (tok === "--guardrail" && argv[i + 1]) {
        customGuardrails.push(argv[++i]!);
      } else if (tok === "--posture" && argv[i + 1]) {
        posture = normalizeCritiquePostureMode(argv[++i]!);
      } else if (tok === "--no-llm") noLlm = true;
      else if (tok === "--yes") writeYes = true;
      else if (tok === "--json") asJson = true;
      else if (!tok.startsWith("--")) ideaParts.push(tok);
    }

    const ideaPrompt = ideaParts.join(" ").trim();
    if (!ideaPrompt) {
      console.error(
        'Usage: specprism refract "<idea prompt>" [--project <name>] [--preset <id>] [--guardrail "<rule>"] [--out .specprism/invariants.yaml] [--charter-out BOOTSTRAP_CHARTER.md] [--posture adversarial|standard] [--model <id>] [--no-llm] [--yes] [--json]'
      );
      return 1;
    }

    try {
      const targetOut = outRel || (writeYes ? ".specprism/invariants.yaml" : "");
      const absOut = targetOut ? resolve(process.cwd(), targetOut) : "";
      let existingInvariants: InvariantsFile | undefined;
      if (absOut && existsSync(absOut)) {
        existingInvariants = parseInvariantsYaml(readFileSync(absOut, "utf8"));
      }

      const llm = noLlm ? undefined : resolveCliLlmClient(modelId);
      const result = await refractIdeaToInvariants({
        ideaPrompt,
        projectName,
        existingInvariants,
        guardrailPresets,
        customGuardrails,
        llm,
        posture,
      });

      let nextFile: InvariantsFile = existingInvariants
        ? existingInvariants
        : InvariantsFileSchema.parse({
            version: 1,
            project: result.projectName,
            posture,
            max_pr_findings: 3,
            invariants: [],
          });
      for (const inv of result.starterInvariants) {
        nextFile = appendOrUpdateInvariant(nextFile, inv);
      }
      if (result.assumptionsToVerify.length > 0) {
        const mergedAssumptions = [...(nextFile.assumptions ?? [])];
        for (const asm of result.assumptionsToVerify) {
          if (!mergedAssumptions.some((existing) => existing.id === asm.id)) {
            mergedAssumptions.push(asm);
          }
        }
        nextFile = InvariantsFileSchema.parse({
          ...nextFile,
          assumptions: mergedAssumptions.slice(0, 30),
        });
      }
      const renderedYaml = serializeInvariantsYaml(nextFile);

      if (absOut && (writeYes || outRel)) {
        mkdirSync(dirname(absOut), { recursive: true });
        writeFileSync(absOut, renderedYaml, "utf8");
      }
      if (charterOutRel) {
        const absCharter = resolve(process.cwd(), charterOutRel);
        mkdirSync(dirname(absCharter), { recursive: true });
        writeFileSync(
          absCharter,
          formatBootstrapCharterMarkdown(result, renderedYaml) + "\n",
          "utf8"
        );
      }

      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatRefractionMarkdown(result));
        if (absOut && (writeYes || outRel)) {
          console.log(`\n[specprism:refract] Wrote invariants -> ${absOut}`);
        }
        if (charterOutRel) {
          console.log(
            `[specprism:refract] Wrote charter -> ${resolve(process.cwd(), charterOutRel)}`
          );
        }
      }
      return 0;
    } catch (err) {
      console.error(
        `[specprism:refract] ${err instanceof Error ? err.message : "Refract failed."}`
      );
      return 1;
    }
  }

  if (cmd === "gate") {
    let baseRef = "main";
    let diffRel = "";
    let prUrl = "";
    let invRel = "";
    let claimsText = "";
    let claimsRel = "";
    let testCmd = "";
    let timeoutMs: number | undefined;
    let modelId: string | undefined;
    let auditMode = false;
    let mutate = false;
    let noLlm = false;
    let format: "markdown" | "json" | "github-comment" = "markdown";

    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--base" && argv[i + 1]) baseRef = argv[++i]!;
      else if (tok === "--diff" && argv[i + 1]) diffRel = argv[++i]!;
      else if (tok === "--pr" && argv[i + 1]) prUrl = argv[++i]!;
      else if (tok === "--invariants" && argv[i + 1]) invRel = argv[++i]!;
      else if (tok === "--claims" && argv[i + 1]) claimsText = argv[++i]!;
      else if (tok === "--claims-file" && argv[i + 1]) claimsRel = argv[++i]!;
      else if (tok === "--test-cmd" && argv[i + 1]) testCmd = argv[++i]!;
      else if (tok === "--timeout-ms" && argv[i + 1]) {
        const parsedTimeout = Number(argv[++i]);
        if (Number.isFinite(parsedTimeout) && parsedTimeout > 0) {
          timeoutMs = Math.floor(parsedTimeout);
        }
      } else if (tok === "--model" && argv[i + 1]) modelId = argv[++i]!;
      else if (tok === "--audit") auditMode = true;
      else if (tok === "--mutate") mutate = true;
      else if (tok === "--no-llm") noLlm = true;
      else if (tok === "--json") format = "json";
      else if (tok === "--format" && argv[i + 1]) {
        const f = argv[++i]!.toLowerCase();
        if (f === "json" || f === "markdown" || f === "github-comment") format = f;
      }
    }

    // Without a test command no mutant can run, so a PASS here would be a false one.
    if (mutate && !testCmd.trim()) {
      console.error(
        '[specprism:gate] --mutate needs --test-cmd, for example: --mutate --test-cmd "npm test". No checks were run.'
      );
      return 1;
    }

    try {
      const invTarget = resolveContainedRepoFile(
        process.cwd(),
        invRel || ".specprism/invariants.yaml",
        "invariants"
      );
      let invariants: InvariantsFile | undefined;
      if (invTarget.exists) {
        invariants = parseInvariantsYaml(readFileSync(invTarget.path, "utf8"));
      } else if (invRel) {
        console.error(`[specprism:gate] Invariants file not found: ${invTarget.path}`);
        return 1;
      }

      const llm = noLlm ? undefined : resolveCliLlmClient(modelId);
      let report;
      if (auditMode) {
        const auditFiles = walkAuditRepoFiles(process.cwd());
        report = await runWholeRepoAudit({
          files: auditFiles,
          invariants,
          llm,
        });
      } else {
        let gitDiff = "";
        let prClaims = claimsText.trim();
        if (claimsRel) {
          const claimsTarget = resolveContainedRepoFile(process.cwd(), claimsRel, "claims-file");
          if (!claimsTarget.exists) {
            console.error(`[specprism:gate] Claims file not found: ${claimsTarget.path}`);
            return 1;
          }
          prClaims = readFileSync(claimsTarget.path, "utf8").trim().slice(0, 8_000);
        }
        if (prUrl) {
          gitDiff = await fetchPublicGitHubPrDiff(prUrl);
          if (!prClaims && !noLlm) {
            prClaims = await fetchPublicGitHubPrClaims(prUrl);
          }
        } else if (diffRel) {
          const diffTarget = resolveContainedRepoFile(process.cwd(), diffRel, "diff");
          if (!diffTarget.exists) {
            console.error(`[specprism:gate] Diff file not found: ${diffTarget.path}`);
            return 1;
          }
          gitDiff = readFileSync(diffTarget.path, "utf8");
        } else {
          gitDiff = resolveLocalGitDiff(process.cwd(), baseRef);
        }

        report = await runSpecPrismGate({
          gitDiff,
          invariants,
          ...(prClaims ? { prClaims } : {}),
          llm,
          mutate:
            mutate
              ? {
                  cwd: process.cwd(),
                  testCommand: testCmd.trim(),
                  maxMutants: 5,
                  ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                }
              : undefined,
        });
      }

      if (format === "json") {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const md = formatGateReportMarkdown(report);
        console.log(md);
        if (process.env.GITHUB_STEP_SUMMARY) {
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n", "utf8");
        }
      }
      return report.verdict === "BLOCK" ? 1 : 0;
    } catch (err) {
      console.error(`[specprism:gate] ${err instanceof Error ? err.message : "Gate failed."}`);
      return 1;
    }
  }

  if (cmd === "worktree") {
    const slugArg = argv[1] ?? "";
    const codeArg = argv[2] ?? "";
    if (!slugArg || !codeArg || slugArg.startsWith("--") || codeArg.startsWith("--")) {
      console.error(
        "Usage: specprism worktree <workspace-slug> <US-CODE> [--dir <path>] [--offline-spec <spec.json>] [--dry-run]"
      );
      return 1;
    }
    let customDir: string | undefined;
    let offlineSpecPath: string | undefined;
    let apiUrl = (process.env.SPECPRISM_API_URL ?? "https://spec-prism.app").replace(/\/+$/, "");
    let token = (process.env.SPECPRISM_TOKEN ?? "").trim();
    let dryRun = false;
    for (let i = 3; i < argv.length; i += 1) {
      const tok = argv[i]!;
      if (tok === "--dir" && argv[i + 1]) customDir = argv[++i]!;
      else if (tok === "--offline-spec" && argv[i + 1]) offlineSpecPath = argv[++i]!;
      else if (tok === "--api-url" && argv[i + 1]) apiUrl = argv[++i]!.replace(/\/+$/, "");
      else if (tok === "--token" && argv[i + 1]) token = argv[++i]!.trim();
      else if (tok === "--dry-run") dryRun = true;
    }
    try {
      const offlineSpecDoc = offlineSpecPath
        ? SpecIterationDocumentSchema.parse(
            JSON.parse(readFileSync(resolve(process.cwd(), offlineSpecPath), "utf8").replace(/^\uFEFF/, ""))
          )
        : undefined;
      const out = await planAndExecuteStoryWorktree({
        workspaceSlug: slugArg,
        cardCode: codeArg,
        worktreeDir: customDir,
        dryRun,
        token,
        apiUrl,
        offlineSpecDoc,
      });
      console.log(
        `[specprism:worktree] ${dryRun ? "Planned" : "Ready"}: ${out.contract.code} on branch '${out.branchName}' -> ${out.worktreeDir}`
      );
      return 0;
    } catch (err) {
      console.error(
        `[specprism:worktree] ${err instanceof Error ? err.message : "Worktree setup failed."}`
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
