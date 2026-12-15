import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { agentRoutes } from "../routes/agents.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";
import {
  GUARDED_SESSION_RESET_AGENT_ID,
  GUARDED_SESSION_RESET_TARGETS,
} from "../services/heartbeat/guarded-session-reset.js";
import { agents } from "@paperclipai/db";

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
