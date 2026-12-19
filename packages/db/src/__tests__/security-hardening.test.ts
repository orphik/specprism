import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "../crypto.js";
import { createSpecPrismDb } from "../client.js";
import { verifyGoogleOAuthOwner } from "../analytics.js";
import { accounts, users } from "../schema/index.js";

describe("v3.0.9 Security Hardening (@specprism/db)", () => {
  const key = "a".repeat(64);

  it("encrypts v2 envelopes with AAD and rejects tampered AAD or legacy short tags", () => {
    const env = encryptSecret("secret-value", key, "usr_1:openrouter");
    expect(env.startsWith("v2:")).toBe(true);
    expect(decryptSecret(env, key, "usr_1:openrouter")).toBe("secret-value");
    expect(() => decryptSecret(env, key, "usr_2:openrouter")).toThrow();
    expect(() => decryptSecret(env, key)).toThrow(/Missing AAD/i);

    // Legacy v1 backward compatibility
    const legacy = encryptSecret("legacy-val", key);
    expect(legacy.startsWith("v1:")).toBe(true);
    expect(decryptSecret(legacy, key)).toBe("legacy-val");

    // Reject truncated GCM auth tags
    const parts = env.split(":");
    parts[2] = Buffer.from("short").toString("base64url");
    expect(() => decryptSecret(parts.join(":"), key, "usr_1:openrouter")).toThrow(/tag length/i);
  });

  it("rejects pglite:// paths escaping workspace cwd", async () => {
    await expect(createSpecPrismDb("pglite://../../outside-db")).rejects.toThrow(
      /must stay within the workspace/i
    );
  });

  it("rejects owner access when sessionAuthProvider is non-Google", async () => {
    const conn = await createSpecPrismDb("memory://");
    try {
      await conn.db.insert(users).values({
        id: "usr_owner",
        name: "Owner",
        email: "owner@example.com",
        emailVerified: true,
      });
      await conn.db.insert(accounts).values({
        id: "acc_google",
        accountId: "g_1",
        providerId: "google",
        userId: "usr_owner",
      });
      expect(
        await verifyGoogleOAuthOwner(conn.db, {
          userId: "usr_owner",
          sessionEmail: "owner@example.com",
          sessionAuthProvider: "google",
          requiredOwnerEmail: "owner@example.com",
        })
      ).toBe(true);
      expect(
        await verifyGoogleOAuthOwner(conn.db, {
          userId: "usr_owner",
          sessionEmail: "owner@example.com",
          sessionAuthProvider: "github",
          requiredOwnerEmail: "owner@example.com",
        })
      ).toBe(false);
    } finally {
      await conn.close();
    }
  });
});
