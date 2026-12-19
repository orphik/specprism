import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema/index.js";

export type AnySpecPrismDrizzleDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export async function ensureSpecPrismSchema(db: AnySpecPrismDrizzleDb): Promise<void> {
  await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector;`);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "user" (
      "id" text PRIMARY KEY,
      "name" text NOT NULL,
      "email" text NOT NULL UNIQUE,
      "email_verified" boolean NOT NULL DEFAULT false,
      "image" text,
      "is_supporter" boolean NOT NULL DEFAULT false,
      "supporter_since" timestamptz,
      "radar_opt_in" boolean NOT NULL DEFAULT true,
      "critique_posture" text NOT NULL DEFAULT 'adversarial',
      "critique_custom_rules" text NOT NULL DEFAULT '',
      "daily_free_runs_used" integer NOT NULL DEFAULT 0,
      "daily_quota_reset_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "session" (
      "id" text PRIMARY KEY,
      "expires_at" timestamptz NOT NULL,
      "token" text NOT NULL UNIQUE,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      "ip_address" text,
      "user_agent" text,
      "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "account" (
      "id" text PRIMARY KEY,
      "account_id" text NOT NULL,
      "provider_id" text NOT NULL,
      "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "access_token" text,
      "refresh_token" text,
      "id_token" text,
      "access_token_expires_at" timestamptz,
      "refresh_token_expires_at" timestamptz,
      "scope" text,
      "password" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "verification" (
      "id" text PRIMARY KEY,
      "identifier" text NOT NULL,
      "value" text NOT NULL,
      "expires_at" timestamptz NOT NULL,
      "created_at" timestamptz DEFAULT now(),
      "updated_at" timestamptz DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "user_api_keys" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "provider" text NOT NULL,
      "key_hint" text NOT NULL,
      "encrypted_key" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "personal_access_tokens" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "label" text NOT NULL,
      "token_hash" text NOT NULL UNIQUE,
      "last_used_at" timestamptz,
      "expires_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "supporter_contributions" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "rail" text NOT NULL,
      "external_reference_id" text NOT NULL UNIQUE,
      "amount_cents" integer NOT NULL,
      "currency" text NOT NULL DEFAULT 'usd',
      "cadence" text NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "spec_projects" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "owner_id" text REFERENCES "user"("id") ON DELETE CASCADE,
      "slug" text NOT NULL,
      "title" text NOT NULL,
      "visibility" text NOT NULL DEFAULT 'private',
      "latest_iteration_number" integer NOT NULL DEFAULT 1,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    ALTER TABLE "spec_projects" ALTER COLUMN "owner_id" DROP NOT NULL;
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "spec_iterations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "project_id" uuid NOT NULL REFERENCES "spec_projects"("id") ON DELETE CASCADE,
      "iteration_number" integer NOT NULL,
      "stage" text NOT NULL,
      "raw_prompt" text NOT NULL,
      "target_dialect_id" text NOT NULL DEFAULT 'anthropic-claude',
      "document" jsonb NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "spec_iterations_project_iter_idx" UNIQUE ("project_id", "iteration_number")
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "traceability_links" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "iteration_id" uuid NOT NULL REFERENCES "spec_iterations"("id") ON DELETE CASCADE,
      "story_id" text NOT NULL,
      "req_id" text NOT NULL,
      "test_case_id" text NOT NULL,
      "verification_tier" text NOT NULL,
      "impact_status" text NOT NULL DEFAULT 'regression_shield',
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "spec_signoffs" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "project_id" uuid NOT NULL REFERENCES "spec_projects"("id") ON DELETE CASCADE,
      "iteration_number" integer NOT NULL,
      "reviewer_name" text NOT NULL,
      "reviewer_role" text NOT NULL DEFAULT 'Stakeholder',
      "status" text NOT NULL DEFAULT 'approved',
      "note" text,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "spec_uat_runs" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "project_id" uuid NOT NULL REFERENCES "spec_projects"("id") ON DELETE CASCADE,
      "iteration_number" integer NOT NULL,
      "runner_format" text NOT NULL,
      "overall_pass_rate_pct" integer NOT NULL,
      "release_ready" boolean NOT NULL DEFAULT false,
      "report" jsonb NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "ai_models" (
      "id" text PRIMARY KEY,
      "provider" text NOT NULL,
      "display_name" text NOT NULL,
      "context_window" integer NOT NULL,
      "max_output_tokens" integer,
      "supports_structured_output" boolean NOT NULL DEFAULT false,
      "supports_tools" boolean NOT NULL DEFAULT false,
      "supports_reasoning" boolean NOT NULL DEFAULT false,
      "input_cost_per_million_usd" numeric(10, 4),
      "output_cost_per_million_usd" numeric(10, 4),
      "source_catalog" text NOT NULL DEFAULT 'openrouter',
      "source_etag" text,
      "raw_metadata" jsonb,
      "synced_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "mcp_servers" (
      "id" text PRIMARY KEY,
      "display_name" text NOT NULL,
      "description" text NOT NULL,
      "transport" text NOT NULL,
      "endpoint_or_command" text NOT NULL,
      "repository_url" text,
      "tags" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "embedding" vector(384),
      "synced_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "radar_events" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "source" text NOT NULL,
      "category" text NOT NULL,
      "external_slug" text NOT NULL UNIQUE,
      "title" text NOT NULL,
      "summary" text NOT NULL,
      "source_url" text,
      "suggested_dialect_id" text,
      "draft_pr_url" text,
      "admin_alert_sent_at" timestamptz,
      "digest_included_at" timestamptz,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "analytics_events" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "event_type" text NOT NULL,
      "path" text,
      "referrer_domain" text,
      "visitor_hash" text,
      "user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "project_id" uuid REFERENCES "spec_projects"("id") ON DELETE SET NULL,
      "stage" text,
      "model_id" text,
      "dialect_id" text,
      "billing_source" text,
      "duration_ms" integer,
      "status_code" integer,
      "metadata" jsonb,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_analytics_events_created_at"
    ON "analytics_events" ("created_at" DESC);
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_analytics_events_type_created_at"
    ON "analytics_events" ("event_type", "created_at" DESC);
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "user_feedback" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "visitor_hash" text,
      "category" text NOT NULL DEFAULT 'suggestion',
      "message" text NOT NULL,
      "sender_email" text,
      "page_path" text,
      "email_delivered" boolean NOT NULL DEFAULT false,
      "triage_status" text NOT NULL DEFAULT 'open',
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    ALTER TABLE "user_feedback"
    ADD COLUMN IF NOT EXISTS "triage_status" text NOT NULL DEFAULT 'open';
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_user_feedback_created_at"
    ON "user_feedback" ("created_at" DESC);
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_workspaces" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "slug" text NOT NULL UNIQUE,
      "name" text NOT NULL,
      "repo_owner" text NOT NULL,
      "repo_name" text NOT NULL,
      "default_branch" text NOT NULL DEFAULT 'main',
      "vision_summary" text NOT NULL DEFAULT '',
      "architecture_rules" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "critique_posture" text NOT NULL DEFAULT 'adversarial',
      "critique_custom_rules" text NOT NULL DEFAULT '',
      "encrypted_github_token" text,
      "github_token_hint" text,
      "github_installation_id" text,
      "encrypted_webhook_secret" text,
      "last_synced_main_sha" text,
      "owner_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_members" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "role" text NOT NULL DEFAULT 'builder',
      "created_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "studio_members_ws_user_idx" UNIQUE ("workspace_id", "user_id")
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_invites" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "role" text NOT NULL DEFAULT 'builder',
      "token_hash" text NOT NULL UNIQUE,
      "created_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "revoked_at" timestamptz,
      "expires_at" timestamptz NOT NULL,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_spec_nodes" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "parent_node_id" uuid REFERENCES "studio_spec_nodes"("id") ON DELETE SET NULL,
      "node_type" text NOT NULL,
      "code" text NOT NULL,
      "title" text NOT NULL,
      "body" text NOT NULL,
      "version_hash" text NOT NULL,
      "version_number" integer NOT NULL DEFAULT 1,
      "scope_warning" text,
      "updated_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    ALTER TABLE "studio_spec_nodes" ADD COLUMN IF NOT EXISTS "scope_warning" text;
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_cards" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "parent_node_id" uuid REFERENCES "studio_spec_nodes"("id") ON DELETE SET NULL,
      "code" text NOT NULL,
      "title" text NOT NULL,
      "summary" text NOT NULL DEFAULT '',
      "status" text NOT NULL DEFAULT 'scoping',
      "sync_status" text NOT NULL DEFAULT 'synced',
      "parent_version_snapshot" text,
      "stale_reason" text,
      "requirements" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "test_cases" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "allowed_paths" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "locked_paths" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "assignee_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "pr_url" text,
      "uat_proof" jsonb,
      "agent_state" jsonb,
      "reality_drift" jsonb,
      "queued_for_ide" boolean NOT NULL DEFAULT false,
      "depends_on_codes" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "card_kind" text NOT NULL DEFAULT 'story',
      "sort_order" integer NOT NULL DEFAULT 0,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "studio_cards_ws_code_idx" UNIQUE ("workspace_id", "code")
    );
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "agent_state" jsonb;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "reality_drift" jsonb;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "queued_for_ide" boolean NOT NULL DEFAULT false;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "depends_on_codes" jsonb NOT NULL DEFAULT '[]'::jsonb;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "card_kind" text NOT NULL DEFAULT 'story';
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "encrypted_webhook_secret" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "last_synced_main_sha" text;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "plan_tier" text;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "plan_selected_at" timestamptz;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "team_subscription_status" text NOT NULL DEFAULT 'none';
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "encrypted_team_llm_key" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "team_llm_provider" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "team_llm_key_hint" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "encrypted_team_sandbox_key" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "team_sandbox_provider" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "team_sandbox_key_hint" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "require_reviewer_signoff" integer NOT NULL DEFAULT 0;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "linked_project_id" uuid;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "github_installation_id" text;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "team_extra_builder_seats" integer NOT NULL DEFAULT 0;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "billing_customer_id" text;
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_card_events" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "card_id" uuid NOT NULL REFERENCES "studio_cards"("id") ON DELETE CASCADE,
      "actor_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "event_type" text NOT NULL,
      "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
      "created_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_studio_cards_ws_status"
    ON "studio_cards" ("workspace_id", "status");
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "studio_signals" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "workspace_id" uuid NOT NULL REFERENCES "studio_workspaces"("id") ON DELETE CASCADE,
      "linked_feature_node_id" uuid REFERENCES "studio_spec_nodes"("id") ON DELETE SET NULL,
      "linked_card_id" uuid REFERENCES "studio_cards"("id") ON DELETE SET NULL,
      "kind" text NOT NULL DEFAULT 'bug',
      "severity" text NOT NULL DEFAULT 'medium',
      "status" text NOT NULL DEFAULT 'open',
      "title" text NOT NULL,
      "details" text NOT NULL DEFAULT '',
      "source_ref" text,
      "agent_harness" text,
      "agent_model_id" text,
      "created_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_studio_signals_ws_status"
    ON "studio_signals" ("workspace_id", "status");
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "onboarding_role" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "public_share_token" text;
  `);

  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS "idx_studio_workspaces_public_share_token"
    ON "studio_workspaces" ("public_share_token")
    WHERE "public_share_token" IS NOT NULL;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "notification_webhook_url" text;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_invites" ADD COLUMN IF NOT EXISTS "invited_email" text;
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_analytics_events_visitor_type_created"
    ON "analytics_events" ("visitor_hash", "event_type", "created_at" DESC);
  `);

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "idx_spec_projects_slug"
    ON "spec_projects" ("slug");
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "architecture_map" jsonb;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "monthly_budget_cap_usd" numeric(10, 2);
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "cost_ledger" jsonb;
  `);

  await db.execute(sql`
    ALTER TABLE "studio_cards" ADD COLUMN IF NOT EXISTS "github_issue_number" integer;
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "critique_posture" text NOT NULL DEFAULT 'adversarial';
  `);

  await db.execute(sql`
    ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "critique_custom_rules" text NOT NULL DEFAULT '';
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "critique_posture" text NOT NULL DEFAULT 'adversarial';
  `);

  await db.execute(sql`
    ALTER TABLE "studio_workspaces" ADD COLUMN IF NOT EXISTS "critique_custom_rules" text NOT NULL DEFAULT '';
  `);

  await db.execute(sql`
    ALTER TABLE "session" ADD COLUMN IF NOT EXISTS "auth_provider" text;
  `);

  await db.execute(sql`
    ALTER TABLE "personal_access_tokens" ADD COLUMN IF NOT EXISTS "scopes" text NOT NULL DEFAULT 'mcp:invoke';
  `);

  await db.execute(sql`
    DELETE FROM "user_api_keys" a
    USING "user_api_keys" b
    WHERE a."user_id" = b."user_id"
      AND a."provider" = b."provider"
      AND (a."created_at" < b."created_at" OR (a."created_at" = b."created_at" AND a."id" < b."id"));
  `);

  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS "user_api_keys_user_provider_uniq"
    ON "user_api_keys" ("user_id", "provider");
  `);
}
