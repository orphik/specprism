import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSpecPrismDb,
  type SpecPrismDbConnection,
  studioCardEvents,
  studioCards,
  studioInvites,
  studioMembers,
  studioSpecNodes,
  studioWorkspaces,
  users,
} from "../index.js";

describe("Horizon 16 — @specprism/db studio_* unified PGlite schema & cascades", () => {
  let conn: SpecPrismDbConnection;

  beforeAll(async () => {
    conn = await createSpecPrismDb("memory://", { autoBootstrap: true });
  });

  afterAll(async () => {
    await conn.close();
  });

  it("bootstraps studio_workspaces, studio_members, studio_invites, studio_spec_nodes, studio_cards, and studio_card_events with relational integrity", async () => {
    await conn.db.insert(users).values([
      {
        id: "usr_studio_owner",
        name: "Linus Builder",
        email: "linus@spec-prism.app",
        emailVerified: true,
      },
      {
        id: "usr_studio_builder",
        name: "Grace Engineer",
        email: "grace@spec-prism.app",
        emailVerified: true,
      },
    ]);

    const [ws] = await conn.db
      .insert(studioWorkspaces)
      .values({
        slug: "acme-os",
        name: "Acme Product OS",
        repoOwner: "orphik",
        repoName: "specprism",
        defaultBranch: "main",
        visionSummary: "Zero-burn collaborative product builder OS",
        architectureRules: ["Unified PostgreSQL only", "Zero anonymous LLM spend"],
        ownerId: "usr_studio_owner",
      })
      .returning();

    expect(ws?.slug).toBe("acme-os");

    await conn.db.insert(studioMembers).values([
      { workspaceId: ws!.id, userId: "usr_studio_owner", role: "owner" },
      { workspaceId: ws!.id, userId: "usr_studio_builder", role: "builder" },
    ]);

    const [invite] = await conn.db
      .insert(studioInvites)
      .values({
        workspaceId: ws!.id,
        role: "reviewer",
        tokenHash: "sha256_demo_invite_hash_001",
        createdByUserId: "usr_studio_owner",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    expect(invite?.role).toBe("reviewer");

    const [visionNode] = await conn.db
      .insert(studioSpecNodes)
      .values({
        workspaceId: ws!.id,
        nodeType: "vision_rule",
        code: "VR-01",
        title: "Strict Tenant Isolation",
        body: "Every query filters by workspace_id and enforces owner/builder/reviewer RBAC.",
        versionHash: "hash_v1",
        versionNumber: 1,
        updatedByUserId: "usr_studio_owner",
      })
      .returning();

    const [card] = await conn.db
      .insert(studioCards)
      .values({
        workspaceId: ws!.id,
        parentNodeId: visionNode!.id,
        code: "US-101",
        title: "Workspace Invite Redemption",
        summary: "Allow invited builders to join via hashed token",
        status: "locked",
        syncStatus: "synced",
        parentVersionSnapshot: "hash_v1",
        requirements: [
          {
            id: "REQ-101",
            ears: "WHEN a valid invite token is redeemed, THE Studio Router SHALL add a studio_members row.",
            category: "happy_path",
          },
        ],
        testCases: [
          {
            id: "TC-101",
            title: "Redeems valid invite token",
            targetFilePath: "src/__tests__/studio.test.ts",
            verifiesReqIds: ["REQ-101"],
          },
        ],
        allowedPaths: ["src/studio/workspaces.ts"],
        lockedPaths: ["packages/db/src/schema/studio.ts"],
        assigneeUserId: "usr_studio_builder",
      })
      .returning();

    await conn.db.insert(studioCardEvents).values({
      workspaceId: ws!.id,
      cardId: card!.id,
      actorUserId: "usr_studio_owner",
      eventType: "card_created",
      payload: { code: "US-101" },
    });

    const events = await conn.db
      .select()
      .from(studioCardEvents)
      .where(eq(studioCardEvents.cardId, card!.id));
    expect(events).toHaveLength(1);

    // Cascade delete workspace cleans up child rows
    await conn.db.delete(studioWorkspaces).where(eq(studioWorkspaces.id, ws!.id));
    const remainingCards = await conn.db
      .select()
      .from(studioCards)
      .where(eq(studioCards.workspaceId, ws!.id));
    expect(remainingCards).toHaveLength(0);
  });
});
