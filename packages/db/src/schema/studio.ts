import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./platform.js";

export type StudioMemberRole = "owner" | "builder" | "reviewer";
export type StudioNodeType = "vision_rule" | "feature";
export type StudioCardStatus = "scoping" | "locked" | "in_progress" | "review_uat" | "shipped";
export type StudioCardSyncStatus = "synced" | "out_of_sync";
export type StudioCardKind = "story" | "bug" | "security" | "refactor";
export type StudioSignalKind = "bug" | "security" | "feedback" | "metric";
export type StudioSignalSeverity = "low" | "medium" | "high";
export type StudioSignalStatus = "open" | "triaged" | "resolved";

export interface StudioCardRequirement {
  id: string;
  ears: string;
  category: "happy_path" | "negative_edge_case" | "non_functional_guardrail";
}

export interface StudioCardTestCase {
  id: string;
  title: string;
  targetFilePath: string;
  verifiesReqIds: string[];
  passed?: boolean;
}

export interface StudioCardUatProof {
  passedTests: number;
  totalTests: number;
  touchedPaths: string[];
  orphanReqIds: string[];
  fenceViolations: string[];
  verifiedAt: string;
  summary: string;
  prUrls?: string[];
  mergeSha?: string | null;
  shippedAt?: string | null;
  reviewerApprovedByUserId?: string;
  reviewerApprovedAt?: string;
  agentHarness?: string | null;
  agentModelId?: string | null;
  accountableUserId?: string | null;
  compoundedRuleSuggestion?: string | null;
  lessonPromotedAt?: string | null;
}

export type StudioAgentCiStatus = "none" | "pending" | "passing" | "failing";

export interface StudioCardAgentState {
  branchName: string;
  prNumber: number;
  headSha: string;
  touchedPaths: string[];
  ciStatus: StudioAgentCiStatus;
  failingCheckId?: number | null;
  failingCheckName?: string | null;
  failingSummary?: string | null;
  repairAttempts: number;
  lastModelId: string;
  lastDispatchedAt: string;
  lastCheckedAt?: string | null;
  agentHarness?: string | null;
  accountableUserId?: string | null;
  compoundedRuleSuggestion?: string | null;
  lessonPromotedAt?: string | null;
}

export interface StudioCardRealityDrift {
  commitSha: string;
  commitMessage: string;
  authorName: string;
  driftedPaths: string[];
  detectedAt: string;
}

export const studioWorkspaces = pgTable("studio_workspaces", {
  id: uuid("id").defaultRandom().primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  repoOwner: text("repo_owner").notNull(),
  repoName: text("repo_name").notNull(),
  defaultBranch: text("default_branch").notNull().default("main"),
  visionSummary: text("vision_summary").notNull().default(""),
  architectureRules: jsonb("architecture_rules").$type<string[]>().notNull().default([]),
  encryptedGithubToken: text("encrypted_github_token"),
  githubTokenHint: text("github_token_hint"),
  githubInstallationId: text("github_installation_id"),
  encryptedTeamLlmKey: text("encrypted_team_llm_key"),
  teamLlmProvider: text("team_llm_provider"),
  teamLlmKeyHint: text("team_llm_key_hint"),
  encryptedTeamSandboxKey: text("encrypted_team_sandbox_key"),
  teamSandboxProvider: text("team_sandbox_provider"),
  teamSandboxKeyHint: text("team_sandbox_key_hint"),
  requireReviewerSignoff: integer("require_reviewer_signoff").notNull().default(0),
  linkedProjectId: uuid("linked_project_id"),
  encryptedWebhookSecret: text("encrypted_webhook_secret"),
  publicShareToken: text("public_share_token").unique(),
  notificationWebhookUrl: text("notification_webhook_url"),
  lastSyncedMainSha: text("last_synced_main_sha"),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const studioMembers = pgTable(
  "studio_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<StudioMemberRole>().notNull().default("builder"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("studio_members_ws_user_idx").on(t.workspaceId, t.userId)]
);

export const studioInvites = pgTable("studio_invites", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
  role: text("role").$type<"builder" | "reviewer">().notNull().default("builder"),
  invitedEmail: text("invited_email"),
  tokenHash: text("token_hash").notNull().unique(),
  createdByUserId: text("created_by_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const studioSpecNodes = pgTable("studio_spec_nodes", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
  parentNodeId: uuid("parent_node_id"),
  nodeType: text("node_type").$type<StudioNodeType>().notNull(),
  code: text("code").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  versionHash: text("version_hash").notNull(),
  versionNumber: integer("version_number").notNull().default(1),
  scopeWarning: text("scope_warning"),
  updatedByUserId: text("updated_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const studioCards = pgTable(
  "studio_cards",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
    parentNodeId: uuid("parent_node_id").references(() => studioSpecNodes.id, {
      onDelete: "set null",
    }),
    code: text("code").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    status: text("status").$type<StudioCardStatus>().notNull().default("scoping"),
    syncStatus: text("sync_status").$type<StudioCardSyncStatus>().notNull().default("synced"),
    parentVersionSnapshot: text("parent_version_snapshot"),
    staleReason: text("stale_reason"),
    requirements: jsonb("requirements").$type<StudioCardRequirement[]>().notNull().default([]),
    testCases: jsonb("test_cases").$type<StudioCardTestCase[]>().notNull().default([]),
    allowedPaths: jsonb("allowed_paths").$type<string[]>().notNull().default([]),
    lockedPaths: jsonb("locked_paths").$type<string[]>().notNull().default([]),
    dependsOnCodes: jsonb("depends_on_codes").$type<string[]>().notNull().default([]),
    cardKind: text("card_kind").$type<StudioCardKind>().notNull().default("story"),
    assigneeUserId: text("assignee_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    prUrl: text("pr_url"),
    uatProof: jsonb("uat_proof").$type<StudioCardUatProof | null>(),
    agentState: jsonb("agent_state").$type<StudioCardAgentState | null>(),
    realityDrift: jsonb("reality_drift").$type<StudioCardRealityDrift | null>(),
    queuedForIde: boolean("queued_for_ide").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("studio_cards_ws_code_idx").on(t.workspaceId, t.code)]
);

export const studioCardEvents = pgTable("studio_card_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
  cardId: uuid("card_id")
    .notNull()
    .references(() => studioCards.id, { onDelete: "cascade" }),
  actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const studioSignals = pgTable("studio_signals", {
  id: uuid("id").defaultRandom().primaryKey(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => studioWorkspaces.id, { onDelete: "cascade" }),
  linkedFeatureNodeId: uuid("linked_feature_node_id").references(() => studioSpecNodes.id, {
    onDelete: "set null",
  }),
  linkedCardId: uuid("linked_card_id").references(() => studioCards.id, {
    onDelete: "set null",
  }),
  kind: text("kind").$type<StudioSignalKind>().notNull().default("bug"),
  severity: text("severity").$type<StudioSignalSeverity>().notNull().default("medium"),
  status: text("status").$type<StudioSignalStatus>().notNull().default("open"),
  title: text("title").notNull(),
  details: text("details").notNull().default(""),
  sourceRef: text("source_ref"),
  agentHarness: text("agent_harness"),
  agentModelId: text("agent_model_id"),
  createdByUserId: text("created_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
