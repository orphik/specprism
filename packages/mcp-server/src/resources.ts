import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILTIN_DIALECT_PROFILES,
  compilePrePromptGuardrails,
  dialectIdToVendorFamily,
  type DialectProfile,
  GUARDRAIL_PRESETS,
  InvariantsFileSchema,
  normalizeVendorFamily,
  serializeInvariantsYaml,
  SPECPRISM_CORE_VERSION,
} from "@specprism/core";

export const SKILL_RESOURCE_URI = "specprism://skill/SKILL.md" as const;
export const PRESETS_RESOURCE_URI = "specprism://invariants/presets" as const;
export const DUAL_HARNESS_HOOKS_RESOURCE_URI = "specprism://guides/dual-harness-hooks" as const;
export const DIALECT_RESOURCE_URI_PREFIX = "specprism://dialects/" as const;
export const DIALECT_RESOURCE_URI_TEMPLATE = "specprism://dialects/{family}" as const;

export const V3_MCP_RESOURCE_URIS = [
  SKILL_RESOURCE_URI,
  PRESETS_RESOURCE_URI,
  DUAL_HARNESS_HOOKS_RESOURCE_URI,
] as const;

export const V3_MCP_RESOURCE_TEMPLATE_URIS = [DIALECT_RESOURCE_URI_TEMPLATE] as const;

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceTemplateDescriptor {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
  _meta?: {
    families: string[];
  };
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export type McpResourceReadResult =
  | { ok: true; contents: [McpResourceContent] }
  | { ok: false; status: 400 | 404; code: -32602 | -32002; message: string };

const DIALECT_FAMILY_SLUG_RX = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const DIALECT_FILENAME_RX = /^([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\.ya?ml$/;
const MAX_DIALECT_FILE_BYTES = 256 * 1024;

export const V3_MCP_RESOURCES: readonly McpResourceDescriptor[] = [
  {
    uri: SKILL_RESOURCE_URI,
    name: "SpecPrism v3 Skill Guide",
    description:
      "Canonical SpecPrism v3 SKILL.md workflow, 3-tool MCP reference, CLI commands, and hard guardrails.",
    mimeType: "text/markdown",
  },
  {
    uri: PRESETS_RESOURCE_URI,
    name: "SpecPrism v3 Pre-Prompt Guardrail Presets",
    description:
      "JSON catalog and starter YAML for all 6 Pre-Prompt Guardrail presets (auth_fail_closed, integer_money_math, sandbox_demo_first, single_db_zero_bloat, no_mocked_core_tests, zero_bypass_ci_gate).",
    mimeType: "application/json",
  },
  {
    uri: DUAL_HARNESS_HOOKS_RESOURCE_URI,
    name: "Dual-Harness Hooks Reference (Claude Code + Antigravity)",
    description:
      "Reference setup for Claude Code (.claude/settings.json), Antigravity (.agents/hooks.json), and shared Node .mjs hooks (.specprism/hooks/pre-tool-guard.mjs & stop-gate.mjs).",
    mimeType: "text/markdown",
  },
] as const;

export function buildGuardrailPresetsResourceText(): string {
  const compiledRules = compilePrePromptGuardrails(
    GUARDRAIL_PRESETS.map((preset) => preset.id),
    []
  );
  const starterInvariantsYaml = serializeInvariantsYaml(
    InvariantsFileSchema.parse({
      version: 1,
      project: "my-project",
      posture: "adversarial",
      max_pr_findings: 3,
      invariants: compiledRules,
    })
  );

  return JSON.stringify(
    {
      version: 1,
      count: GUARDRAIL_PRESETS.length,
      usage:
        "Pass preset IDs in specprism_refract.guardrailPresets (always emitted as severity: block INV-NNN rules) or copy starterInvariantsYaml into .specprism/invariants.yaml.",
      presets: GUARDRAIL_PRESETS.map((preset) => ({
        id: preset.id,
        label: preset.label,
        description: preset.summary,
        summary: preset.summary,
        category: preset.category,
        severity: "block" as const,
        paths: [...preset.paths],
        rule: preset.rule,
        ...(preset.forbid_patterns ? { forbid_patterns: [...preset.forbid_patterns] } : {}),
        require_negative_test: preset.require_negative_test,
        rationale: preset.rationale,
      })),
      starterInvariantsYaml,
    },
    null,
    2
  );
}

export function buildDualHarnessHooksGuideMarkdown(
  specprismVersion: string = SPECPRISM_CORE_VERSION
): string {
  const claudeSettingsJson = JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash|PowerShell",
            hooks: [
              {
                type: "command",
                command: "node",
                args: ["${CLAUDE_PROJECT_DIR}/.specprism/hooks/pre-tool-guard.mjs"],
                timeout: 15,
                onFailure: "block",
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: "node",
                args: ["${CLAUDE_PROJECT_DIR}/.specprism/hooks/stop-gate.mjs"],
                timeout: 120,
                onFailure: "block",
              },
            ],
          },
        ],
      },
    },
    null,
    2
  );

  const antigravityHooksJson = JSON.stringify(
    {
      "specprism-guards": {
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [
              {
                type: "command",
                command: "node ../.specprism/hooks/pre-tool-guard.mjs --harness antigravity",
                timeout: 15,
              },
            ],
          },
        ],
        Stop: [
          {
            type: "command",
            command: "node ../.specprism/hooks/stop-gate.mjs --harness antigravity",
            timeout: 120,
          },
        ],
      },
    },
    null,
    2
  );

  return [
    "# SpecPrism v3 — Dual-Harness Hooks Reference (Claude Code + Antigravity)",
    "",
    "Run one command to scaffold identical guardrails for both Claude Code and Antigravity without overwriting existing hook configs:",
    "",
    "```bash",
    `npx specprism@${specprismVersion} init --hooks`,
    "```",
    "",
    "- Existing `.claude/settings.json`, `.agents/hooks.json`, and `.specprism/hooks/*.mjs` files are preserved unless `--force` is passed.",
    "- Hook scripts are pure Node `.mjs` (no shell/PowerShell wrapper scripts needed on Windows, macOS, or Linux).",
    `- The Stop gate pins the exact generating version (\`specprism@${specprismVersion}\`), never an unpinned moving tag.`,
    "",
    "## 1. Claude Code (`.claude/settings.json`)",
    "",
    "Uses `Bash|PowerShell` on `PreToolUse` so Windows installations without Git Bash remain covered, and `onFailure: \"block\"` so hook errors fail closed:",
    "",
    "```json",
    claudeSettingsJson,
    "```",
    "",
    "## 2. Antigravity (`.agents/hooks.json`)",
    "",
    "Antigravity executes hook commands with `.agents/` as the working directory, so scripts are addressed via `../.specprism/hooks/*.mjs` with `--harness antigravity`:",
    "",
    "```json",
    antigravityHooksJson,
    "```",
    "",
    "## 3. Shared Hook Scripts (`.specprism/hooks/*.mjs`)",
    "",
    "### `.specprism/hooks/pre-tool-guard.mjs`",
    "",
    "Quote-aware command parser that fails closed on missing or malformed stdin JSON and blocks destructive commands before execution:",
    "- **Git hook bypasses**: `--no-verify` (including prefixes `>= 8` chars) and `git commit -n`.",
    "- **Force-pushes**: `git push --force`, `-f`, or `+refspec`.",
    "- **Recursive forced deletion**: `rm -rf`, PowerShell `Remove-Item -Recurse -Force` (including unambiguous flag prefixes `-rec`, `-fo`), and nested shell invocations (`bash`, `sh`, `pwsh`, `powershell`, `cmd`, `eval`, `iex`).",
    "- Quoted commit messages or string literals mentioning blocked flags are not misclassified; unbalanced quotes fall back to unquoted parsing so commands cannot hide behind stray quotes.",
    "",
    "### `.specprism/hooks/stop-gate.mjs`",
    "",
    `Runs the \`$0\` Layer 1 SpecPrism gate before the agent finishes (\`npx -y specprism@${specprismVersion} gate --base main --invariants .specprism/invariants.yaml --no-llm\`):`,
    "- **Loop guard**: exits immediately when `stop_hook_active === true` (Claude Code) or `continuationActive === true` (Antigravity) so the gate runs at most once per continuation.",
    "- **Termination guard**: under Antigravity, only gates normal completion (`terminationReason === \"NO_TOOL_CALL\"`), allowing cancellations and runtime errors through.",
    "- **Bounded output**: truncates diagnostics to 1,500 characters and fails closed on unparseable stdin JSON.",
    "",
    "## 4. Dual-Harness I/O Contract",
    "",
    "| Hook Event | Claude Code | Antigravity (`--harness antigravity`) |",
    "| :--- | :--- | :--- |",
    "| `PreToolUse` input | `payload.tool_input.command` | `payload.toolCall.args.CommandLine` |",
    "| `PreToolUse` allow | exit `0` | stdout `{\"decision\":\"allow\"}` + exit `0` |",
    "| `PreToolUse` block | stderr diagnostic + exit `2` | stdout `{\"decision\":\"deny\",\"reason\":\"...\"}` + exit `0` |",
    "| `Stop` loop guard | `payload.stop_hook_active === true` | `payload.continuationActive === true` |",
    "| `Stop` allow | exit `0` | stdout `{\"decision\":\"allow\"}` + exit `0` |",
    "| `Stop` block | stderr diagnostic + exit `2` | stdout `{\"decision\":\"continue\",\"reason\":\"...\"}` + exit `0` |",
    "",
    "> Note: Hook guards prevent accidental regressions and destructive commands; they complement (and do not replace) OS sandboxes or repository branch protection.",
  ].join("\n");
}

function isWithinDirectory(baseRealDir: string, candidatePath: string): boolean {
  const rel = relative(baseRealDir, candidatePath);
  return (
    rel.length > 0 &&
    !rel.startsWith("..") &&
    !isAbsolute(rel) &&
    !rel.includes("/") &&
    !rel.includes("\\")
  );
}

async function hasDialectYamlFiles(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    const dirPath = st.isSymbolicLink() ? await realpath(path) : path;
    if (!(await lstat(dirPath)).isDirectory()) return false;
    const entries = await readdir(dirPath);
    return entries.some((entry) => DIALECT_FILENAME_RX.test(entry));
  } catch {
    return false;
  }
}

async function resolveDialectsDirectory(
  explicitDir?: string
): Promise<{ dir: string | null; explicit: boolean }> {
  if (explicitDir !== undefined) {
    return { dir: explicitDir, explicit: true };
  }

  const candidates = [
    join(process.cwd(), "dialects"),
    join(process.cwd(), "..", "..", "dialects"),
  ];
  if (import.meta.url.startsWith("file:")) {
    const moduleDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(join(moduleDir, "..", "..", "..", "dialects"));
  }

  for (const candidate of candidates) {
    if (await hasDialectYamlFiles(candidate)) {
      return { dir: candidate, explicit: false };
    }
  }
  return { dir: null, explicit: false };
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function formatDialectProfileAsYaml(profile: DialectProfile): string {
  const lines: string[] = [
    `id: ${profile.id}`,
    `displayName: ${yamlQuote(profile.displayName)}`,
    `version: ${yamlQuote(profile.version)}`,
    `lastVerifiedAt: ${yamlQuote(profile.lastVerifiedAt)}`,
    "modelMatchers:",
    ...profile.modelMatchers.map((m) => `  - ${yamlQuote(m)}`),
    `structuralFormat: ${profile.structuralFormat}`,
    `reasoningStrategy: ${profile.reasoningStrategy}`,
    "rules:",
    ...(profile.rules.avoidPhrases.length > 0
      ? ["  avoidPhrases:", ...profile.rules.avoidPhrases.map((p) => `    - ${yamlQuote(p)}`)]
      : ["  avoidPhrases: []"]),
    `  systemFramingTemplate: ${yamlQuote(profile.rules.systemFramingTemplate)}`,
    "  handoffSectionOrder:",
    ...profile.rules.handoffSectionOrder.map((s) => `    - ${yamlQuote(s)}`),
    `  toolUseGuidance: ${yamlQuote(profile.rules.toolUseGuidance)}`,
    "coachAnnotations:",
    ...profile.coachAnnotations.flatMap((annotation) => [
      `  - ruleKey: ${annotation.ruleKey}`,
      `    badgeLabel: ${yamlQuote(annotation.badgeLabel)}`,
      `    explanation: ${yamlQuote(annotation.explanation)}`,
    ]),
  ];
  return `${lines.join("\n")}\n`;
}

export async function listAvailableDialectFamilies(dialectsDir?: string): Promise<string[]> {
  const resolved = await resolveDialectsDirectory(dialectsDir);
  if (!resolved.dir) {
    return resolved.explicit
      ? []
      : BUILTIN_DIALECT_PROFILES.map((profile) => profile.id)
          .filter((id) => DIALECT_FAMILY_SLUG_RX.test(id))
          .sort();
  }

  let realDir: string;
  let entries: string[];
  try {
    realDir = await realpath(resolved.dir);
    entries = await readdir(realDir);
  } catch {
    return resolved.explicit
      ? []
      : BUILTIN_DIALECT_PROFILES.map((profile) => profile.id)
          .filter((id) => DIALECT_FAMILY_SLUG_RX.test(id))
          .sort();
  }

  const families = new Set<string>();
  for (const entry of entries) {
    const match = DIALECT_FILENAME_RX.exec(entry);
    if (!match) continue;
    const family = match[1]!;
    const candidate = join(realDir, entry);
    if (!isWithinDirectory(realDir, candidate)) continue;
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DIALECT_FILE_BYTES) continue;
      const realCandidate = await realpath(candidate);
      if (!isWithinDirectory(realDir, realCandidate)) continue;
      families.add(family);
    } catch {
      continue;
    }
  }

  return [...families].sort();
}

export async function listMcpResourceTemplates(
  dialectsDir?: string
): Promise<McpResourceTemplateDescriptor[]> {
  const families = await listAvailableDialectFamilies(dialectsDir);
  const familySummary = families.length > 0 ? families.join(", ") : "(none)";
  return [
    {
      uriTemplate: DIALECT_RESOURCE_URI_TEMPLATE,
      name: "SpecPrism Model Dialect Profile",
      description: `Hot-reloadable vendor model dialect YAML profile from dialects/*.yaml. Available families: ${familySummary}. Vendor aliases such as anthropic, google, or openai resolve to the matching profile.`,
      mimeType: "application/yaml",
      _meta: {
        families,
      },
    },
  ];
}

/**
 * Maps a vendor alias (`anthropic`, `x-ai`, `gemini`) to an available dialect family. Only ever returns
 * an entry of `available`, so alias input never becomes a filename. Several profiles for one vendor are
 * ambiguous unless exactly one of them is built in.
 */
function resolveDialectAlias(alias: string, available: readonly string[]): string | null {
  const vendor = normalizeVendorFamily(alias);
  if (!vendor) return null;
  const matches = available.filter((id) =>
    // Core maps this profile to no vendor, because Ollama hosts models from many of them.
    id === "local-ollama-default" ? vendor === "ollama" : dialectIdToVendorFamily(id) === vendor
  );
  if (matches.length === 1) return matches[0]!;
  const builtin = matches.filter((id) => BUILTIN_DIALECT_PROFILES.some((p) => p.id === id));
  return builtin.length === 1 ? builtin[0]! : null;
}

/**
 * Reads `<family>.yaml` or `.yml` with the traversal, symlink, and size checks. Returns `null` when
 * neither file exists.
 */
async function readDialectFile(
  realDir: string,
  family: string,
  uri: string
): Promise<McpResourceReadResult | null> {
  for (const ext of [".yaml", ".yml"] as const) {
    const fileName = `${family}${ext}`;
    const candidate = join(realDir, fileName);
    if (!isWithinDirectory(realDir, candidate)) {
      return {
        ok: false,
        status: 400,
        code: -32602,
        message: "Invalid dialect resource path (path traversal rejected).",
      };
    }

    let st;
    try {
      st = await lstat(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      return {
        ok: false,
        status: 404,
        code: -32002,
        message: `Unknown dialect family '${family}'.`,
      };
    }

    if (st.isSymbolicLink()) {
      return {
        ok: false,
        status: 400,
        code: -32602,
        message: "Invalid dialect resource path (symlink rejected).",
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        status: 400,
        code: -32602,
        message: "Invalid dialect resource path.",
      };
    }
    if (st.size > MAX_DIALECT_FILE_BYTES) {
      return {
        ok: false,
        status: 400,
        code: -32602,
        message: `Dialect resource exceeds maximum allowed size (${MAX_DIALECT_FILE_BYTES} bytes).`,
      };
    }

    const realCandidate = await realpath(candidate);
    if (!isWithinDirectory(realDir, realCandidate)) {
      return {
        ok: false,
        status: 400,
        code: -32602,
        message: "Invalid dialect resource path (path traversal rejected).",
      };
    }

    const text = await readFile(realCandidate, "utf8");
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: "application/yaml",
          text,
        },
      ],
    };
  }

  return null;
}

async function readDialectResource(
  uri: string,
  dialectsDir?: string
): Promise<McpResourceReadResult> {
  const rawFamily = uri.slice(DIALECT_RESOURCE_URI_PREFIX.length);
  if (!rawFamily || !DIALECT_FAMILY_SLUG_RX.test(rawFamily)) {
    return {
      ok: false,
      status: 400,
      code: -32602,
      message:
        "Invalid dialect family in resource URI. Expected a lowercase kebab-case slug (e.g. specprism://dialects/anthropic-claude); path traversal, encodings, and extensions are rejected.",
    };
  }

  const resolved = await resolveDialectsDirectory(dialectsDir);
  if (!resolved.dir) {
    if (resolved.explicit) {
      return {
        ok: false,
        status: 404,
        code: -32002,
        message: `Unknown dialect family '${rawFamily}'.`,
      };
    }
    const builtinId =
      BUILTIN_DIALECT_PROFILES.find((profile) => profile.id === rawFamily)?.id ??
      resolveDialectAlias(
        rawFamily,
        BUILTIN_DIALECT_PROFILES.map((profile) => profile.id)
      );
    const builtin = BUILTIN_DIALECT_PROFILES.find((profile) => profile.id === builtinId);
    if (!builtin) {
      return {
        ok: false,
        status: 404,
        code: -32002,
        message: `Unknown dialect family '${rawFamily}'.`,
      };
    }
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: "application/yaml",
          text: formatDialectProfileAsYaml(builtin),
        },
      ],
    };
  }

  let realDir: string;
  try {
    realDir = await realpath(resolved.dir);
  } catch {
    return {
      ok: false,
      status: 404,
      code: -32002,
      message: `Unknown dialect family '${rawFamily}'.`,
    };
  }

  const exact = await readDialectFile(realDir, rawFamily, uri);
  if (exact) return exact;

  // Alias only after an exact miss, so a present but rejected file is never masked by another profile.
  const aliased = resolveDialectAlias(rawFamily, await listAvailableDialectFamilies(dialectsDir));
  const viaAlias = aliased ? await readDialectFile(realDir, aliased, uri) : null;
  if (viaAlias) return viaAlias;

  return {
    ok: false,
    status: 404,
    code: -32002,
    message: `Unknown dialect family '${rawFamily}'.`,
  };
}

export async function readMcpResource(
  uri: string,
  options: { skillMarkdown?: string; dialectsDir?: string } = {}
): Promise<McpResourceReadResult> {
  if (uri === SKILL_RESOURCE_URI) {
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text:
            options.skillMarkdown ??
            "# SpecPrism v3\nUse specprism_refract, specprism_gate, and specprism_lock_invariant.",
        },
      ],
    };
  }

  if (uri === PRESETS_RESOURCE_URI) {
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: buildGuardrailPresetsResourceText(),
        },
      ],
    };
  }

  if (uri === DUAL_HARNESS_HOOKS_RESOURCE_URI) {
    return {
      ok: true,
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text: buildDualHarnessHooksGuideMarkdown(),
        },
      ],
    };
  }

  if (uri.startsWith(DIALECT_RESOURCE_URI_PREFIX)) {
    return readDialectResource(uri, options.dialectsDir);
  }

  return {
    ok: false,
    status: 404,
    code: -32002,
    message: `Unknown resource '${uri.slice(0, 120)}'.`,
  };
}
