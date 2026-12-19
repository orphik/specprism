import { and, eq, gte, sql } from "drizzle-orm";
import type { AnySpecPrismDrizzleDb } from "./bootstrap.js";
import { userFeedback } from "./schema/index.js";

export const FEEDBACK_MAX_PER_HOUR = 5;
export const FEEDBACK_WINDOW_MS = 60 * 60 * 1_000;

export type FeedbackCategory = "suggestion" | "bug" | "praise";
export type FeedbackTriageStatus = "open" | "reviewed" | "shipped";

export interface SubmitUserFeedbackInput {
  userId?: string | null;
  visitorHash: string;
  category?: FeedbackCategory;
  message: string;
  senderEmail?: string | null;
  pagePath?: string | null;
  now?: Date;
}

export async function submitUserFeedback(
  db: AnySpecPrismDrizzleDb,
  input: SubmitUserFeedbackInput
): Promise<{
  allowed: boolean;
  remaining: number;
  limit: number;
  feedback?: typeof userFeedback.$inferSelect;
}> {
  const now = input.now ?? new Date();
  const cutoff = new Date(now.getTime() - FEEDBACK_WINDOW_MS);
  const cleanHash = input.visitorHash.trim().slice(0, 64);

  const cleanCategory: FeedbackCategory =
    input.category === "bug" || input.category === "praise" ? input.category : "suggestion";
  const cleanEmail = input.senderEmail?.trim().slice(0, 160) || null;
  const cleanPath = input.pagePath?.trim().slice(0, 180) || "/";

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${cleanHash}));`);

    const [cntRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(userFeedback)
      .where(and(eq(userFeedback.visitorHash, cleanHash), gte(userFeedback.createdAt, cutoff)));
    const recentCount = Number(cntRow?.count ?? 0);

    if (recentCount >= FEEDBACK_MAX_PER_HOUR) {
      return {
        allowed: false,
        remaining: 0,
        limit: FEEDBACK_MAX_PER_HOUR,
      };
    }

    const [inserted] = await tx
      .insert(userFeedback)
      .values({
        userId: input.userId ?? null,
        visitorHash: cleanHash,
        category: cleanCategory,
        message: input.message.trim().slice(0, 2_000),
        senderEmail: cleanEmail,
        pagePath: cleanPath,
        emailDelivered: false,
      })
      .returning();

    return {
      allowed: true,
      remaining: Math.max(0, FEEDBACK_MAX_PER_HOUR - recentCount - 1),
      limit: FEEDBACK_MAX_PER_HOUR,
      feedback: inserted,
    };
  });
}

export async function markFeedbackEmailDelivered(
  db: AnySpecPrismDrizzleDb,
  feedbackId: string
): Promise<void> {
  await db
    .update(userFeedback)
    .set({ emailDelivered: true })
    .where(eq(userFeedback.id, feedbackId));
}

export async function updateFeedbackTriageStatus(
  db: AnySpecPrismDrizzleDb,
  params: {
    feedbackId: string;
    triageStatus: FeedbackTriageStatus;
  }
): Promise<typeof userFeedback.$inferSelect | null> {
  const [updated] = await db
    .update(userFeedback)
    .set({ triageStatus: params.triageStatus })
    .where(eq(userFeedback.id, params.feedbackId))
    .returning();
  return updated ?? null;
}
