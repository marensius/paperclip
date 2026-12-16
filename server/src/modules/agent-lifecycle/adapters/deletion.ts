import { agents, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { conflict } from "../../../errors.js";
import { agentRecordQueries } from "../../../lib/agent-records.js";
import { readBuiltInAgentMarker } from "../../../lib/built-in-agent-metadata.js";
import { assertAgentPurgeAllowed } from "../domain/policy.js";
import type { LifecycleEffects } from "./effects.js";

function assertPurgeableAgent(agent: { metadata: unknown; lifecycleState: string }) {
  const marker = readBuiltInAgentMarker(agent.metadata);
  if (marker) throw conflict("Built-in agents cannot be deleted; pause them instead", {
    code: "built_in_agent_undeletable", key: marker.key, featureKeys: marker.featureKeys,
  });
  assertAgentPurgeAllowed(agent);
}

export async function purgeAgent(db: Db, effects: LifecycleEffects, id: string) {
  const { getById, normalizeAgentRow } = agentRecordQueries(db);
  const existing = await getById(id);
  if (!existing) return null;
  // S6: run every refusal check before the irreversible fenced delete so a
  // denied purge never removes protected rows.
  assertPurgeableAgent(existing);
  await effects.assertPurgePreflight(db, existing.companyId, id);
  await effects.deleteProtectedDependencies(db, existing.companyId, id);
  return effects.transaction(db, existing.companyId, async tx => {
    const [agent] = await tx.select().from(agents).where(eq(agents.id, id)).for("update");
    if (!agent) return null;
    assertPurgeableAgent(agent);
    await effects.assertPurgePreflight(tx, agent.companyId, id);
    await effects.deleteDependencies(tx, agent.companyId, id);
    const [deleted] = await tx.delete(agents).where(and(
      eq(agents.id, id), inArray(agents.lifecycleState, ["terminated", "rejected"]),
    )).returning();
    return deleted ? normalizeAgentRow(deleted) : null;
  });
}
