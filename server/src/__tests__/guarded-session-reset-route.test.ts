import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { agentRoutes } from "../routes/agents.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";
import {
  GUARDED_SESSION_RESET_ADAPTER_TYPE,
  GUARDED_SESSION_RESET_AGENT_ID,
  GUARDED_SESSION_RESET_TARGETS,
} from "../services/heartbeat/guarded-session-reset.js";
import {
  agentRuntimeState,
  agentSessionFenceCutovers,
  agentTaskSessions,
  agents,
  applicationInstances,
  createDb,
  issues,
} from "@paperclipai/db";

const targets = [...GUARDED_SESSION_RESET_TARGETS];

function validBody() {
  return {
    requestId: randomUUID(),
    clientCreatedAt: new Date().toISOString(),
    taskKeys: targets,
    expectedTaskSessionIds: targets.map(() => randomUUID()),
    expectedSessionDisplayIds: targets.map((_, index) => `ses_route_${index}`),
    expectedLifecycleVersion: 1,
    expectedStatus: "paused",
    expectedLifecycleState: "paused",
    expectedRuntimeSessionId: "runtime-session",
    expectedSessionResetEpoch: 0,
  };
}

describeEmbeddedPostgres("guarded batch reset route", () => {
  const ctx = useEmbeddedPostgres("paperclip-guarded-reset-route-");

  it("is board-only and fails closed for a malformed payload", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Guarded reset route");
    const app = routeApp(ctx.db, actor, (db) => agentRoutes(db));
    const path = `/api/agents/${randomUUID()}/runtime-state/reset-sessions`;

    await request(app).post(path).send(validBody()).expect(404);
    await request(app).post(path).send({ ...validBody(), taskKeys: targets.slice(0, 9) }).expect(400);

    const agentActor = {
      type: "agent",
      source: "api",
      agentId: randomUUID(),
      runId: randomUUID(),
      companyId,
      companyIds: [companyId],
      userId: null,
      memberships: [],
      isInstanceAdmin: false,
    } as any;
    const agentApp = routeApp(ctx.db, agentActor, (db) => agentRoutes(db));
    await request(agentApp).post(path).send(validBody()).expect(403);
  });

  it("fails the legacy generic reset-session route closed for the guarded scope", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Legacy reset guard");
    const enforcedAgentId = randomUUID();
    await ctx.db.insert(agents).values([
      {
        id: GUARDED_SESSION_RESET_AGENT_ID,
        companyId,
        name: "Alastor Moody",
        adapterType: "opencode_local",
      },
      {
        id: enforcedAgentId,
        companyId,
        name: "Enforced agent",
        adapterType: "opencode_local",
        sessionWriteGuard: "enforced",
      },
    ]);
    const app = routeApp(ctx.db, actor, (db) => agentRoutes(db));

    const targetResponse = await request(app)
      .post(`/api/agents/${GUARDED_SESSION_RESET_AGENT_ID}/runtime-state/reset-session`)
      .send({});
    expect(targetResponse.status).toBe(409);
    expect(targetResponse.body?.details?.code ?? targetResponse.body?.code).toBe(
      "precondition_guarded_reset_required",
    );

    const enforcedResponse = await request(app)
      .post(`/api/agents/${enforcedAgentId}/runtime-state/reset-session`)
      .send({});
    expect(enforcedResponse.status).toBe(409);
    expect(enforcedResponse.body?.details?.code ?? enforcedResponse.body?.code).toBe(
      "precondition_guarded_reset_required",
    );
  });
});

function fencedUrl(connectionString: string, username: string, password: string): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  return url.toString();
}

describeEmbeddedPostgres("guarded batch reset route exact +H boundary", () => {
  const ctx = useEmbeddedPostgres("paperclip-guarded-reset-route-boundary-");

  it("expires deterministically at exactly +45 days on the replay route path", async () => {
    const { companyId, actor } = await seedCompanyWithBoardAccess(ctx.db, "Guarded reset route boundary");
    const fencedPassword = randomUUID().replaceAll("-", "");
    await ctx.db.execute(sql.raw(`alter role paperclip_fenced password '${fencedPassword}'`));
    const fencedDb = createDb(fencedUrl(ctx.connectionString, "paperclip_fenced", fencedPassword));

    const identifiers = [
      "MAR-826", "MAR-793", "MAR-746", "MAR-757", "MAR-720",
      "MAR-688", "MAR-595", "MAR-533", "MAR-451", "MAR-372",
    ];
    const sessionIds = targets.map(() => randomUUID());
    const displayIds = targets.map((_, index) => `ses_boundary_${index}`);
    await ctx.db.insert(agents).values({
      id: GUARDED_SESSION_RESET_AGENT_ID,
      companyId,
      name: "Alastor Moody",
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      status: "paused",
      lifecycleState: "paused",
      lifecycleVersion: 1,
      sessionResetEpoch: 0,
    });
    await ctx.db.insert(issues).values(targets.map((id, index) => ({
      id,
      companyId,
      title: `Boundary target ${index}`,
      identifier: identifiers[index],
      status: "done",
    })));
    await ctx.db.insert(agentTaskSessions).values(targets.map((taskKey, index) => ({
      id: sessionIds[index],
      companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      taskKey,
      sessionDisplayId: displayIds[index],
    })));
    await ctx.db.insert(agentRuntimeState).values({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      sessionId: "runtime-session",
    });
    await ctx.db.insert(applicationInstances).values({
      instanceId: `boundary-${randomUUID()}`,
      buildCommit: "boundary-build",
      fenceSupport: true,
      lastSeenAt: new Date(),
    });
    const pinRows = await ctx.db.execute<{ key: string; value: string }>(sql`
      select key, value from paperclip_fence.schema_pins
      where key in ('policy_version', 'writer_inventory_digest', 'queue_policy_digest')
    `);
    const pins = new Map(pinRows.map((row) => [row.key, row.value]));
    await ctx.db.execute(sql`
      update agents set session_write_guard = 'enforced'
      where id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
    `);
    const now = Date.now();
    await ctx.db.insert(agentSessionFenceCutovers).values({
      companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      state: "enforced",
      cutoverMarker: new Date(now - 10_000),
      enforcedAt: new Date(now),
      drainSample1At: new Date(now - 10_000),
      drainSample2At: new Date(now - 5_000),
      schemaVersion: "v1",
      policyVersion: pins.get("policy_version")!,
      writerInventoryDigest: pins.get("writer_inventory_digest")!,
      queuePolicyDigest: pins.get("queue_policy_digest")!,
      enforcedBy: "test",
    });
    await fencedDb.transaction(async (tx) => {
      const nonceRows = await tx.execute<{ nonce: string }>(sql`
        select paperclip_fence.issue_capability(
          ${companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        ) as nonce
      `);
      await tx.execute(sql`
        select set_config(
          'paperclip.agent_session_fence',
          ${`${companyId}:${GUARDED_SESSION_RESET_AGENT_ID}:${nonceRows[0]!.nonce}`},
          true
        )
      `);
      await tx.execute(sql`
        select paperclip_fence.record_cutover_negative_check(
          ${companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        )
      `);
    });

    const body = {
      requestId: randomUUID(),
      clientCreatedAt: new Date().toISOString(),
      taskKeys: targets,
      expectedTaskSessionIds: sessionIds,
      expectedSessionDisplayIds: displayIds,
      expectedLifecycleVersion: 1,
      expectedStatus: "paused",
      expectedLifecycleState: "paused",
      expectedRuntimeSessionId: "runtime-session",
      expectedSessionResetEpoch: 0,
    };
    let evaluatedNow = new Date();
    const app = routeApp(ctx.db, actor, (db) => agentRoutes(db, {
      guardedSessionResetFencedDb: fencedDb,
      guardedSessionResetNow: () => evaluatedNow,
    }));
    const path = `/api/agents/${GUARDED_SESSION_RESET_AGENT_ID}/runtime-state/reset-sessions`;
    const first = await request(app).post(path).send(body).expect(200);
    const committedAt = new Date(first.body.committedAt as string);

    evaluatedNow = new Date(committedAt.getTime() + 45 * 24 * 60 * 60 * 1000 - 1);
    const beforeBoundary = await request(app).post(path).send(body).expect(200);
    expect(beforeBoundary.body).toEqual(first.body);

    evaluatedNow = new Date(committedAt.getTime() + 45 * 24 * 60 * 60 * 1000);
    const atBoundary = await request(app).post(path).send(body);
    expect(atBoundary.status).toBe(409);
    expect(atBoundary.body?.details?.code ?? atBoundary.body?.code).toBe("idempotency_result_expired");
  });
});
