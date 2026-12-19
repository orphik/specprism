import { describe, expect, it } from "vitest";
import { resolveLocalGitDiff, syncUatReportToCloud } from "../index.js";

describe("v3.0.9 Security Hardening (specprism CLI)", () => {
  it("rejects git option-injection baseRef values starting with '-'", () => {
    expect(() => resolveLocalGitDiff(process.cwd(), "--output=/tmp/pwn")).toThrow(
      /Invalid git base ref/i
    );
    expect(() => resolveLocalGitDiff(process.cwd(), "main..HEAD")).toThrow(
      /Invalid git base ref/i
    );
  });

  it("rejects non-loopback http:// apiUrl when sending bearer tokens", async () => {
    const res = await syncUatReportToCloud({
      apiUrl: "http://evil.example.com",
      projectId: "proj-1",
      token: "sp_pat_testtoken",
      rawReport: "{}",
    });
    expect(res.synced).toBe(false);
    expect(res.warning).toMatch(/Insecure API URL/i);
  });
});
