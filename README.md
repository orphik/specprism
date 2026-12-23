# SpecPrism (`specprism`) — Adversarial PR & Invariant Gate for AI Coding Agents

[![npm version](https://img.shields.io/npm/v/specprism?color=6366f1&label=npm%20specprism)](https://www.npmjs.com/package/specprism)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![MCP 2026-07-28](https://img.shields.io/badge/MCP-2026--07--28%20Stateless-0ea5e9)](https://spec-prism.app/mcp)
[![Glama MCP Server](https://glama.ai/mcp/servers/orphik/specprism/badges/score.svg)](https://glama.ai/mcp/servers/orphik/specprism)
[![Glama MCP Connector](https://glama.ai/mcp/connectors/io.github.orphik/specprism/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.orphik/specprism)
[![M8ven Score](https://m8ven.ai/badge/mcp/orphik-specprism-6e9xd3?v=a4f7c187d124e26a99d32fbbde1d516)](https://m8ven.ai/mcp/orphik-specprism-6e9xd3?s=readme)
[![MCPRush](https://mcprush.com/badge/specprism-ai-product-qa-co-architect-mcp/compact.svg)](https://mcprush.com/to/specprism-ai-product-qa-co-architect-mcp?ref=badge)
[![Serverdex](https://serverdex.io/brand/badge.svg)](https://serverdex.io/server/io-github-orphik-specprism?utm_source=badge)
[![SpecPrism v3](https://img.shields.io/badge/SpecPrism%20v3-Silent%20on%20PASS-8b5cf6)](https://spec-prism.app)

**AI coding agents default to cheerleading, deleting or mocking failing tests, and over-engineering simple ideas. SpecPrism v3 stops that before code is written and before PRs merge — with a 20-line `.specprism/invariants.yaml` contract, `$0` deterministic diff forensics, optional diff-scoped mutation checks, and a cross-model adversarial peer audit capped at max 3 findings (silent on `PASS`).**

> **100% Free & MIT Open-Core (Strict Pure BYOK):** Zero seat fees, zero paid tiers, zero token markup, and zero server LLM key fallback. Run Layer 1 forensics (`$0`) with zero login at **[https://spec-prism.app](https://spec-prism.app)**, locally via `npx specprism@latest`, in CI with `orphik/specprism/gate@main`, or through the 3-tool MCP server.

- **Web Workbench (PR Gate & Idea Refraction):** **[https://spec-prism.app](https://spec-prism.app)**
- **SpecPrism v3 Guide:** **[https://spec-prism.app/guide](https://spec-prism.app/guide)**
- **BYOK Vault, Adversarial Posture & `sp_pat_*` Tokens:** **[https://spec-prism.app/settings](https://spec-prism.app/settings)**
- **3-Tool Stateless MCP (`2026-07-28`):** **`https://spec-prism.app/mcp`** · Official MCP Registry ID: `io.github.orphik/specprism`

---

## The 4-Step SpecPrism v3 Loop

1. **Refract Before Coding (`refract`)** — Turn a rough idea into 3 concrete architectural forks (`minimal` / `balanced` / `scale`), explicit v1 scope cuts, Pre-Prompt Guardrails, a Bootstrap Charter, and a ready-to-commit `.specprism/invariants.yaml`.
2. **Enforce Always-On Peer Posture (`colleague.md`)** — Bundle the anti-sycophancy rule (`trigger: always_on` for Antigravity, plus `CLAUDE.md` and `.cursorrules`) so coding agents push back on bad assumptions instead of nodding along.
3. **Gate Every PR With 3 Layers (`gate`)**:
   - **Layer 1 (`$0` Deterministic Forensics, TypeScript/JS · Rust · Python · Go):** Catches weakened/deleted assertions, mocked target modules, `.skip`/`.todo`/`#[ignore]`, tautological tests, swallowed errors, ReDoS-safe `forbid_patterns` rules, `blocking_io_in_async` (incl. sync `rusqlite`), Demo/Prod `cross_env_mixing`, `uncovered_subsystem` checks (`warn` by default, `block` with `require_subsystem_coverage: true`), and path-scoped `assumptions:` with an anti-gaming guard.
   - **Layer 2 (`$0` Diff-Scoped Mutation — `--mutate --test-cmd "npm test"`):** Runs targeted mutations scoped strictly to changed lines across TypeScript/JS, Python, and Rust to expose fake green tests.
   - **Layer 3 (Optional Cross-Model BYOK Peer Audit):** Audits matched invariants, security/auth holes, concurrency/math bugs, egregious bloat, PR claim-vs-diff mismatches (`--claims` / auto-wired PR title & body), and a 5-item AI-agent smell rubric — **hard-capped at 3 findings per PR and silent on clean `PASS`**. Over MCP, it can require a reviewer from a different vendor than the model that wrote the diff ([cross-model routing](#cross-model-peer-routing)).
4. **Lock Every Escaped Bug (`specprism_lock_invariant`)** — Upsert real post-mortem lessons into `.specprism/invariants.yaml` (`INV-NNN`) so the same bug class can never regress.

---

## Quickstart

### 1. Install the Agent Skill & Always-On `colleague.md` Rule
```bash
# Works in Antigravity, Claude Code, Cursor, Codex, Windsurf & Gemini CLI
npx skills add orphik/specprism
```

### 2. Run the `specprism` CLI (Zero Config via `npx`)
```bash
# Scaffold .specprism/ + .agents/rules/colleague.md, CLAUDE.md, .cursorrules
npx specprism@latest init --posture adversarial

# Also add guard + Stop-gate hooks for Claude Code and Antigravity
npx specprism@3.2.3 init --hooks

# Refract a rough idea into 3 forks, scope cuts & .specprism/invariants.yaml
npx specprism@latest refract "Build a multi-tenant payments API with integer-cent math" --out .specprism/invariants.yaml

# Run Layer 1 ($0) PR forensics against main
npx specprism@latest gate --base main --invariants .specprism/invariants.yaml

# Whole-repo cross-PR audit ($0 Layer 1: Demo/Prod mixing, unbounded high-freq INSERTs, assumptions)
npx specprism@latest gate --audit --no-llm

# Add Layer 2 diff-scoped mutation checks + JSON output
npx specprism@latest gate --base main --invariants .specprism/invariants.yaml --mutate --test-cmd "npm test" --json

# Optional Layer 3 cross-model BYOK audit + Claim-vs-Diff check (OPENROUTER_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY)
npx specprism@latest gate --base main --invariants .specprism/invariants.yaml --claims "Simulates 50ms latency across 4 buckets" --model "google/gemini-3.8-flash"
```

`init --hooks` writes `.claude/settings.json`, `.agents/hooks.json`, and two shared Node scripts in `.specprism/hooks/*.mjs` (no shell or PowerShell wrappers). It keeps any hook file you already have unless you pass `--force`.

- **`pre-tool-guard.mjs`** blocks `--no-verify`, force-pushes, and recursive forced deletes before they run.
- **`stop-gate.mjs`** runs the `$0` Layer 1 gate before the agent finishes, pinned to the version that generated it.

### 3. Gate Pull Requests in GitHub Actions (Silent on `PASS`)
```yaml
name: SpecPrism Gate
on:
  pull_request:
permissions:
  contents: read
  pull-requests: write
jobs:
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: orphik/specprism/gate@main
        with:
          invariants-path: .specprism/invariants.yaml
          base-ref: ${{ github.base_ref }}
```

### 4. Connect the 3-Tool Stateless MCP Server (`2026-07-28`)
Configure Streamable HTTP (`https://spec-prism.app/mcp`) with an optional `sp_pat_*` token from **[https://spec-prism.app/settings](https://spec-prism.app/settings)**:
```json
{
  "mcpServers": {
    "specprism": {
      "url": "https://spec-prism.app/mcp",
      "headers": {
        "Authorization": "Bearer sp_pat_YOUR_TOKEN"
      }
    }
  }
}
```

| Tool | Purpose |
| :--- | :--- |
| `specprism_refract` | Idea + Pre-Prompt Guardrail presets + custom rules -> 3 forks, scope cuts, `.specprism/invariants.yaml`, and Bootstrap Charter |
| `specprism_gate` | Unified git diff (or `auditFiles` for whole-repo audit) + optional `invariantsYaml` and `prClaims` -> Layer 1 forensics + optional Layer 3 peer audit (max 3 findings, silent on `PASS`) |
| `specprism_lock_invariant` | Upsert a concrete `INV-NNN` rule into `.specprism/invariants.yaml` |

#### Resources & Prompts (Zero Token Tax Until Used)

The tool surface stays at strictly 3. Reference material is served as read-only resources, so it costs no context until your agent reads it.

| Resource | Contents |
| :--- | :--- |
| `specprism://invariants/presets` | All 6 guardrail presets + starter `invariants.yaml` |
| `specprism://dialects/{family}` | Prompting profile for a model family. Short aliases work: `anthropic`, `google`, `openai`, `deepseek`, `meta`, `mistral`, `qwen`, `xai`, `ollama` |
| `specprism://guides/dual-harness-hooks` | Hook setup reference for Claude Code + Antigravity |
| `specprism://skill/SKILL.md` | The SpecPrism skill guide |

5 prompts cover the loop: `refract_before_code`, `gate_diff_adversarially`, `pre_pr_audit`, `lock_regression`, `audit_invariants_health`.

#### Cross-Model Peer Routing

Models tend to miss their own mistakes. Tell `specprism_gate` who wrote the diff and require a reviewer from another vendor:

```json
{
  "gitDiff": "<unified diff>",
  "authorModel": "anthropic/claude-opus-5-6",
  "differentFamilyOnly": true,
  "enableLlm": true
}
```

This needs an `sp_pat_*` token and a saved BYOK key for a different vendor (or OpenRouter). The result reports `reviewerModel` and `crossFamilyVerified`. If no such reviewer is available, you still get the `$0` Layer 1 result, with the cause in `llmSkippedReason`.

Inspect schemas or test interactively on **[Glama (`orphik/specprism`)](https://glama.ai/mcp/servers/orphik/specprism)** or via the **[Glama Connector](https://glama.ai/mcp/connectors/io.github.orphik/specprism)**.

---

## Example `.specprism/invariants.yaml`

```yaml
version: 1
project: payments-api
posture: adversarial
max_pr_findings: 3
require_subsystem_coverage: false
append_only_tables:
  - ledger_entries
assumptions:
  - id: ASM-001
    paths: ["src/billing/**"]
    claim: "Verify live processor fee bps and webhook retry window from sandbox API docs."
    status: unverified
invariants:
  - id: INV-001
    category: money_math
    severity: block
    paths:
      - "src/billing/**"
    rule: "Compute totals, fees, and refunds using integer cents; never use floating-point parseFloat."
    forbid_patterns:
      - "\\bparseFloat\\s*\\("
    require_negative_test: true
    rationale: "IEEE-754 float drift corrupts ledger totals and refund amounts."
```

---

## Open-Core MIT Architecture

| Package / Directory | npm / Install | Purpose |
| :--- | :--- | :--- |
| [`packages/core`](./packages/core) | [`@specprism/core`](https://www.npmjs.com/package/@specprism/core) | Invariants YAML schema (ReDoS-hardened), `refract` engine, Layer 1 forensics, Layer 2 diff-scoped mutation, Layer 3 peer gate & dialect compiler |
| [`packages/mcp-server`](./packages/mcp-server) | [`@specprism/mcp-server`](https://www.npmjs.com/package/@specprism/mcp-server) | Stateless MCP `2026-07-28` server (`stdio` + Streamable HTTP, 3 tools: `specprism_refract`, `specprism_gate`, `specprism_lock_invariant`, plus read-only resources & 5 prompts) |
| [`packages/cli`](./packages/cli) | [`specprism`](https://www.npmjs.com/package/specprism) | Standalone CLI (`init --hooks`, `refract`, `gate --mutate --json`, `mcp`) |
| [`packages/db`](./packages/db) | [`@specprism/db`](https://www.npmjs.com/package/@specprism/db) | Unified PostgreSQL Drizzle ORM (`@electric-sql/pglite` locally, Postgres + `pgvector` in cloud) & AES-256-GCM BYOK vault |
| [`packages/registry-sync`](./packages/registry-sync) | [`@specprism/registry-sync`](https://www.npmjs.com/package/@specprism/registry-sync) | OpenRouter model catalog sanitizer & Official MCP Registry sync |
| [`dialects/`](./dialects) | Bundled | Hot-reloadable rulebooks across frontier LLM families |
| [`skills/specprism`](./skills/specprism) | `npx skills add orphik/specprism` | Agent Skill + always-on `colleague.md` anti-sycophancy rule |
| [`gate/`](./gate) | `orphik/specprism/gate@main` | Composite GitHub Action for PR invariant gating (silent on clean `PASS`) |

---

## License

100% free, open-source **MIT** license. If SpecPrism saves your team rework, you can support ongoing development via **[GitHub Sponsors (`@orphik`)](https://github.com/sponsors/orphik)**.
