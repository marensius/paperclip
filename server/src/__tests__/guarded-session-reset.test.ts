import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentRuntimeState,
  agentSessionFenceCutovers,
  agentSessionResetRequests,
  agentSessionResetRequestTombstones,
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  applicationInstances,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import { HEARTBEAT_RUN_STATUSES, WAKEUP_REQUEST_STATUSES } from "@paperclipai/shared";
import {
  GUARDED_SESSION_RESET_ADAPTER_TYPE,
  GUARDED_SESSION_RESET_AGENT_ID,
  GUARDED_SESSION_RESET_TARGETS,
  createGuardedSessionResetService,
  type GuardedSessionResetInput,
} from "../services/heartbeat/guarded-session-reset.js";

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;

const TARGETS = [...GUARDED_SESSION_RESET_TARGETS];
const TARGET_IDENTIFIERS = [
  "MAR-826",
  "MAR-793",
  "MAR-746",
  "MAR-757",
  "MAR-720",
  "MAR-688",
  "MAR-595",
  "MAR-533",
  "MAR-451",
  "MAR-372",
];

function fencedUrl(connectionString: string, username: string, password: string): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  return url.toString();
}

function inputForFixture(fixture: Fixture, overrides: Partial<GuardedSessionResetInput> = {}): GuardedSessionResetInput {
  return {
    requestId: randomUUID(),
    clientCreatedAt: new Date().toISOString(),
    taskKeys: TARGETS,
    expectedTaskSessionIds: fixture.sessionIds,
    expectedSessionDisplayIds: fixture.displayIds,
    expectedLifecycleVersion: fixture.lifecycleVersion,
    expectedStatus: "paused",
    expectedLifecycleState: "paused",
    expectedRuntimeSessionId: fixture.runtimeSessionId,
    expectedSessionResetEpoch: fixture.epoch,
    ...overrides,
  };
}

type Fixture = {
  companyId: string;
  sessionIds: string[];
  displayIds: string[];
  lifecycleVersion: number;
  runtimeSessionId: string;
  epoch: number;
};

describePostgres("guarded S1 batch session reset", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let adminDb: ReturnType<typeof createDb>;
  let fencedDb: ReturnType<typeof createDb>;
  let appDb: ReturnType<typeof createDb>;
  let fixture: Fixture;
  let service: ReturnType<typeof createGuardedSessionResetService>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-guarded-session-reset-");
    adminDb = createDb(database.connectionString);
    const fencedPassword = randomUUID().replaceAll("-", "");
    const appPassword = randomUUID().replaceAll("-", "");
    await adminDb.execute(sql.raw(`alter role paperclip_fenced password '${fencedPassword}'`));
    await adminDb.execute(sql.raw(`alter role paperclip_app password '${appPassword}'`));
    fencedDb = createDb(fencedUrl(database.connectionString, "paperclip_fenced", fencedPassword));
    appDb = createDb(fencedUrl(database.connectionString, "paperclip_app", appPassword));
    service = createGuardedSessionResetService(adminDb, { fencedDb });
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  beforeEach(async () => {
    await resetFixture();
    fixture = await seedFixture();
  });

  async function resetFixture() {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(activityLog);
    await adminDb.delete(agentSessionResetRequestTombstones);
    await adminDb.delete(agentSessionResetRequests);
    await adminDb.delete(agentSessionFenceCutovers);
    await adminDb.delete(applicationInstances);
    await adminDb.delete(agentWakeupRequests);
    await adminDb.delete(agentTaskSessions);
    await adminDb.delete(agentRuntimeState);
    await adminDb.execute(sql`update heartbeat_runs set retry_of_run_id = null`);
    await adminDb.delete(heartbeatRuns);
    await adminDb.delete(issues);
    await adminDb.delete(agents);
    await adminDb.delete(companies);
  }

  async function seedFixture(): Promise<Fixture> {
    const companyId = randomUUID();
    const lifecycleVersion = 11;
    const epoch = 4;
    const runtimeSessionId = "old-runtime-session";
    const displayIds = TARGETS.map((_, index) => `ses_guarded_${index}`);
    await adminDb.insert(companies).values({
      id: companyId,
      name: "Guarded reset fixture",
      issuePrefix: `G${companyId.slice(0, 8).toUpperCase()}`,
    });
    await adminDb.insert(agents).values({
      id: GUARDED_SESSION_RESET_AGENT_ID,
      companyId,
      name: "Alastor Moody",
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      status: "paused",
      lifecycleState: "paused",
      lifecycleVersion,
      sessionResetEpoch: epoch,
    });
    await adminDb.insert(issues).values(TARGETS.map((id, index) => ({
      id,
      companyId,
      title: `Guarded target ${index}`,
      identifier: TARGET_IDENTIFIERS[index],
      status: "done",
    })));
    const sessionIds = TARGETS.map(() => randomUUID());
    const sessionRows = TARGETS.map((taskKey, index) => ({
      id: sessionIds[index],
      companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      taskKey: index % 2 === 0 ? taskKey : TARGET_IDENTIFIERS[index],
      sessionDisplayId: displayIds[index],
      lastRunId: null,
    }));
    await adminDb.insert(agentTaskSessions).values(sessionRows);
    await adminDb.insert(agentRuntimeState).values({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      sessionId: runtimeSessionId,
      stateJson: { preserve: "me" },
      lastError: "raw error must not be read",
    });
    await adminDb.insert(agentSessionFenceCutovers).values({
      companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      state: "enforced",
      cutoverMarker: new Date(),
      enforcedAt: new Date(),
      schemaVersion: "test",
      policyVersion: "v1",
      writerInventoryDigest: "writers",
      queuePolicyDigest: "policy",
      lastNegativeCheckAt: new Date(),
      lastNegativeCheckResult: "pass",
      enforcedBy: "test",
    });
    await adminDb.insert(applicationInstances).values({
      instanceId: `test-${randomUUID()}`,
      buildCommit: "test-build",
      fenceSupport: true,
      lastSeenAt: new Date(),
    });
    await fencedDb.execute(sql`
      select paperclip_fence.enforce_cutover(
        ${companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
        'v1',
        'writers',
        'policy',
        'test'
      )
    `);
    return { companyId, sessionIds, displayIds, lifecycleVersion, runtimeSessionId, epoch };
  }

  async function resetAndExpectFailure(
    request: GuardedSessionResetInput,
    status: number,
    code: string,
  ) {
    try {
      await service.resetSessions({
        agentId: GUARDED_SESSION_RESET_AGENT_ID,
        companyId: fixture.companyId,
        actorType: "user",
        actorId: "board-user",
        request,
      });
      throw new Error("Expected the guarded reset to fail");
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const httpError = error as HttpError;
      expect(httpError.status).toBe(status);
      expect((httpError.details as Record<string, unknown> | undefined)?.code).toBe(code);
    }
  }

  it("deletes exactly ten target rows, clears the pointer, advances the epoch, and writes one audit row", async () => {
    const request = inputForFixture(fixture);
    const result = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });

    expect(result.clearedTaskSessions).toBe(10);
    expect(result.sessionResetEpochAfter).toBe(fixture.epoch + 1);
    expect(result.deletedTaskSessionIds.sort()).toEqual([...fixture.sessionIds].sort());

    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(0);
    const [runtime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(runtime.sessionId).toBeNull();
    expect(runtime.lastError).toBeNull();
    expect(runtime.stateJson).toEqual({ preserve: "me" });
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch + 1);
    expect(agent.status).toBe("paused");
    expect(agent.lifecycleVersion).toBe(fixture.lifecycleVersion);
    const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
    expect(audit).toHaveLength(1);
    const requests = await adminDb.select().from(agentSessionResetRequests);
    const tombstones = await adminDb.select().from(agentSessionResetRequestTombstones);
    expect(requests).toHaveLength(1);
    expect(tombstones).toHaveLength(1);
  });

  it("replays a committed request without side effects", async () => {
    const request = inputForFixture(fixture);
    const first = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    const replay = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });

    expect(replay).toEqual(first);
    const requests = await adminDb.select().from(agentSessionResetRequests);
    const tombstones = await adminDb.select().from(agentSessionResetRequestTombstones);
    const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(requests).toHaveLength(1);
    expect(tombstones).toHaveLength(1);
    expect(audit).toHaveLength(1);
    expect(agent.sessionResetEpoch).toBe(fixture.epoch + 1);
  });

  it("rejects reuse of the same request id with different content", async () => {
    const request = inputForFixture(fixture);
    await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    const changed = { ...request, expectedLifecycleVersion: fixture.lifecycleVersion + 1 };
    await resetAndExpectFailure(changed, 409, "idempotency_key_reuse");
  });

  it("rejects an extra, duplicate, or unknown target key before any mutation", async () => {
    const extra = inputForFixture(fixture, { taskKeys: [...TARGETS, GUARDED_SESSION_RESET_TARGETS[0]] });
    await resetAndExpectFailure(extra, 409, "precondition_target_set");

    const unknown = inputForFixture(fixture, { taskKeys: [...TARGETS.slice(1), "11111111-1111-4111-8111-111111111111"] });
    await resetAndExpectFailure(unknown, 409, "precondition_target_set");

    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
  });

  it("rejects a wrong expected row or display id and preserves all ten rows", async () => {
    const wrongRow = inputForFixture(fixture, {
      expectedTaskSessionIds: [randomUUID(), ...fixture.sessionIds.slice(1)],
    });
    await resetAndExpectFailure(wrongRow, 409, "precondition_row_mismatch");

    const wrongDisplay = inputForFixture(fixture, {
      expectedSessionDisplayIds: ["not-the-display", ...fixture.displayIds.slice(1)],
    });
    await resetAndExpectFailure(wrongDisplay, 409, "precondition_row_mismatch");

    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
  });

  it("rejects live work, an unknown epoch, a future timestamp, and stale cutover evidence without mutation", async () => {
    const liveRunId = randomUUID();
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.insert(heartbeatRuns).values({
      id: liveRunId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_live_or_queued_work");
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, liveRunId));
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));

    await resetAndExpectFailure(
      inputForFixture(fixture, { expectedSessionResetEpoch: fixture.epoch + 1 }),
      409,
      "precondition_agent_state",
    );
    await resetAndExpectFailure(
      inputForFixture(fixture, { clientCreatedAt: new Date(Date.now() + 10 * 60 * 1000).toISOString() }),
      409,
      "request_outside_retry_window",
    );

    await adminDb.update(agentSessionFenceCutovers)
      .set({ lastNegativeCheckAt: new Date(Date.now() - 20 * 60 * 1000) })
      .where(and(
        eq(agentSessionFenceCutovers.companyId, fixture.companyId),
        eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID),
      ));
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");

    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch);
  });

  it("returns the indeterminate expired response at the inclusive 45-day boundary and for a tombstone", async () => {
    const request = inputForFixture(fixture);
    const result = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    const boundary = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await adminDb.update(agentSessionResetRequests)
      .set({ committedAt: boundary })
      .where(eq(agentSessionResetRequests.requestId, request.requestId));
    await adminDb.update(agentSessionResetRequestTombstones)
      .set({ committedAt: boundary })
      .where(eq(agentSessionResetRequestTombstones.requestId, request.requestId));

    await resetAndExpectFailure(request, 409, "idempotency_result_expired");
    expect(result.clearedTaskSessions).toBe(10);
  });

  it("leaves the protected tables writable only through the fenced capability", async () => {
    await expect(appDb.execute(sql`delete from agent_task_sessions where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update heartbeat_runs set status = 'running' where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`truncate table agent_task_sessions`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`truncate table agent_task_sessions`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(adminDb.transaction(async (tx) => {
      await tx.execute(sql`set local role paperclip_fence_owner`);
      await tx.execute(sql`truncate table agent_runtime_state`);
    })).rejects.toMatchObject({ cause: { code: "PC003" } });

    const privilegeRows = await adminDb.execute<{ table_name: string; role_name: string; privilege: boolean }>(sql`
      select table_name, 'paperclip_app' as role_name, has_table_privilege('paperclip_app', table_name, 'TRUNCATE') as privilege
      from unnest(array['agent_task_sessions','agent_runtime_state','heartbeat_runs','agent_wakeup_requests']) as table_name
    `);
    expect(privilegeRows.every((row) => row.privilege === false)).toBe(true);
  });

  it("does not let a cross-company row bypass the enforced fence", async () => {
    const otherCompanyId = randomUUID();
    await adminDb.insert(companies).values({
      id: otherCompanyId,
      name: "Other company",
      issuePrefix: `X${otherCompanyId.slice(0, 8).toUpperCase()}`,
    });
    await expect(adminDb.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: otherCompanyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("permits the controlled terminal finalizer and rejects a non-terminal target", async () => {
    const runId = randomUUID();
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "running",
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));

    const finalized = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(
        ${runId}::uuid,
        ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
        'running',
        'succeeded'
      ) as finalized
    `);
    expect(finalized[0]?.finalized).toBe(true);
    const [run] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run.status).toBe("succeeded");
    expect(run.finishedAt).not.toBeNull();

    await expect(appDb.execute(sql`
      select public.finalize_run_status(
        ${runId}::uuid,
        ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
        'succeeded',
        'queued'
      )
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("classifies every queue column and status exactly once", async () => {
    const policies = await adminDb.execute<{
      table_name: string;
      admission_columns: string[];
      benign_columns: string[];
    }>(sql`select table_name, admission_columns, benign_columns from paperclip_fence.queue_transition_policy`);
    for (const tableName of ["heartbeat_runs", "agent_wakeup_requests"]) {
      const policy = policies.find((row) => row.table_name === tableName);
      expect(policy).toBeTruthy();
      const columns = await adminDb.execute<{ column_name: string }>(sql`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = ${tableName}
      `);
      const columnNames = columns.map((row) => row.column_name).sort();
      const classified = [...policy!.admission_columns, ...policy!.benign_columns].sort();
      expect(classified).toEqual(columnNames);
      expect(policy!.admission_columns.filter((column) => policy!.benign_columns.includes(column))).toEqual([]);
    }

    const statuses = await adminDb.execute<{ table_name: string; status: string; is_terminal: boolean }>(sql`
      select table_name, status, is_terminal from paperclip_fence.queue_transition_status_policy
    `);
    expect(statuses.filter((row) => row.table_name === "heartbeat_runs").map((row) => row.status).sort())
      .toEqual([...HEARTBEAT_RUN_STATUSES].sort());
    expect(statuses.filter((row) => row.table_name === "agent_wakeup_requests").map((row) => row.status).sort())
      .toEqual([...WAKEUP_REQUEST_STATUSES].sort());
  });

  it("uses one inclusive 45-day expiry predicate and converts exactly at the boundary", async () => {
    const committedAt = "2026-01-01T00:00:00Z";
    const boundaryRows = await adminDb.execute<{ before: boolean; at: boolean; after: boolean }>(sql`
      select
        paperclip_fence.result_is_expired(${committedAt}::timestamptz, (${committedAt}::timestamptz + interval '45 days' - interval '1 microsecond')) as before,
        paperclip_fence.result_is_expired(${committedAt}::timestamptz, (${committedAt}::timestamptz + interval '45 days')) as at,
        paperclip_fence.result_is_expired(${committedAt}::timestamptz, (${committedAt}::timestamptz + interval '45 days' + interval '1 microsecond')) as after
    `);
    expect(boundaryRows[0]).toEqual({ before: false, at: true, after: true });

    const requestId = randomUUID();
    await adminDb.insert(agentSessionResetRequests).values({
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      requestId,
      requestHash: "a".repeat(64),
      state: "committed",
      resultJson: { requestId },
      actorType: "user",
      actorId: "board-user",
      committedAt: new Date(committedAt),
    });
    const atBoundary = await fencedDb.execute<{ converted: number }>(sql`
      select paperclip_fence.expire_session_reset_results(${committedAt}::timestamptz + interval '45 days') as converted
    `);
    expect(atBoundary[0]?.converted).toBe(1);
    const expiredRows = await adminDb.select().from(agentSessionResetRequests).where(eq(agentSessionResetRequests.requestId, requestId));
    const tombstones = await adminDb.select().from(agentSessionResetRequestTombstones).where(eq(agentSessionResetRequestTombstones.requestId, requestId));
    expect(expiredRows).toHaveLength(0);
    expect(tombstones).toHaveLength(1);
  });

  it("denies a parent-run SET NULL referential action from the application role", async () => {
    const parentId = randomUUID();
    const childId = randomUUID();
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.insert(heartbeatRuns).values([
      { id: parentId, companyId: fixture.companyId, agentId: GUARDED_SESSION_RESET_AGENT_ID, status: "succeeded" },
      { id: childId, companyId: fixture.companyId, agentId: GUARDED_SESSION_RESET_AGENT_ID, status: "succeeded", retryOfRunId: parentId },
    ]);
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));

    await expect(appDb.execute(sql`delete from heartbeat_runs where id = ${parentId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    const [child] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, childId));
    expect(child.retryOfRunId).toBe(parentId);
  });
});
