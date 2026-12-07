/**
 * node-postgres backed Database for long-running Node servers (dev server, Node / Docker deploys) talking to a
 * regular Postgres over TCP (a platform add-on, a self-hosted server, a local test DB).
 */
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import type { AppDb, Database } from "./client";
import * as schema from "./schema";

export function createPgDatabase(url: string, opts: { max?: number } = {}): Database {
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 5 });
  pool.on("error", (e) => console.error("[edgemind] postgres pool error", e));
  return {
    db: drizzle({ client: pool, schema }) as unknown as AppDb,
    async execTransaction(statements) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        for (const s of statements) await c.query(s);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    async query<T>(text: string, params: unknown[] = []) {
      return (await pool.query(text, params)).rows as T[];
    },
  };
}
