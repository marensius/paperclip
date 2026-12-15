import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";

export async function withoutAgentSessionFence<T>(
  db: Db,
  run: (tx: Db) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    return run(tx as unknown as Db);
  });
}
