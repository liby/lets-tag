import { join } from "node:path";
import { DrizzleQueryError } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate as applyMigrations } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

export function connect(url: string) {
  return drizzle(postgres(url, { onnotice: () => {} }));
}
export type Db = ReturnType<typeof connect>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const MIGRATIONS = join(import.meta.dirname, "..", "..", "drizzle");

/**
 * Applies the pending migrations in `server/drizzle`. Drizzle picks them by timestamp alone, so afterwards the applied
 * hashes must equal the files' in order: an edited migration, a database with another history, or older code started
 * on a newer database fails here instead of running on tables the code no longer matches.
 */
export async function migrate(db: Db): Promise<void> {
  await applyMigrations(db, { migrationsFolder: MIGRATIONS });
  const files = readMigrationFiles({ migrationsFolder: MIGRATIONS }).map((m) => m.hash);
  const applied = (await db.$client<{ hash: string }[]>`select hash from drizzle.__drizzle_migrations order by created_at`).map((m) => m.hash);
  if (applied.join() !== files.join()) throw new Error("the database's applied migrations differ from server/drizzle (server/README.md)");
}

/**
 * `e` as a log may show it: a failed query by the database's message alone, since the query error's message carries
 * the bound parameters, which hold forum text, and so does the database error's object when the connection string
 * turns on postgres.js debug.
 */
export function loggable(e: unknown): string {
  if (e instanceof DrizzleQueryError) return String(e.cause instanceof Error ? e.cause.message : e.cause);
  return e instanceof Error ? e.message : String(e);
}

export async function ping(db: Db): Promise<void> {
  await db.$client`select 1`;
}

export async function close(db: Db): Promise<void> {
  await db.$client.end();
}
