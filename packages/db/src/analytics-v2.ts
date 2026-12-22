import type { AnySpecPrismDrizzleDb } from "./bootstrap.js";
import {
  type analyticsEvents,
  studioCards,
  studioSignals,
  studioSpecNodes,
  studioWorkspaces,
  type supporterContributions,
  type users,
} from "./schema/index.js";

export interface AdminStudioBoardsOverview {
  totalWorkspaces: number;
  workspacesInWindow: number;
  activePublicBoardShares: number;
  livingMapsGenerated: number;
  totalFeatures: number;
  totalVisionRules: number;
  totalArchitectureRules: number;
  totalCards: number;
  cardsByLane: {
    scoping: number;
    locked: number;
    in_progress: number;
    review_uat: number;
    shipped: number;
  };
  ideMcpShippedCards: number;
  cloudAgentShippedCards: number;
  bugSecurityRefactorCards: number;
  signalsTotal: number;
  signalsOpen: number;
  signalsResolved: number;
  oneShotCiPassRatePct: number;
  totalTrackedByokUsd: number;
}

export interface AdminPlansAndRevenueOverview {
  freeSoloUsers: number;
  teamPlanUsers: number;
  activeTeamSubscriptions: number;
  extraBuilderSeatsTotal: number;
  estimatedTeamMrrCents: number;
  supportersCount: number;
  supporterDonationsCents: number;
  teamUpgradeGateHits402: number;
}

export interface AdminErrorHotspot {
  key: string;
  eventType: string;
  errorCode: string;
  path: string;
  field: string | null;
  tool: string | null;
  statusCode: number | null;
  count: number;
  lastSeenAt: string;
  sampleMessage: string | null;
}

export interface AdminErrorAndFrictionOverview {
  totalErrorsInWindow: number;
  apiErrors4xx: number;
  apiErrors5xx: number;
  clientValidationPreventions: number;
  teamGate402Count: number;
  externalScannerProbes4xx: number;
  topErrorHotspots: AdminErrorHotspot[];
  externalProbeHotspots: AdminErrorHotspot[];
}

export interface AdminV2GrowthSurfaces {
  demoBoardViews: number;
  studioViews: number;
  auditPageViews: number;
  auditScansRun: number;
  leaderboardViews: number;
  mcpGraderViews: number;
  examplesViews: number;
  importViews: number;
  guideViews: number;
  teamPlanViews: number;
}

const TEAM_BASE_PLAN_CENTS = 19_900; // $199/mo flat Business Scale up to 100 Builders
const TEAM_EXTRA_SEAT_CENTS = 0; // Flat-rate scale tier (zero per-seat overage fees)

export function isErrorOrFrictionAnalyticsEvent(
  ev: typeof analyticsEvents.$inferSelect
): boolean {
  return (
    ev.eventType === "stage_error" ||
    ev.eventType === "studio_error" ||
    ev.eventType === "api_error" ||
    ev.eventType === "validation_friction" ||
    (ev.statusCode !== null && ev.statusCode >= 400)
  );
}

const V3_MCP_TOOLS = new Set([
  "specprism_refract",
  "specprism_gate",
  "specprism_lock_invariant",
]);

const SYNTHETIC_REDOS_PROBE_RE = /\(\s*a\+\s*\)\+\$/i;

export function isUnauthenticatedMcpProbeEvent(
  ev: typeof analyticsEvents.$inferSelect
): boolean {
  if (ev.userId) return false;
  const meta = (ev.metadata ?? {}) as Record<string, unknown>;
  if (meta.trafficSource === "unauthenticated_probe" && (ev.statusCode ?? 0) >= 400) {
    return true;
  }
  const isMcpSurface =
    ev.eventType === "mcp_call" ||
    ev.path === "/mcp" ||
    ev.path === "/api/studio/mcp";
  return isMcpSurface && (ev.statusCode ?? 0) >= 400;
}

export function isLegacyOrSecurityProbeErrorEvent(
  ev: typeof analyticsEvents.$inferSelect
): boolean {
  if (isUnauthenticatedMcpProbeEvent(ev)) {
    return true;
  }
  const status = ev.statusCode ?? 0;
  if (status < 400) {
    return false;
  }
  const meta = (ev.metadata ?? {}) as Record<string, unknown>;
  const tool = typeof meta.tool === "string" ? meta.tool.trim() : "";
  const message = typeof meta.message === "string" ? meta.message : "";
  const code = typeof meta.code === "string" ? meta.code.trim() : "";

  const isMcpSurface =
    ev.eventType === "mcp_call" ||
    ev.path === "/mcp" ||
    ev.path === "/api/studio/mcp";
  if (isMcpSurface) {
    if (tool && tool.startsWith("specprism_") && !V3_MCP_TOOLS.has(tool)) {
      return true;
    }
    if (/\bspecprism_board\b/i.test(message)) {
      return true;
    }
  }

  if (code === "INVALID_INVARIANTS_YAML" && SYNTHETIC_REDOS_PROBE_RE.test(message)) {
    return true;
  }

  return false;
}

export async function computePlatformV2Analytics(params: {
  db: AnySpecPrismDrizzleDb;
  cutoff: Date;
  userRows: Array<typeof users.$inferSelect>;
  donationRows: Array<typeof supporterContributions.$inferSelect>;
  eventRows: Array<typeof analyticsEvents.$inferSelect>;
}): Promise<{
  studioBoards: AdminStudioBoardsOverview;
  plansAndRevenue: AdminPlansAndRevenueOverview;
  errorAndFriction: AdminErrorAndFrictionOverview;
  v2GrowthSurfaces: AdminV2GrowthSurfaces;
}> {
  const { db, cutoff, userRows, donationRows, eventRows } = params;

  const [workspaceRows, nodeRows, cardRows, signalRows] = await Promise.all([
    db.select().from(studioWorkspaces).limit(5_000),
    db
      .select({
        id: studioSpecNodes.id,
        nodeType: studioSpecNodes.nodeType,
      })
      .from(studioSpecNodes)
      .limit(10_000),
    db
      .select({
        id: studioCards.id,
        status: studioCards.status,
        cardKind: studioCards.cardKind,
        uatProof: studioCards.uatProof,
        agentState: studioCards.agentState,
        costLedger: studioCards.costLedger,
      })
      .from(studioCards)
      .limit(10_000),
    db
      .select({
        id: studioSignals.id,
        status: studioSignals.status,
        linkedCardId: studioSignals.linkedCardId,
      })
      .from(studioSignals)
      .limit(10_000),
  ]);

  // 1. Kanban Studio Boards & Execution Factory Rollup
  const cardsByLane = {
    scoping: 0,
    locked: 0,
    in_progress: 0,
    review_uat: 0,
    shipped: 0,
  };
  let ideMcpShippedCards = 0;
  let cloudAgentShippedCards = 0;
  let bugSecurityRefactorCards = 0;
  let evaluatedCiCount = 0;
  let oneShotPassCount = 0;
  let totalTrackedByokUsd = 0;

  for (const c of cardRows) {
    if (c.status in cardsByLane) {
      cardsByLane[c.status as keyof typeof cardsByLane] += 1;
    }
    if (c.cardKind === "bug" || c.cardKind === "security" || c.cardKind === "refactor") {
      bugSecurityRefactorCards += 1;
    }
    if (c.costLedger?.estimatedCostUsd && Number.isFinite(c.costLedger.estimatedCostUsd)) {
      totalTrackedByokUsd += c.costLedger.estimatedCostUsd;
    }
    if (c.status === "shipped") {
      const harness = (c.uatProof?.agentHarness ?? "").toLowerCase();
      if (harness.includes("cloud") || (c.agentState && !harness)) {
        cloudAgentShippedCards += 1;
      } else {
        ideMcpShippedCards += 1;
      }
    }
    if (c.status === "shipped" || (c.agentState !== null && c.agentState !== undefined)) {
      evaluatedCiCount += 1;
      if ((c.agentState?.repairAttempts ?? 0) === 0 && c.agentState?.ciStatus !== "failing") {
        oneShotPassCount += 1;
      }
    }
  }

  const oneShotCiPassRatePct =
    evaluatedCiCount > 0 ? Math.round((oneShotPassCount / evaluatedCiCount) * 100) : 100;

  const totalFeatures = nodeRows.filter((n) => n.nodeType === "feature").length;
  const totalVisionRules = nodeRows.filter((n) => n.nodeType === "vision_rule").length;
  const totalArchitectureRules = workspaceRows.reduce(
    (acc, ws) => acc + (Array.isArray(ws.architectureRules) ? ws.architectureRules.length : 0),
    0
  );

  const signalsOpen = signalRows.filter((s) => s.status === "open" && !s.linkedCardId).length;
  const signalsResolved = signalRows.filter((s) => s.status === "resolved").length;

  const studioBoards: AdminStudioBoardsOverview = {
    totalWorkspaces: workspaceRows.length,
    workspacesInWindow: workspaceRows.filter((w) => w.createdAt >= cutoff).length,
    activePublicBoardShares: workspaceRows.filter((w) => Boolean(w.publicShareToken)).length,
    livingMapsGenerated: workspaceRows.filter((w) => Boolean(w.architectureMap)).length,
    totalFeatures,
    totalVisionRules,
    totalArchitectureRules,
    totalCards: cardRows.length,
    cardsByLane,
    ideMcpShippedCards,
    cloudAgentShippedCards,
    bugSecurityRefactorCards,
    signalsTotal: signalRows.length,
    signalsOpen,
    signalsResolved,
    oneShotCiPassRatePct,
    totalTrackedByokUsd: Math.round(totalTrackedByokUsd * 10_000) / 10_000,
  };

  // 2. Windowed Errors, Validation Friction, 402 Upgrade Intent & External MCP Probe Isolation
  const windowEvents = eventRows.filter((e) => e.createdAt >= cutoff);
  let apiErrors4xx = 0;
  let apiErrors5xx = 0;
  let clientValidationPreventions = 0;
  let teamGate402Count = 0;
  let externalScannerProbes4xx = 0;

  const hotspotMap = new Map<string, AdminErrorHotspot>();
  const probeHotspotMap = new Map<string, AdminErrorHotspot>();

  for (const ev of windowEvents) {
    if (!isErrorOrFrictionAnalyticsEvent(ev)) continue;

    const isBotProbe = isLegacyOrSecurityProbeErrorEvent(ev);
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    const rawCode =
      typeof meta.code === "string"
        ? meta.code
        : ev.eventType === "validation_friction"
          ? "CLIENT_FIELD_LIMIT"
          : ev.statusCode
            ? `HTTP_${ev.statusCode}`
            : ev.eventType.toUpperCase();
    const field =
      typeof meta.field === "string" && meta.field.trim() ? meta.field.trim() : null;
    const tool =
      typeof meta.tool === "string" && meta.tool.trim() ? meta.tool.trim() : null;
    const cleanPath = ev.path ?? "/unknown";
    const sampleMsg =
      typeof meta.message === "string" && meta.message.trim()
        ? meta.message.trim().slice(0, 180)
        : ev.eventType === "validation_friction" &&
            typeof meta.actualLength === "number" &&
            typeof meta.maxLength === "number"
          ? `Pre-submit field '${field ?? "input"}' exceeded ${meta.maxLength} chars (${meta.actualLength} entered)`
          : isBotProbe && tool
            ? `Scanner probe or retired v2 MCP tool call '${tool}'`
            : tool
              ? `MCP tool '${tool}' returned HTTP ${ev.statusCode ?? "error"}`
              : null;

    if (isBotProbe) {
      externalScannerProbes4xx += 1;
      const probeKey = `${ev.eventType}|${rawCode}|${cleanPath}|${tool ?? ""}`;
      const iso = ev.createdAt.toISOString();
      const existingProbe = probeHotspotMap.get(probeKey);
      if (!existingProbe) {
        probeHotspotMap.set(probeKey, {
          key: probeKey,
          eventType: ev.eventType,
          errorCode: rawCode,
          path: cleanPath,
          field,
          tool,
          statusCode: ev.statusCode,
          count: 1,
          lastSeenAt: iso,
          sampleMessage: sampleMsg,
        });
      } else {
        existingProbe.count += 1;
        if (iso > existingProbe.lastSeenAt) {
          existingProbe.lastSeenAt = iso;
          if (sampleMsg) existingProbe.sampleMessage = sampleMsg;
        }
      }
      continue;
    }

    if (ev.eventType === "validation_friction") {
      clientValidationPreventions += 1;
    } else if ((ev.statusCode ?? 0) >= 500) {
      apiErrors5xx += 1;
    } else {
      apiErrors4xx += 1;
    }

    if (ev.statusCode === 402 || rawCode === "TEAM_PLAN_REQUIRED") {
      teamGate402Count += 1;
    }

    const key = `${ev.eventType}|${rawCode}|${cleanPath}|${field ?? ""}|${tool ?? ""}`;
    const iso = ev.createdAt.toISOString();
    const existing = hotspotMap.get(key);
    if (!existing) {
      hotspotMap.set(key, {
        key,
        eventType: ev.eventType,
        errorCode: rawCode,
        path: cleanPath,
        field,
        tool,
        statusCode: ev.statusCode,
        count: 1,
        lastSeenAt: iso,
        sampleMessage: sampleMsg,
      });
    } else {
      existing.count += 1;
      if (iso > existing.lastSeenAt) {
        existing.lastSeenAt = iso;
        if (sampleMsg) existing.sampleMessage = sampleMsg;
      }
    }
  }

  const topErrorHotspots = [...hotspotMap.values()]
    .sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, 15);

  const externalProbeHotspots = [...probeHotspotMap.values()]
    .sort((a, b) => b.count - a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, 15);

  const errorAndFriction: AdminErrorAndFrictionOverview = {
    totalErrorsInWindow: apiErrors4xx + apiErrors5xx + clientValidationPreventions,
    apiErrors4xx,
    apiErrors5xx,
    clientValidationPreventions,
    teamGate402Count,
    externalScannerProbes4xx,
    topErrorHotspots,
    externalProbeHotspots,
  };

  // 3. Plans, Active Paid Business Scale Subscriptions & Supporter Revenue
  // Complimentary founder/partner accounts (`teamSubscriptionStatus === "complimentary"`)
  // count toward Business Scale users (`teamPlanUsers`) without inflating paid Stripe MRR.
  const activeTeamUsers = userRows.filter((u) => u.teamSubscriptionStatus === "active");
  const teamPlanUsers = userRows.filter(
    (u) =>
      u.planTier === "team" ||
      u.teamSubscriptionStatus === "active" ||
      u.teamSubscriptionStatus === "complimentary"
  ).length;
  const freeSoloUsers = Math.max(0, userRows.length - teamPlanUsers);
  const extraBuilderSeatsTotal = activeTeamUsers.reduce(
    (acc, u) => acc + Math.max(0, u.teamExtraBuilderSeats ?? 0),
    0
  );
  const estimatedTeamMrrCents =
    activeTeamUsers.length * TEAM_BASE_PLAN_CENTS +
    extraBuilderSeatsTotal * TEAM_EXTRA_SEAT_CENTS;
  const supportersCount = userRows.filter((u) => u.isSupporter).length;
  const supporterDonationsCents = donationRows.reduce((acc, r) => acc + r.amountCents, 0);

  const plansAndRevenue: AdminPlansAndRevenueOverview = {
    freeSoloUsers,
    teamPlanUsers,
    activeTeamSubscriptions: activeTeamUsers.length,
    extraBuilderSeatsTotal,
    estimatedTeamMrrCents,
    supportersCount,
    supporterDonationsCents,
    teamUpgradeGateHits402: teamGate402Count,
  };

  // 4. SpecPrism v2.0 Growth & Acquisition Surfaces
  const windowPageviews = windowEvents.filter((e) => e.eventType === "pageview");
  const countPathViews = (predicate: (p: string) => boolean) =>
    windowPageviews.filter((e) => predicate(e.path ?? "")).length;

  const v2GrowthSurfaces: AdminV2GrowthSurfaces = {
    demoBoardViews: countPathViews((p) => p === "/studio/demo"),
    studioViews: countPathViews((p) => p === "/studio" || (p.startsWith("/studio/") && p !== "/studio/demo")),
    auditPageViews: countPathViews((p) => p === "/audit"),
    auditScansRun: windowEvents.filter((e) => e.eventType === "audit_scan").length,
    leaderboardViews: countPathViews((p) => p === "/leaderboard"),
    mcpGraderViews: countPathViews((p) => p === "/mcp-grader"),
    examplesViews: countPathViews((p) => p === "/examples" || p.startsWith("/examples/")),
    importViews: countPathViews((p) => p === "/import"),
    guideViews: countPathViews((p) => p === "/guide"),
    teamPlanViews: countPathViews((p) => p === "/team"),
  };

  return {
    studioBoards,
    plansAndRevenue,
    errorAndFriction,
    v2GrowthSurfaces,
  };
}
