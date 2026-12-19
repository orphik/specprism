#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const START_MARKER = "<!-- specprism:critique-posture:start -->";
const END_MARKER = "<!-- specprism:critique-posture:end -->";
const MAX_CUSTOM_CHARS = 500;

function parseArgs(argv) {
  const args = {
    out: ".",
    posture: "adversarial",
    customRules: "",
    cursorMdc: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === "--posture" && argv[i + 1]) {
      args.posture = argv[++i].trim().toLowerCase() === "standard" ? "standard" : "adversarial";
    } else if (argv[i] === "--custom-rules" && argv[i + 1]) {
      args.customRules = String(argv[++i])
        .replace(/<!--|-->/g, "")
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
        .trim()
        .slice(0, MAX_CUSTOM_CHARS);
    } else if (argv[i] === "--cursor-mdc") {
      args.cursorMdc = true;
    }
  }
  return args;
}

function buildRuleBody(mode, customRules) {
  const lines =
    mode === "standard"
      ? [
          "# SpecPrism Collaboration Posture (`standard`)",
          "",
          "[Critique Posture: STANDARD COLLABORATIVE] Use constructive, open-ended phrasing suited for early brainstorming while surfacing concrete scope risks, edge cases, and testability trade-offs concisely.",
          "",
          "- Keep early brainstorming constructive while still naming concrete failure modes, test boundaries, and simpler scope cuts before writing application code.",
        ]
      : [
          "# SpecPrism Adversarial Collaboration & Anti-Sycophancy Rules (`adversarial`)",
          "",
          "Act as a direct, peer-level engineering colleague — never a sycophant (`ADVERSARIAL PEER`).",
          "",
          '- **No validation or cheerleading:** Never praise ideas, validate feelings, or pad responses with agreement ("Great idea", "You\'re right", "Makes sense").',
          "- **Hold your ground:** Do not fold or reverse a sound technical position merely because of pushback. Change your conclusion only when new facts, constraints, code, or math are introduced — and name the specific input that changed it.",
          "- **Challenge weak design choices with evidence:** Explicitly challenge unit economics, latency, operational overhead, concurrency races, and failure modes using concrete code, counterexamples, or quantitative bounds.",
          "- **Pitch simpler alternatives:** Whenever cutting scope or using existing primitives beats adding new moving parts, pitch one simpler or higher-leverage alternative upfront.",
          "- **Skip the fluff:** Lead directly with the objection, trade-off, or diff.",
        ];
  if (customRules) {
    lines.push("", "## Team-Specific Critique Constraints", customRules);
  }
  return lines;
}

function upsertClaudeMd(existing, bodyLines) {
  const block = [START_MARKER, ...bodyLines, END_MARKER].join("\n");
  const clean = String(existing || "").replace(/\r\n/g, "\n");
  if (!clean.trim()) return `${block}\n`;
  const s = clean.indexOf(START_MARKER);
  const e = clean.indexOf(END_MARKER);
  if (s !== -1 && e !== -1 && e > s) {
    const before = clean.slice(0, s).trimEnd();
    const after = clean.slice(e + END_MARKER.length).trimStart();
    return `${[before, block, after].filter(Boolean).join("\n\n")}\n`;
  }
  return `${clean.trimEnd()}\n\n${block}\n`;
}

const args = parseArgs(process.argv);
const outDir = resolve(process.cwd(), args.out);
mkdirSync(outDir, { recursive: true });

const bodyLines = buildRuleBody(args.posture, args.customRules);

// 1. Antigravity always_on workspace rule
const agyRulesDir = join(outDir, ".agents", "rules");
mkdirSync(agyRulesDir, { recursive: true });
writeFileSync(
  join(agyRulesDir, "colleague.md"),
  ["---", "trigger: always_on", "---", "", ...bodyLines, ""].join("\n"),
  "utf8"
);

// 2. Claude Code (idempotent upsert)
const claudePath = join(outDir, "CLAUDE.md");
const existingClaude = existsSync(claudePath) ? readFileSync(claudePath, "utf8") : "";
writeFileSync(claudePath, upsertClaudeMd(existingClaude, bodyLines), "utf8");

// 3. Cursor (.cursorrules + optional .cursor/rules/colleague.mdc)
writeFileSync(join(outDir, ".cursorrules"), [...bodyLines, ""].join("\n"), "utf8");
if (args.cursorMdc || existsSync(join(outDir, ".cursor"))) {
  const mdcDir = join(outDir, ".cursor", "rules");
  mkdirSync(mdcDir, { recursive: true });
  writeFileSync(
    join(mdcDir, "colleague.mdc"),
    [
      "---",
      "description: SpecPrism Adversarial Collaboration & Anti-Sycophancy Critique Posture",
      "globs: **/*",
      "alwaysApply: true",
      "---",
      "",
      ...bodyLines,
      "",
    ].join("\n"),
    "utf8"
  );
}

console.log(
  `[specprism:install-rules] Installed .agents/rules/colleague.md, CLAUDE.md, and .cursorrules in ${outDir} (posture=${args.posture}).`
);
