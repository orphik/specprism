import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Better Auth compatible core identity tables + SpecPrism profile & BYOK tables
export const users = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  isSupporter: boolean("is_supporter").notNull().default(false),
  supporterSince: timestamp("supporter_since", { withTimezone: true }),
  planTier: text("plan_tier"), // "free" | "team" | null (null = prompt onboarding)
  onboardingRole: text("onboarding_role"), // "pm" | "solo_dev" | "team_lead" | null
  planSelectedAt: timestamp("plan_selected_at", { withTimezone: true }),
  teamSubscriptionStatus: text("team_subscription_status").notNull().default("none"), // "none" | "active" | "canceled"
  teamExtraBuilderSeats: integer("team_extra_builder_seats").notNull().default(0),
  billingCustomerId: text("billing_customer_id"),
  radarOptIn: boolean("radar_opt_in").notNull().default(true),
  critiquePosture: text("critique_posture").notNull().default("adversarial"),
  critiqueCustomRules: text("critique_custom_rules").notNull().default(""),
  dailyFreeRunsUsed: integer("daily_free_runs_used").notNull().default(0),
  dailyQuotaResetAt: timestamp("daily_quota_reset_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const sessions = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  authProvider: text("auth_provider"),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
});

export const accounts = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const verifications = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const userApiKeys = pgTable(
  "user_api_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(), // "openrouter" | "anthropic" | "openai" | "google" | "custom"
    keyHint: text("key_hint").notNull(),
    encryptedKey: text("encrypted_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("user_api_keys_user_provider_uniq").on(table.userId, table.provider)]
);

export const personalAccessTokens = pgTable("personal_access_tokens", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  scopes: text("scopes").notNull().default("mcp:invoke"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const supporterContributions = pgTable("supporter_contributions", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  rail: text("rail").notNull(), // "stripe" | "github_sponsors"
  externalReferenceId: text("external_reference_id").notNull().unique(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("usd"),
  cadence: text("cadence").notNull(), // "one_time" | "monthly"
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const analyticsEvents = pgTable(
  "analytics_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventType: text("event_type").notNull(), // "pageview" | "stage_run" | "stage_error" | "export_zip" | "copy_action" | "share_toggle" | "signoff_submitted" | "uat_ingest" | "mcp_call"
    path: text("path"),
    referrerDomain: text("referrer_domain"),
    visitorHash: text("visitor_hash"),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    projectId: uuid("project_id"),
    stage: text("stage"),
    modelId: text("model_id"),
    dialectId: text("dialect_id"),
    billingSource: text("billing_source"), // "free_tier" | "byok" | "ollama"
    durationMs: integer("duration_ms"),
    statusCode: integer("status_code"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_analytics_events_visitor_type_created").on(
      table.visitorHash,
      table.eventType,
      table.createdAt
    ),
  ]
);

export const userFeedback = pgTable("user_feedback", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  visitorHash: text("visitor_hash"),
  category: text("category").notNull().default("suggestion"), // "suggestion" | "bug" | "praise"
  message: text("message").notNull(),
  senderEmail: text("sender_email"),
  pagePath: text("page_path"),
  emailDelivered: boolean("email_delivered").notNull().default(false),
  triageStatus: text("triage_status").notNull().default("open"), // "open" | "reviewed" | "shipped"
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
