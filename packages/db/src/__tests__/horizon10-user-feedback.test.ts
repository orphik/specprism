import { describe, expect, it } from "vitest";
import {
  computePlatformAnalyticsSnapshot,
  createSpecPrismDb,
  markFeedbackEmailDelivered,
  submitUserFeedback,
} from "../index.js";

describe("Horizon 10 — User Feedback Persistence, Rate Limit & Owner Inbox", () => {
  it("TC-021: persists user_feedback in PGlite, enforces 5/hr visitorHash rate limit, and surfaces feedback in computePlatformAnalyticsSnapshot", async () => {
    const conn = await createSpecPrismDb("memory://");
    const visitorHash = "feedback_visitor_hash_01";

    for (let i = 1; i <= 5; i++) {
      const res = await submitUserFeedback(conn.db, {
        visitorHash,
        category: i % 2 === 0 ? "bug" : "suggestion",
        message: `Suggestion #${i}: Add keyboard shortcut Cmd+Enter to run next stage.`,
        senderEmail: "builder@example.com",
        pagePath: "/projects/demo",
      });
      expect(res.allowed).toBe(true);
      expect(res.feedback?.id).toBeDefined();
      if (i === 1 && res.feedback) {
        await markFeedbackEmailDelivered(conn.db, res.feedback.id);
      }
    }

    // 6th submission within 1 hour from same visitorHash is rejected (429)
    const sixth = await submitUserFeedback(conn.db, {
      visitorHash,
      category: "suggestion",
      message: "Spam burst submission #6 within the same hour window.",
      pagePath: "/",
    });
    expect(sixth.allowed).toBe(false);
    expect(sixth.remaining).toBe(0);

    const snapshot = await computePlatformAnalyticsSnapshot(conn.db, { windowDays: 30 });
    expect(snapshot.recentFeedback).toHaveLength(5);
    expect(snapshot.recentFeedback.some((f) => f.emailDelivered)).toBe(true);
    expect(snapshot.recentFeedback[0]?.senderEmail).toBe("builder@example.com");

    await conn.close();
  });
});
