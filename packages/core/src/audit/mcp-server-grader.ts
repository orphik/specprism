export const MAX_MCP_PROBE_BYTES = 512 * 1024;

export interface McpToolInspectionEntry {
  name: string;
  description?: string;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema?: {
    type?: string;
    additionalProperties?: boolean;
    properties?: Record<string, { type?: string | string[]; description?: string }>;
    required?: string[];
  };
}

export interface McpComplianceSnapshot {
  targetLabel: string;
  modernInitializeOk: boolean;
  modernProtocolVersion?: string;
  serverName?: string;
  serverVersion?: string;
  hasInstructions: boolean;
  legacyInitializeOk: boolean;
  silentNotificationOk: boolean;
  pingOk: boolean;
  requiresStickySessionHeader: boolean;
  tools: McpToolInspectionEntry[];
  serverJson?: Record<string, unknown>;
}

export interface McpPillarScore {
  id: "protocol_handshake" | "tdqs_schema_safety" | "coherence_budget" | "registry_cloud_readiness";
  label: string;
  earnedPoints: number;
  maxPoints: number;
}

export interface McpComplianceFinding {
  checkId: string;
  pillar: McpPillarScore["id"];
  passed: boolean;
  earnedPoints: number;
  maxPoints: number;
  summary: string;
  earsRemedy?: string;
}

export interface McpComplianceGradeReport {
  targetLabel: string;
  overallScore: number;
  letterGrade: "A+" | "A" | "B" | "C" | "D" | "F";
  toolCount: number;
  pillars: McpPillarScore[];
  findings: McpComplianceFinding[];
  repairPrompt: string;
  badgeMarkdown: string;
}

function isPrivateOrForbiddenHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return true;

  // Reject IPv6 literals ([::1], [fe80::], etc.)
  if (host.startsWith("[") || host.includes(":")) {
    return true;
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }

  // Reject raw IPv4 literals (covers 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 0.0.0.0/8, etc.)
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return true;
  }

  if (!host.includes(".")) {
    return true;
  }

  return false;
}

export function assertSafeRemoteMcpUrl(rawUrl: string): URL {
  const trimmed = (rawUrl ?? "").trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid MCP endpoint URL: provide a valid https:// endpoint.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Unsafe MCP URL blocked: HTTPS is strictly required for remote MCP probing.");
  }

  if (parsed.username || parsed.password) {
    throw new Error("Unsafe MCP URL blocked: embedded URL credentials are prohibited.");
  }

  if (isPrivateOrForbiddenHost(parsed.hostname)) {
    throw new Error(
      "SSRF guard blocked localhost, private/link-local network, or raw IP literal MCP host."
    );
  }

  return parsed;
}

async function readBoundedResponseText(res: Response): Promise<string> {
  const contentLen = Number(res.headers.get("content-length") ?? "0");
  if (contentLen > MAX_MCP_PROBE_BYTES) {
    throw new Error(`Remote MCP response exceeded 512 KB limit (${contentLen} bytes).`);
  }

  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > MAX_MCP_PROBE_BYTES) {
      throw new Error("Remote MCP response exceeded 512 KB limit.");
    }
    return txt;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > MAX_MCP_PROBE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Remote MCP response exceeded 512 KB limit.");
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonOrSseRpc(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  // Streamable HTTP SSE fallback (`data: {...}`)
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload.startsWith("{")) {
        try {
          return JSON.parse(payload) as Record<string, unknown>;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

export async function probeRemoteMcpServerSsrfSafe(
  rawUrl: string,
  options?: {
    fetchImpl?: typeof fetch;
    serverJson?: Record<string, unknown>;
    timeoutMs?: number;
  }
): Promise<McpComplianceSnapshot> {
  const safeUrl = assertSafeRemoteMcpUrl(rawUrl);
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? 8_000;

  async function sendRpc(body: Record<string, unknown>) {
    const res = await fetchFn(safeUrl.toString(), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readBoundedResponseText(res);
    return {
      status: res.status,
      sessionHeader: res.headers.get("mcp-session-id"),
      json: parseJsonOrSseRpc(text),
      rawText: text,
    };
  }

  // 1. Modern initialize (2026-07-28)
  const modernInit = await sendRpc({
    jsonrpc: "2.0",
    id: "sp-grade-init-modern",
    method: "initialize",
    params: {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "specprism-mcp-grader", version: "1.7.0" },
    },
  });

  const modernResult = (modernInit.json?.result ?? null) as Record<string, unknown> | null;
  const modernInitializeOk = modernInit.status === 200 && Boolean(modernResult);
  const serverInfo = (modernResult?.serverInfo ?? {}) as Record<string, unknown>;
  const hasInstructions =
    typeof modernResult?.instructions === "string" && modernResult.instructions.trim().length >= 20;

  // 2. Legacy SDK initialize (2025-03-26 — Glama mcp-proxy / @modelcontextprotocol/sdk baseline)
  const legacyInit = await sendRpc({
    jsonrpc: "2.0",
    id: "sp-grade-init-legacy",
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-proxy-compat-probe", version: "6.9.0" },
    },
  });
  const legacyResult = (legacyInit.json?.result ?? null) as Record<string, unknown> | null;
  const legacyInitializeOk =
    legacyInit.status === 200 &&
    Boolean(legacyResult) &&
    typeof legacyResult?.protocolVersion === "string" &&
    legacyResult.protocolVersion.startsWith("202");

  // 3. Silent notification (notifications/initialized without id)
  const notif = await sendRpc({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  const silentNotificationOk =
    (notif.status === 202 || notif.status === 200 || notif.status === 204) &&
    !notif.json?.error;

  // 4. Health ping
  const ping = await sendRpc({
    jsonrpc: "2.0",
    id: "sp-grade-ping",
    method: "ping",
  });
  const pingOk = ping.status === 200 && Boolean(ping.json?.result) && !ping.json?.error;

  // 5. Tools list
  const toolsCall = await sendRpc({
    jsonrpc: "2.0",
    id: "sp-grade-tools",
    method: "tools/list",
  });
  const requiresStickySessionHeader =
    Boolean(modernInit.sessionHeader) &&
    (toolsCall.status === 400 || toolsCall.status === 404 || Boolean(toolsCall.json?.error));

  const toolsResult = (toolsCall.json?.result ?? {}) as { tools?: McpToolInspectionEntry[] };
  const tools = Array.isArray(toolsResult.tools) ? toolsResult.tools : [];

  return {
    targetLabel: safeUrl.toString(),
    modernInitializeOk,
    modernProtocolVersion:
      typeof modernResult?.protocolVersion === "string" ? modernResult.protocolVersion : undefined,
    serverName: typeof serverInfo.name === "string" ? serverInfo.name : undefined,
    serverVersion: typeof serverInfo.version === "string" ? serverInfo.version : undefined,
    hasInstructions,
    legacyInitializeOk,
    silentNotificationOk,
    pingOk,
    requiresStickySessionHeader,
    tools,
    serverJson: options?.serverJson,
  };
}

function scoreToLetterGrade(score: number): McpComplianceGradeReport["letterGrade"] {
  if (score >= 97) return "A+";
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

export function gradeMcpServerCompliance(
  snapshot: McpComplianceSnapshot
): McpComplianceGradeReport {
  const findings: McpComplianceFinding[] = [];
  const sys = snapshot.serverName || "MCP Server";

  // --- PILLAR 1: Protocol & Lifecycle Handshake (25 pts) ---
  findings.push({
    checkId: "PROTO-01",
    pillar: "protocol_handshake",
    passed: snapshot.modernInitializeOk,
    earnedPoints: snapshot.modernInitializeOk ? 10 : 0,
    maxPoints: 10,
    summary: snapshot.modernInitializeOk
      ? `Modern initialize handshake succeeded (${snapshot.modernProtocolVersion ?? "OK"}).`
      : "Modern initialize JSON-RPC call failed or omitted serverInfo/capabilities.",
    earsRemedy: snapshot.modernInitializeOk
      ? undefined
      : `WHEN a client sends initialize over JSON-RPC 2.0, THE ${sys} SHALL return HTTP 200 with protocolVersion, capabilities, and serverInfo.`,
  });

  findings.push({
    checkId: "PROTO-02",
    pillar: "protocol_handshake",
    passed: snapshot.legacyInitializeOk,
    earnedPoints: snapshot.legacyInitializeOk ? 5 : 0,
    maxPoints: 5,
    summary: snapshot.legacyInitializeOk
      ? "Backward-compatible 2025-03-26 SDK negotiation succeeded (Glama mcp-proxy ready)."
      : "Server rejected or mis-negotiated legacy 2025-03-26 client protocolVersion.",
    earsRemedy: snapshot.legacyInitializeOk
      ? undefined
      : `WHEN an MCP SDK or gateway sends initialize with protocolVersion 2024-11-05 or 2025-03-26, THE ${sys} SHALL echo a mutually supported protocolVersion instead of failing handshake.`,
  });

  findings.push({
    checkId: "PROTO-03",
    pillar: "protocol_handshake",
    passed: snapshot.silentNotificationOk,
    earnedPoints: snapshot.silentNotificationOk ? 5 : 0,
    maxPoints: 5,
    summary: snapshot.silentNotificationOk
      ? "JSON-RPC notifications/initialized handled silently without error frames."
      : "Server returned a JSON-RPC error or bad HTTP status on notifications/initialized (omitted id).",
    earsRemedy: snapshot.silentNotificationOk
      ? undefined
      : `WHEN a client sends notifications/initialized without a JSON-RPC id, THE ${sys} SHALL return HTTP 202 (and emit zero stdout frames over stdio) without returning a JSON-RPC error.`,
  });

  findings.push({
    checkId: "PROTO-04",
    pillar: "protocol_handshake",
    passed: snapshot.pingOk,
    earnedPoints: snapshot.pingOk ? 5 : 0,
    maxPoints: 5,
    summary: snapshot.pingOk
      ? "Health ping returned deterministic {}."
      : "Server failed to answer JSON-RPC ping with {}.",
    earsRemedy: snapshot.pingOk
      ? undefined
      : `WHEN a client sends method 'ping', THE ${sys} SHALL respond with HTTP 200 and result {}.`,
  });

  // --- PILLAR 2: Tool Definition Quality Score / TDQS (40 pts) ---
  const tools = snapshot.tools;
  const hasTools = tools.length > 0;

  const richDescCount = tools.filter(
    (t) => typeof t.description === "string" && t.description.trim().length >= 40
  ).length;
  const descRatio = hasTools ? richDescCount / tools.length : 0;
  const descPoints = Math.round(descRatio * 10);
  findings.push({
    checkId: "TDQS-01",
    pillar: "tdqs_schema_safety",
    passed: hasTools && descPoints === 10,
    earnedPoints: descPoints,
    maxPoints: 10,
    summary: hasTools
      ? `${richDescCount}/${tools.length} tool(s) provide >=40-char actionable descriptions.`
      : "No tools returned by tools/list.",
    earsRemedy:
      hasTools && descPoints === 10
        ? undefined
        : `THE ${sys} SHALL provide >=40-character action-oriented descriptions stating inputs, side effects, and return payloads on 100% of tools.`,
  });

  const strictSchemaCount = tools.filter((t) => {
    const s = t.inputSchema;
    if (!s || s.type !== "object" || s.additionalProperties !== false) return false;
    const props = Object.values(s.properties ?? {});
    return props.every(
      (p) => Boolean(p?.type) && typeof p?.description === "string" && p.description.trim().length >= 8
    );
  }).length;
  const schemaRatio = hasTools ? strictSchemaCount / tools.length : 0;
  const schemaPoints = Math.round(schemaRatio * 15);
  findings.push({
    checkId: "TDQS-02",
    pillar: "tdqs_schema_safety",
    passed: hasTools && schemaPoints === 15,
    earnedPoints: schemaPoints,
    maxPoints: 15,
    summary: hasTools
      ? `${strictSchemaCount}/${tools.length} tool(s) enforce additionalProperties: false and documented property types.`
      : "Cannot evaluate inputSchema without tools.",
    earsRemedy:
      hasTools && schemaPoints === 15
        ? undefined
        : `THE ${sys} SHALL set inputSchema.additionalProperties to false and document type + >=8-char description on every tool parameter.`,
  });

  const annotatedCount = tools.filter((t) => {
    const a = t.annotations;
    return (
      Boolean(a) &&
      typeof a?.readOnlyHint === "boolean" &&
      typeof a?.destructiveHint === "boolean" &&
      typeof a?.idempotentHint === "boolean" &&
      typeof a?.openWorldHint === "boolean"
    );
  }).length;
  const annotRatio = hasTools ? annotatedCount / tools.length : 0;
  const annotPoints = Math.round(annotRatio * 15);
  findings.push({
    checkId: "TDQS-03",
    pillar: "tdqs_schema_safety",
    passed: hasTools && annotPoints === 15,
    earnedPoints: annotPoints,
    maxPoints: 15,
    summary: hasTools
      ? `${annotatedCount}/${tools.length} tool(s) declare MCP safety annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint).`
      : "No tool safety annotations found.",
    earsRemedy:
      hasTools && annotPoints === 15
        ? undefined
        : `THE ${sys} SHALL declare explicit boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint annotations on every tool in tools/list.`,
  });

  // --- PILLAR 3: Server Coherence & Context Budget (20 pts) ---
  const budgetPts =
    tools.length >= 1 && tools.length <= 12
      ? 10
      : tools.length >= 13 && tools.length <= 20
      ? 6
      : 0;
  findings.push({
    checkId: "COH-01",
    pillar: "coherence_budget",
    passed: budgetPts === 10,
    earnedPoints: budgetPts,
    maxPoints: 10,
    summary:
      budgetPts === 10
        ? `Focused tool budget (${tools.length} tools <= 12 optimal LLM routing ceiling).`
        : tools.length === 0
        ? "0 tools exposed."
        : `Tool bloat detected (${tools.length} tools > 12 degrades LLM tool-selection accuracy and Server Coherence).`,
    earsRemedy:
      budgetPts === 10
        ? undefined
        : `THE ${sys} SHALL consolidate overlapping tools so tools/list exposes 1 to 12 cohesive domain tools.`,
  });

  const snakeCaseTools = tools.length > 0 && tools.every((t) => /^[a-z][a-z0-9_]*$/.test(t.name));
  const namingAndInstrPts = (snakeCaseTools ? 5 : 0) + (snapshot.hasInstructions ? 5 : 0);
  findings.push({
    checkId: "COH-02",
    pillar: "coherence_budget",
    passed: namingAndInstrPts === 10,
    earnedPoints: namingAndInstrPts,
    maxPoints: 10,
    summary:
      namingAndInstrPts === 10
        ? "Consistent snake_case tool names and initialize instructions present."
        : `Naming/instructions gap (snake_case=${snakeCaseTools}, initialize.instructions=${snapshot.hasInstructions}).`,
    earsRemedy:
      namingAndInstrPts === 10
        ? undefined
        : `THE ${sys} SHALL name all tools in lowercase snake_case and include >=20-character agent usage instructions in initialize.result.instructions.`,
  });

  // --- PILLAR 4: Registry & Stateless Cloud Readiness (15 pts) ---
  const statelessOk = !snapshot.requiresStickySessionHeader && hasTools;
  findings.push({
    checkId: "CLOUD-01",
    pillar: "registry_cloud_readiness",
    passed: statelessOk,
    earnedPoints: statelessOk ? 10 : 0,
    maxPoints: 10,
    summary: statelessOk
      ? "Stateless Streamable HTTP tools/list works without sticky Mcp-Session-Id lock-in."
      : "Server requires sticky Mcp-Session-Id session state or failed stateless tools/list.",
    earsRemedy: statelessOk
      ? undefined
      : `THE ${sys} SHALL execute tools/list and stateless RPC calls without requiring sticky in-memory Mcp-Session-Id affinity.`,
  });

  let registryPts = 3; // Neutral baseline when server.json isn't supplied in URL-only mode
  let registryPassed = true;
  let registrySummary =
    "Remote endpoint verified (pass server.json to verify Official MCP Registry icon & package metadata for +2 bonus pts).";
  let registryRemedy: string | undefined;

  if (snapshot.serverJson) {
    const sj = snapshot.serverJson;
    const hasIcons = Array.isArray(sj.icons) && sj.icons.length > 0;
    const hasRepo = typeof (sj.repository as Record<string, unknown> | undefined)?.url === "string";
    const hasTransport =
      (Array.isArray(sj.packages) && sj.packages.length > 0) ||
      (Array.isArray(sj.remotes) && sj.remotes.length > 0);
    registryPassed = hasIcons && hasRepo && hasTransport;
    registryPts = registryPassed ? 5 : 1;
    registrySummary = registryPassed
      ? "Official MCP Registry server.json verified (icons, repository, and packages/remotes)."
      : `server.json missing required fields (icons=${hasIcons}, repository=${hasRepo}, transport=${hasTransport}).`;
    if (!registryPassed) {
      registryRemedy = `THE ${sys} Registry Manifest (server.json) SHALL declare icons (180x180 PNG/SVG), repository.url, and packages or remotes.`;
    }
  }

  findings.push({
    checkId: "CLOUD-02",
    pillar: "registry_cloud_readiness",
    passed: registryPassed,
    earnedPoints: registryPts,
    maxPoints: 5,
    summary: registrySummary,
    earsRemedy: registryRemedy,
  });

  const pillarDefs: Array<{ id: McpPillarScore["id"]; label: string; maxPoints: number }> = [
    { id: "protocol_handshake", label: "Protocol & SDK Handshake", maxPoints: 25 },
    { id: "tdqs_schema_safety", label: "TDQS Schema & Safety Annotations", maxPoints: 40 },
    { id: "coherence_budget", label: "Server Coherence & Tool Budget", maxPoints: 20 },
    { id: "registry_cloud_readiness", label: "Stateless Cloud & Registry Metadata", maxPoints: 15 },
  ];

  const pillars: McpPillarScore[] = pillarDefs.map((p) => ({
    ...p,
    earnedPoints: findings
      .filter((f) => f.pillar === p.id)
      .reduce((acc, cur) => acc + cur.earnedPoints, 0),
  }));

  const overallScore = pillars.reduce((acc, p) => acc + p.earnedPoints, 0);
  const letterGrade = scoreToLetterGrade(overallScore);

  const failedRemedies = findings.map((f) => f.earsRemedy).filter((r): r is string => Boolean(r));
  const repairPrompt =
    failedRemedies.length === 0
      ? `All MCP Compliance Checks Passed (${overallScore}/100, Grade ${letterGrade}). THE ${sys} SHALL preserve existing TDQS annotations, protocol negotiation, and stateless transport as Regression Shields.`
      : [
          `# SpecPrism EARS Repair Contract for ${snapshot.targetLabel} (${overallScore}/100 — Grade ${letterGrade})`,
          "",
          "Upgrade this MCP server to Grade A (>=95/100) by satisfying every deterministic EARS requirement below:",
          "",
          ...failedRemedies.map((r, idx) => `${idx + 1}. [REQ-MCP-${String(idx + 1).padStart(2, "0")}] ${r}`),
          "",
          "Re-verify with `npx specprism@latest audit-mcp <url>` or https://spec-prism.app/mcp-grader.",
        ].join("\n");

  const badgeMarkdown = `[![MCP Spec Score: ${overallScore}/100 (${letterGrade})](https://img.shields.io/badge/MCP_Spec_Grade-${encodeURIComponent(
    `${letterGrade} (${overallScore}/100)`
  )}-${overallScore >= 90 ? "10b981" : overallScore >= 75 ? "f59e0b" : "ef4444"})](https://spec-prism.app/mcp-grader)`;

  return {
    targetLabel: snapshot.targetLabel,
    overallScore,
    letterGrade,
    toolCount: tools.length,
    pillars,
    findings,
    repairPrompt,
    badgeMarkdown,
  };
}

export function formatMcpGradeMarkdown(report: McpComplianceGradeReport): string {
  const lines = [
    `## SpecPrism MCP Compliance Scorecard — \`${report.overallScore}/100\` (\`Grade ${report.letterGrade}\`)`,
    "",
    `- **Target:** \`${report.targetLabel}\``,
    `- **Tools Inspected:** \`${report.toolCount}\``,
    `- **README Badge:** \`${report.badgeMarkdown}\``,
    "",
    "### Pillar Breakdown",
    "",
    ...report.pillars.map((p) => `- **${p.label}:** \`${p.earnedPoints}/${p.maxPoints}\``),
    "",
    "### Detailed Checks",
    "",
    ...report.findings.map(
      (f) => `- [${f.passed ? "PASS" : "FAIL"}] **${f.checkId}** (\`${f.earnedPoints}/${f.maxPoints}\`): ${f.summary}`
    ),
    "",
    "### EARS Repair Prompt",
    "",
    "```markdown",
    report.repairPrompt,
    "```",
  ];
  return lines.join("\n");
}
