import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { URL as NodeURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgresJs } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { type AnySpecPrismDrizzleDb, ensureSpecPrismSchema } from "./bootstrap.js";
import * as schema from "./schema/index.js";

export interface SpecPrismDbConnection {
  db: AnySpecPrismDrizzleDb;
  engine: "pglite" | "postgres";
  close: () => Promise<void>;
}

function isHostedProductionEnv(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    process.env.SELF_HOSTED !== "true" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    !process.env.VITEST
  );
}

function shouldRequirePostgresTls(rawUrl: string): boolean {
  if (process.env.NODE_ENV !== "production") return false;
  try {
    const parsed = new NodeURL(rawUrl);
    if (parsed.searchParams.has("sslmode")) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".railway.internal")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function createSpecPrismDb(
  rawDatabaseUrl?: string,
  options: { autoBootstrap?: boolean } = { autoBootstrap: true }
): Promise<SpecPrismDbConnection> {
  const configured = (rawDatabaseUrl ?? process.env.DATABASE_URL ?? "").trim();
  if (!configured && isHostedProductionEnv()) {
    throw new Error(
      "SECURITY_CONFIGURATION_ERROR: DATABASE_URL must be configured with a postgres:// or postgresql:// URI in hosted production."
    );
  }
  const url = configured || "pglite://./.specprism/pgdata";

  if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
    const poolMax = Math.min(
      80,
      Math.max(5, Math.floor(Number(process.env.DATABASE_POOL_MAX ?? 20) || 20))
    );
    const client = postgres(url, {
      max: poolMax,
      idle_timeout: 20,
      connect_timeout: 10,
      ...(shouldRequirePostgresTls(url) ? { ssl: "require" } : {}),
    });
    const db = drizzlePostgresJs(client, { schema }) as unknown as AnySpecPrismDrizzleDb;
    if (options.autoBootstrap) {
      await ensureSpecPrismSchema(db);
    }
    return {
      db,
      engine: "postgres",
      close: async () => {
        await client.end({ timeout: 5 });
      },
    };
  }

  if (isHostedProductionEnv()) {
    throw new Error(
      "SECURITY_CONFIGURATION_ERROR: Non-Postgres DATABASE_URL is forbidden in hosted production."
    );
  }

  // Zero-config embedded PostgreSQL via PGlite (+ pgvector WASM extension)
  let dataDir: string | undefined;
  if (url !== "memory://" && url !== "pglite://memory") {
    const cleanPath = url.replace(/^pglite:\/\//, "");
    const cwd = resolve(process.cwd());
    dataDir = resolve(cwd, cleanPath);
    const rel = relative(cwd, dataDir);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Invalid PGlite path: data directory must stay within the workspace.");
    }
    mkdirSync(dirname(dataDir), { recursive: true });
  }

  if (globalThis.URL !== NodeURL) {
    globalThis.URL = NodeURL as unknown as typeof globalThis.URL;
  }

  const pg = await PGlite.create({
    dataDir,
    extensions: { vector },
  });
  const db = drizzlePglite(pg, { schema }) as unknown as AnySpecPrismDrizzleDb;

  if (options.autoBootstrap) {
    await ensureSpecPrismSchema(db);
  }

  return {
    db,
    engine: "pglite",
    close: async () => {
      await pg.close();
    },
  };
}
