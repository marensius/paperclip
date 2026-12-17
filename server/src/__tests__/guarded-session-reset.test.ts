import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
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

  async function pins() {
    const rows = await adminDb.execute<{ key: string; value: string }>(sql`
      select key, value from paperclip_fence.schema_pins
      where key in ('policy_version', 'writer_inventory_digest', 'queue_policy_digest')
    `);
    const map = new Map(rows.map((row) => [row.key, row.value]));
    return {
      policyVersion: map.get("policy_version")!,
      writerInventoryDigest: map.get("writer_inventory_digest")!,
      queuePolicyDigest: map.get("queue_policy_digest")!,
    };
  }

  async function withFence<T>(companyId: string, fn: (tx: any) => Promise<T>): Promise<T> {
    return fencedDb.transaction(async (tx) => {
      const nonceRows = await tx.execute<{ nonce: string }>(sql`
        select paperclip_fence.issue_capability(${companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid) as nonce
      `);
      const nonce = nonceRows[0]!.nonce;
      await tx.execute(sql`
        select set_config('paperclip.agent_session_fence', ${`${companyId}:${GUARDED_SESSION_RESET_AGENT_ID}:${nonce}`}, true)
      `);
      return fn(tx);
    });
  }

  const targetArray = sql`array[${sql.join(TARGETS.map((target) => sql`${target}::uuid`), sql`,`)}]::uuid[]`;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function sampleDrain(companyId: string) {
    return withFence(companyId, async (tx) => {
      const rows = await tx.execute<{ sample: number }>(sql`
        select paperclip_fence.sample_cutover_drain(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}
        ) as sample
      `);
      return rows[0]?.sample;
    });
  }

  async function enforceCutover(companyId: string) {
    const p = await pins();
    return withFence(companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion},
          ${p.writerInventoryDigest},
          ${p.queuePolicyDigest},
          'test'
        )
      `);
    });
  }

  async function recordNegativeCheck(companyId: string) {
    return withFence(companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.record_cutover_negative_check(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        )
      `);
    });
  }

  async function runCutover(companyId: string) {
    const p = await pins();
    await withFence(companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.begin_cutover(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion},
          ${p.writerInventoryDigest},
          ${p.queuePolicyDigest},
          'test'
        )
      `);
    });
    expect(await sampleDrain(companyId)).toBe(1);
    await sleep(5_100);
    await withFence(companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.sample_cutover_drain(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}
        )
      `);
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(
          ${companyId}::uuid,
          ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion},
          ${p.writerInventoryDigest},
          ${p.queuePolicyDigest},
          'test'
        )
      `);
    });
    await recordNegativeCheck(companyId);
  }

  async function resetFixture() {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(activityLog);
    await adminDb.delete(agentSessionResetRequestTombstones);
    await adminDb.delete(agentSessionResetRequests);
    await adminDb.delete(agentSessionFenceCutovers);
    await adminDb.delete(applicationInstances);
    await adminDb.execute(sql`update heartbeat_runs set retry_of_run_id = null`);
    await adminDb.delete(heartbeatRuns);
    await adminDb.delete(agentWakeupRequests);
    await adminDb.delete(agentTaskSessions);
    await adminDb.delete(agentRuntimeState);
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
    await adminDb.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "succeeded",
      sessionResetEpoch: epoch,
    });
    await adminDb.insert(applicationInstances).values({
      instanceId: `test-${randomUUID()}`,
      buildCommit: "test-build",
      fenceSupport: true,
      lastSeenAt: new Date(),
    });
    await runCutover(companyId);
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
      .rejects.toMatchObject({ cause: { code: "PC001" } });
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

  it("enforces the plan §4.9.2a queue ACL split as non-superuser paperclip_app under an enforced fence", async () => {
    const runId = randomUUID();
    const wakeId = randomUUID();
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        insert into agent_wakeup_requests (id, company_id, agent_id, source, status)
        values (${wakeId}::uuid, ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          'acl-split-test', 'queued')
      `);
      await tx.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, wakeup_request_id)
        values (${runId}::uuid, ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          'queued', ${wakeId}::uuid)
      `);
    });

    const tablePrivileges = await adminDb.execute<{
      table_name: string;
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
    }>(sql`
      select t.table_name,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'SELECT') as can_select,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'INSERT') as can_insert,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'UPDATE') as can_update,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'DELETE') as can_delete,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'TRUNCATE') as can_truncate
      from (values ('heartbeat_runs'), ('agent_wakeup_requests')) as t(table_name)
      order by t.table_name
    `);
    expect(tablePrivileges).toEqual([
      { table_name: "agent_wakeup_requests", can_select: true, can_insert: false, can_update: false, can_delete: false, can_truncate: false },
      { table_name: "heartbeat_runs", can_select: true, can_insert: false, can_update: false, can_delete: false, can_truncate: false },
    ]);

    const columnPrivileges = await adminDb.execute<{
      table_name: string;
      column_name: string;
      is_admission: boolean;
      can_update: boolean;
    }>(sql`
      select p.table_name, c.column_name,
        (c.column_name = any(p.admission_columns)) as is_admission,
        has_column_privilege('paperclip_app', format('public.%I', p.table_name), c.column_name, 'UPDATE') as can_update
      from paperclip_fence.queue_transition_policy p
      join information_schema.columns c
        on c.table_schema = 'public' and c.table_name = p.table_name
      order by p.table_name, c.column_name
    `);
    expect(columnPrivileges.length).toBeGreaterThan(0);
    for (const row of columnPrivileges) {
      expect(row.can_update, `${row.table_name}.${row.column_name}`).toBe(!row.is_admission);
    }

    const finalizerPrivileges = await adminDb.execute<{ run_finalizer: boolean; wakeup_finalizer: boolean }>(sql`
      select
        has_function_privilege('paperclip_app', 'public.finalize_run_status(uuid,uuid,uuid,text,text)', 'EXECUTE') as run_finalizer,
        has_function_privilege('paperclip_app', 'public.finalize_wakeup_request(uuid,uuid,uuid,text,text)', 'EXECUTE') as wakeup_finalizer
    `);
    expect(finalizerPrivileges[0]).toEqual({ run_finalizer: true, wakeup_finalizer: true });

    await expect(appDb.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      source: "acl-split-test",
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`delete from heartbeat_runs where id = ${runId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`delete from agent_wakeup_requests where id = ${wakeId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update heartbeat_runs set status = 'running' where id = ${runId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update heartbeat_runs set responsible_user_id = 'attacker' where id = ${runId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update heartbeat_runs set session_reset_epoch = 99 where id = ${runId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update agent_wakeup_requests set status = 'claimed' where id = ${wakeId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update agent_wakeup_requests set payload = '{"tampered":true}'::jsonb where id = ${wakeId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update agent_wakeup_requests set claimed_at = clock_timestamp() where id = ${wakeId}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });

    const benignRunUpdate = await appDb.execute<{ id: string; error: string | null }>(sql`
      update heartbeat_runs set error = 'benign-bookkeeping', updated_at = clock_timestamp()
      where id = ${runId} returning id, error
    `);
    expect(benignRunUpdate[0]).toMatchObject({ id: runId, error: "benign-bookkeeping" });
    const benignWakeUpdate = await appDb.execute<{ id: string; error: string | null }>(sql`
      update agent_wakeup_requests set error = 'benign-wake-bookkeeping', updated_at = clock_timestamp()
      where id = ${wakeId} returning id, error
    `);
    expect(benignWakeUpdate[0]).toMatchObject({ id: wakeId, error: "benign-wake-bookkeeping" });

    const selectedRuns = await appDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const selectedWakes = await appDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(selectedRuns).toHaveLength(1);
    expect(selectedWakes).toHaveLength(1);
    expect(selectedRuns[0]).toMatchObject({ status: "queued", error: "benign-bookkeeping" });
    expect(selectedWakes[0]).toMatchObject({ status: "queued", error: "benign-wake-bookkeeping" });

    const finalizedRun = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(${runId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'queued', 'succeeded') as finalized
    `);
    const finalizedWake = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'queued', 'completed') as finalized
    `);
    expect(finalizedRun[0]?.finalized).toBe(true);
    expect(finalizedWake[0]?.finalized).toBe(true);
    const [runAfter] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [wakeAfter] = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(runAfter).toMatchObject({ status: "succeeded", error: "benign-bookkeeping" });
    expect(wakeAfter).toMatchObject({ status: "completed", error: "benign-wake-bookkeeping" });

    await expect(appDb.execute(sql`
      select public.finalize_run_status(${runId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'succeeded', 'queued')
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });

    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.assert_fence_integrity(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid)
      `);
    });
  });

  it("applies 0378 on an already-enforced state without un-enforcing and restores the ACL split", async () => {
    const [cutoverBefore] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    const [agentBefore] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(cutoverBefore.state).toBe("enforced");
    expect(cutoverBefore.enforcedAt).not.toBeNull();
    expect(agentBefore.sessionWriteGuard).toBe("enforced");

    // Simulate the pre-0378 0376 ACL state: table-level queue DML for paperclip_app.
    await adminDb.execute(sql`revoke all on public.heartbeat_runs, public.agent_wakeup_requests from paperclip_app`);
    await adminDb.execute(sql`grant select, insert, update, delete on public.heartbeat_runs to paperclip_app`);
    await adminDb.execute(sql`grant select, insert, update, delete on public.agent_wakeup_requests to paperclip_app`);
    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.assert_fence_integrity(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid)
      `);
    })).rejects.toMatchObject({ cause: { code: "PC002" } });

    const migrationSql = readFileSync(
      new URL("../../../packages/db/src/migrations/0378_queue_acl_split.sql", import.meta.url),
      "utf8",
    );
    const statements = migrationSql
      .split(/-->\s*statement-breakpoint/)
      .map((statement) => statement.trim())
      .filter((statement) => statement.replace(/--.*$/gm, "").trim().length > 0);
    for (const statement of statements) {
      await adminDb.execute(sql.raw(statement));
    }

    const [cutoverAfter] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    const [agentAfter] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(cutoverAfter).toMatchObject({
      state: "enforced",
      enforcedAt: cutoverBefore.enforcedAt,
      policyVersion: cutoverBefore.policyVersion,
      writerInventoryDigest: cutoverBefore.writerInventoryDigest,
      queuePolicyDigest: cutoverBefore.queuePolicyDigest,
    });
    expect(agentAfter).toMatchObject({
      sessionWriteGuard: "enforced",
      sessionResetEpoch: agentBefore.sessionResetEpoch,
    });

    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.assert_fence_integrity(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid)
      `);
    });
    await recordNegativeCheck(fixture.companyId);
    const probeRows = await adminDb.execute<{ passed: boolean; probe_key: string }>(sql`
      select probe_key, passed from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
      order by probe_key
    `);
    expect(probeRows).toHaveLength(11);
    expect(probeRows.filter((row) => !row.passed)).toEqual([]);

    const privileges = await adminDb.execute<{
      table_name: string;
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(sql`
      select t.table_name,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'SELECT') as can_select,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'INSERT') as can_insert,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'UPDATE') as can_update,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'DELETE') as can_delete
      from (values ('heartbeat_runs'), ('agent_wakeup_requests')) as t(table_name)
      order by t.table_name
    `);
    expect(privileges).toEqual([
      { table_name: "agent_wakeup_requests", can_select: true, can_insert: false, can_update: false, can_delete: false },
      { table_name: "heartbeat_runs", can_select: true, can_insert: false, can_update: false, can_delete: false },
    ]);
    await expect(appDb.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "42501" } });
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

  it("C1-C3 fails closed without drain evidence, waits for an old transaction, and rejects an un-drained enforce", async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(agentSessionFenceCutovers);
    const p = await pins();

    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC002" } });
    const [stillObserve] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(stillObserve.sessionWriteGuard).toBe("observe");

    let releaseOld!: () => void;
    let signalOld!: () => void;
    const oldHeld = new Promise<void>((resolve) => { releaseOld = resolve; });
    const oldReady = new Promise<void>((resolve) => { signalOld = resolve; });
    const oldTransaction = adminDb.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      signalOld();
      await oldHeld;
    });
    await oldReady;

    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.begin_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    });
    const [draining] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(draining.state).toBe("draining");
    expect(draining.enforcedAt).toBeNull();

    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.sample_cutover_drain(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC002" } });

    releaseOld();
    await oldTransaction;
    expect(await sampleDrain(fixture.companyId)).toBe(1);
    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC002" } });

    await sleep(5_100);
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.sample_cutover_drain(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}
        )
      `);
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    });
    await recordNegativeCheck(fixture.companyId);
    const [enforced] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(enforced.state).toBe("enforced");
    const [agentAfter] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agentAfter.sessionWriteGuard).toBe("enforced");
  }, 25_000);

  it("C2 derives drain sample times from the database and rejects immediate or caller-supplied timestamps", async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(agentSessionFenceCutovers);
    const p = await pins();
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.begin_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    });

    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.sample_cutover_drain(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}, ${new Date(Date.now() + 60_000).toISOString()}::timestamptz
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "42883" } });

    const beforeRows = await adminDb.execute<{ now: string | Date }>(sql`select clock_timestamp() as now`);
    expect(await sampleDrain(fixture.companyId)).toBe(1);
    const [firstSample] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(firstSample.drainSample1At).toBeInstanceOf(Date);
    expect(firstSample.drainSample1At!.getTime()).toBeGreaterThanOrEqual(new Date(beforeRows[0]!.now).getTime() - 1_000);
    expect(firstSample.drainSample1At!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(firstSample.drainSample2At).toBeNull();

    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.sample_cutover_drain(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${targetArray}
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC002" } });
    const [stillFirst] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(stillFirst.drainSample2At).toBeNull();

    await sleep(5_100);
    expect(await sampleDrain(fixture.companyId)).toBe(2);
    const [secondSample] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(secondSample.drainSample2At).toBeInstanceOf(Date);
    expect(secondSample.drainSample2At!.getTime() - firstSample.drainSample1At!.getTime()).toBeGreaterThanOrEqual(5_000);
    expect(secondSample.drainSample2At!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  }, 25_000);

  it("C3 rechecks live-run and live-wake predicates under the four-table barrier and rolls back", async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(agentSessionFenceCutovers);
    const p = await pins();
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.begin_cutover(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test'
        )
      `);
    });
    expect(await sampleDrain(fixture.companyId)).toBe(1);
    await sleep(5_100);
    expect(await sampleDrain(fixture.companyId)).toBe(2);

    const runId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    });
    await expect(enforceCutover(fixture.companyId)).rejects.toMatchObject({
      cause: { code: "PC002", message: expect.stringContaining("precondition_live_or_queued_work") },
    });
    let [draining] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(draining.state).toBe("draining");
    expect(draining.enforcedAt).toBeNull();
    let [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionWriteGuard).toBe("observe");
    await adminDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));

    const wakeId = randomUUID();
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      source: "race-test",
      status: "queued",
    });
    await expect(enforceCutover(fixture.companyId)).rejects.toMatchObject({
      cause: { code: "PC002", message: expect.stringContaining("precondition_live_or_queued_work") },
    });
    [draining] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(draining.state).toBe("draining");
    expect(draining.enforcedAt).toBeNull();
    [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionWriteGuard).toBe("observe");
    await adminDb.delete(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));

    await enforceCutover(fixture.companyId);
    [draining] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(draining.state).toBe("enforced");
    expect(draining.enforcedAt).not.toBeNull();
    [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionWriteGuard).toBe("enforced");
  }, 25_000);

  it("C4 binds pass to a complete controlled probe set and rejects caller input or fixture bypass", async () => {
    const probeRows = await adminDb.execute<{
      probe_key: string;
      probe_version: string;
      passed: boolean;
      proof_digest: string;
      proof_detail: string;
      recorded_at: Date | string;
    }>(sql`
      select probe_key, probe_version, passed, proof_digest, proof_detail, recorded_at
      from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
      order by probe_key
    `);
    expect(probeRows.map((row) => `${row.probe_key}:${row.probe_version}:${row.passed}`)).toEqual([
      "finalizer_invalid:v2:true",
      "finalizer_valid:v2:true",
      "fk_referential_action:v2:true",
      "old_writer_queue:v2:true",
      "old_writer_runtime:v2:true",
      "old_writer_sessions:v2:true",
      "pool_pinning:v2:true",
      "positive_rollback:v2:true",
      "privilege_denial:v2:true",
      "privilege_escalation:v2:true",
      "trigger_transition_matrix:v2:true",
    ]);
    expect(probeRows.every((row) => /^[0-9a-f]{64}$/.test(row.proof_digest))).toBe(true);
    expect(probeRows.every((row) => row.proof_detail.length > 0)).toBe(true);
    const [cutover] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(cutover.lastNegativeCheckResult).toBe("pass");
    expect(cutover.lastNegativeCheckAt).not.toBeNull();

    await expect(withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.record_cutover_negative_check(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'pass'
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "42883" } });
    await expect(appDb.execute(sql`select * from paperclip_fence.cutover_probe_results`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`select * from paperclip_fence.cutover_probe_results`))
      .rejects.toMatchObject({ cause: { code: "42501" } });

    await adminDb.execute(sql`
      delete from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
    `);
    await adminDb.update(agentSessionFenceCutovers)
      .set({ lastNegativeCheckAt: new Date(), lastNegativeCheckResult: "pass" })
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");

    await adminDb.update(agentSessionFenceCutovers)
      .set({ lastNegativeCheckResult: "pass" })
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    const [currentCutover] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.execute(sql`
      insert into paperclip_fence.cutover_probe_results
        (company_id, agent_id, probe_key, probe_version, passed, proof_digest, proof_detail, recorded_at)
      select ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
        probe_key, probe_version, true, repeat('0', 64), 'incomplete', ${currentCutover.lastNegativeCheckAt!.toISOString()}::timestamptz
      from paperclip_fence.cutover_probe_policy
      where probe_key <> 'pool_pinning'
    `);
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");

    await adminDb.execute(sql`
      delete from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
    `);
    for (const row of probeRows) {
      await adminDb.execute(sql`
        insert into paperclip_fence.cutover_probe_results
          (company_id, agent_id, probe_key, probe_version, passed, proof_digest, proof_detail, recorded_at)
        values (
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${row.probe_key}, ${row.probe_version}, ${row.passed}, ${row.proof_digest},
          ${row.proof_detail}, ${row.recorded_at}::timestamptz
        )
      `);
      await adminDb.execute(sql`
        update paperclip_fence.cutover_probe_results
        set passed = false
        where company_id = ${fixture.companyId}::uuid
          and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
          and probe_key = ${row.probe_key}
      `);
      await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
      await adminDb.execute(sql`
        delete from paperclip_fence.cutover_probe_results
        where company_id = ${fixture.companyId}::uuid
          and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
          and probe_key = ${row.probe_key}
      `);
      await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
      await adminDb.execute(sql`
        insert into paperclip_fence.cutover_probe_results
          (company_id, agent_id, probe_key, probe_version, passed, proof_digest, proof_detail, recorded_at)
        values (
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${row.probe_key}, ${row.probe_version}, ${row.passed}, ${row.proof_digest},
          ${row.proof_detail}, ${row.recorded_at}::timestamptz
        )
      `);
    }
    await adminDb.execute(sql`
      update paperclip_fence.cutover_probe_results
      set proof_digest = repeat('0', 64)
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        and probe_key = 'positive_rollback'
    `);
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
    await adminDb.execute(sql`
      update paperclip_fence.cutover_probe_results
      set proof_digest = ${probeRows.find((row) => row.probe_key === "positive_rollback")!.proof_digest}
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        and probe_key = 'positive_rollback'
    `);
  });

  it("C4 real record path fails closed without a pinned capability and leaves no probe side effects", async () => {
    await expect(fencedDb.execute(sql`
      select paperclip_fence.record_cutover_negative_check(
        ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
      )
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });

    await expect(fencedDb.transaction(async (tx) => {
      await tx.execute(sql`
        select set_config(
          'paperclip.agent_session_fence',
          ${`${fixture.companyId}:${GUARDED_SESSION_RESET_AGENT_ID}:${randomUUID()}`},
          true
        )
      `);
      await tx.execute(sql`
        select paperclip_fence.record_cutover_negative_check(
          ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC001" } });

    await recordNegativeCheck(fixture.companyId);
    const probeRows = await adminDb.execute<{ passed: boolean; probe_key?: string; proof_detail?: string }>(sql`
      select passed, probe_key, proof_detail from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
    `);
    expect(probeRows).toHaveLength(11);
    expect(probeRows.filter((row) => !row.passed).map((row) => `${row.probe_key}:${row.proof_detail}`)).toEqual([]);
    expect(await adminDb.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, fixture.companyId),
      eq(heartbeatRuns.agentId, GUARDED_SESSION_RESET_AGENT_ID),
      inArray(heartbeatRuns.status, ["queued", "running"]),
    ))).toHaveLength(0);
    expect(await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, GUARDED_SESSION_RESET_AGENT_ID))).toHaveLength(0);
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID))).toHaveLength(10);
    const [runtime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(runtime.sessionId).toBe(fixture.runtimeSessionId);
    expect(runtime.lastError).toBe("raw error must not be read");
  });

  it("C4 record path records fail and leaves S1 uncallable when a required probe fails", async () => {
    await adminDb.execute(sql`
      update issues set status = 'in_progress'
      where company_id = ${fixture.companyId}::uuid
    `);
    await recordNegativeCheck(fixture.companyId);
    const probeRows = await adminDb.execute<{ probe_key: string; passed: boolean }>(sql`
      select probe_key, passed from paperclip_fence.cutover_probe_results
      where company_id = ${fixture.companyId}::uuid
        and agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}::uuid
      order by probe_key
    `);
    expect(probeRows).toHaveLength(11);
    expect(probeRows.filter((row) => !row.passed).map((row) => row.probe_key))
      .toEqual(["fk_referential_action"]);
    const [cutover] = await adminDb.select().from(agentSessionFenceCutovers)
      .where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(cutover.lastNegativeCheckResult).toBe("fail");
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
    const sessions = await adminDb.select().from(agentTaskSessions)
      .where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
  });

  it("rejects S1 with zero mutation on trigger, policy, schema, function, and ACL tamper", async () => {
    const request = inputForFixture(fixture);
    const expectZeroMutation = async () => {
      await resetAndExpectFailure(request, 409, "precondition_cutover_not_enforced");
      const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
      expect(sessions).toHaveLength(10);
      const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
      expect(agent.sessionResetEpoch).toBe(fixture.epoch);
      const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
      expect(audit).toHaveLength(0);
      const [runtime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, GUARDED_SESSION_RESET_AGENT_ID));
      expect(runtime.sessionId).toBe(fixture.runtimeSessionId);
    };

    await adminDb.execute(sql`drop trigger reject_protected_truncate on public.heartbeat_runs`);
    await expectZeroMutation();
    await adminDb.execute(sql`
      create trigger reject_protected_truncate before truncate on public.heartbeat_runs
      for each statement execute function paperclip_fence.reject_protected_truncate()
    `);

    await adminDb.execute(sql`create function public._fence_tamper_trigger() returns trigger language plpgsql as 'begin return new; end'`);
    await adminDb.execute(sql`drop trigger assert_agent_session_fence on public.agent_task_sessions`);
    await adminDb.execute(sql`
      create trigger assert_agent_session_fence before insert or update or delete on public.agent_task_sessions
      for each row execute function public._fence_tamper_trigger()
    `);
    await expectZeroMutation();
    await adminDb.execute(sql`drop trigger assert_agent_session_fence on public.agent_task_sessions`);
    await adminDb.execute(sql`
      create trigger assert_agent_session_fence before insert or update or delete on public.agent_task_sessions
      for each row execute function paperclip_fence.assert_agent_session_fence()
    `);
    await adminDb.execute(sql`drop function public._fence_tamper_trigger()`);

    await adminDb.execute(sql`insert into paperclip_fence.queue_transition_status_policy(table_name, status, is_terminal) values ('heartbeat_runs','drifted_status',false)`);
    await expectZeroMutation();
    await adminDb.execute(sql`delete from paperclip_fence.queue_transition_status_policy where table_name='heartbeat_runs' and status='drifted_status'`);

    await adminDb.execute(sql`alter table public.heartbeat_runs add column drift_unclassified text`);
    await expectZeroMutation();
    await adminDb.execute(sql`alter table public.heartbeat_runs drop column drift_unclassified`);

    await adminDb.execute(sql`grant truncate on public.agent_runtime_state to paperclip_app`);
    await expectZeroMutation();
    await expect(appDb.execute(sql`truncate table agent_runtime_state`))
      .rejects.toMatchObject({ cause: { code: "PC003" } });
    await adminDb.execute(sql`revoke truncate on public.agent_runtime_state from paperclip_app`);

    const [pinBefore] = await adminDb.execute<{ value: string }>(sql`
      select value from paperclip_fence.schema_pins
      where key = 'fn:paperclip_fence.queue_transition_is_safe(text,jsonb,jsonb)'
    `);
    await adminDb.execute(sql`update paperclip_fence.schema_pins set value = 'tampered' where key = 'fn:paperclip_fence.queue_transition_is_safe(text,jsonb,jsonb)'`);
    await expectZeroMutation();
    await adminDb.execute(sql`
      update paperclip_fence.schema_pins set value = ${pinBefore.value}
      where key = 'fn:paperclip_fence.queue_transition_is_safe(text,jsonb,jsonb)'
    `);
  });

  it("denies old writers for the enforced agent while benign queue updates and non-target session writes keep working", async () => {
    const otherAgentId = randomUUID();
    const otherRuntimeSession = `other-${randomUUID()}`;
    await adminDb.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "Other agent",
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
    });
    await adminDb.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: otherAgentId,
      status: "queued",
    });
    const [otherRun] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, otherAgentId));
    await expect(appDb.execute(sql`update heartbeat_runs set updated_at = now() where id = ${otherRun.id}`))
      .resolves.toBeDefined();
    await appDb.insert(agentTaskSessions).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: otherAgentId,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      taskKey: randomUUID(),
      sessionDisplayId: "other-session",
    });
    await appDb.insert(agentRuntimeState).values({
      agentId: otherAgentId,
      companyId: fixture.companyId,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      sessionId: otherRuntimeSession,
    });

    await expect(appDb.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      source: "test",
      status: "queued",
    })).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.insert(agentTaskSessions).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      taskKey: "MAR-826",
      sessionDisplayId: "alias-only",
    })).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.execute(sql`update agent_runtime_state set session_id = 'x' where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.execute(sql`update agent_task_sessions set session_display_id = 'x' where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.execute(sql`delete from agent_task_sessions where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.execute(sql`update heartbeat_runs set status = 'running' where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`delete from agent_task_sessions where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "PC001" } });

    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`update agent_task_sessions set session_display_id = session_display_id where agent_id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
      await tx.execute(sql`
        insert into agent_task_sessions (id, company_id, agent_id, adapter_type, task_key, session_display_id)
        values (${randomUUID()}::uuid, ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${GUARDED_SESSION_RESET_ADAPTER_TYPE}, 'alias-only-positive', 'ses_alias_positive')
      `);
      throw new Error("rollback-positive-probe");
    }).catch((error) => {
      expect(String(error)).toContain("rollback-positive-probe");
    });
    const [otherRuntime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, otherAgentId));
    expect(otherRuntime.sessionId).toBe(otherRuntimeSession);
  });

  it("blocks an old writer during enforcement and rejects it after commit", async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.delete(agentSessionFenceCutovers);
    const p = await pins();
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.begin_cutover(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test')
      `);
    });
    expect(await sampleDrain(fixture.companyId)).toBe(1);
    await sleep(5_100);
    expect(await sampleDrain(fixture.companyId)).toBe(2);

    let locked!: () => void;
    let proceed!: () => void;
    const lockedPromise = new Promise<void>((resolve) => { locked = resolve; });
    const proceedPromise = new Promise<void>((resolve) => { proceed = resolve; });
    const enforceTx = withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`lock table public.agent_task_sessions, public.agent_runtime_state, public.heartbeat_runs, public.agent_wakeup_requests in share row exclusive mode`);
      locked();
      await proceedPromise;
      await tx.execute(sql`
        select paperclip_fence.enforce_cutover(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${p.policyVersion}, ${p.writerInventoryDigest}, ${p.queuePolicyDigest}, 'test')
      `);
    });
    await lockedPromise;
    const oldWrite = appDb.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "queued",
    });
    let oldWriteSettled = false;
    void oldWrite.then(() => { oldWriteSettled = true; }, () => { oldWriteSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(oldWriteSettled).toBe(false);
    proceed();
    await enforceTx;
    await expect(oldWrite).rejects.toMatchObject({ cause: { code: "42501" } });
    const runs = await adminDb.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.agentId, GUARDED_SESSION_RESET_AGENT_ID),
      eq(heartbeatRuns.status, "queued"),
    ));
    expect(runs).toHaveLength(0);
  });

  it("fails closed for unknown queue statuses in the transition predicate", async () => {
    const rows = await adminDb.execute<{ ok: boolean }>(sql`
      select paperclip_fence.queue_transition_is_safe(
        'heartbeat_runs',
        '{"status":"mystery_status","company_id":"c","agent_id":"a"}'::jsonb,
        '{"status":"mystery_status","company_id":"c","agent_id":"a"}'::jsonb
      ) as ok
    `);
    expect(rows[0]?.ok).toBe(false);
  });

  it("serializes concurrent identical requests, replays once, and keeps exactly one audit and epoch", async () => {
    const request = inputForFixture(fixture);
    const calls = [0, 1].map(() => service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    }));
    const settled = await Promise.allSettled(calls);
    const fulfilled = settled.filter((entry): entry is PromiseFulfilledResult<any> => entry.status === "fulfilled");
    expect(fulfilled).toHaveLength(2);
    expect(fulfilled[0].value).toEqual(fulfilled[1].value);
    const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
    expect(audit).toHaveLength(1);
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch + 1);
    const requests = await adminDb.select().from(agentSessionResetRequests);
    const tombstones = await adminDb.select().from(agentSessionResetRequestTombstones);
    expect(requests).toHaveLength(1);
    expect(tombstones).toHaveLength(1);
  });

  it("serializes concurrent different request ids so only one commits", async () => {
    const first = inputForFixture(fixture);
    const second = inputForFixture(fixture);
    const settled = await Promise.allSettled([first, second].map((request) => service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    })));
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
    expect(rejected).toHaveLength(1);
    const error = rejected[0].reason;
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(409);
    expect(["precondition_agent_state", "precondition_target_set"]).toContain(
      ((error as HttpError).details as Record<string, unknown>)?.code,
    );
    const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
    expect(audit).toHaveLength(1);
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch + 1);
  });

  it("rolls back all partial writes when the audit insert fails after sessions, runtime, and epoch writes", async () => {
    await adminDb.execute(sql`
      create function public._fail_reset_audit() returns trigger language plpgsql as $$
      begin
        if new.action = 'agent.runtime_session_reset_sessions' then
          raise exception 'injected audit failure' using errcode = 'P0001';
        end if;
        return new;
      end $$;
    `);
    await adminDb.execute(sql`
      create trigger _fail_reset_audit before insert on public.activity_log
      for each row execute function public._fail_reset_audit()
    `);
    try {
      await expect(service.resetSessions({
        agentId: GUARDED_SESSION_RESET_AGENT_ID,
        companyId: fixture.companyId,
        actorType: "user",
        actorId: "board-user",
        request: inputForFixture(fixture),
      })).rejects.toThrow();
    } finally {
      await adminDb.execute(sql`drop trigger _fail_reset_audit on public.activity_log`);
      await adminDb.execute(sql`drop function public._fail_reset_audit()`);
    }
    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
    const [runtime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(runtime.sessionId).toBe(fixture.runtimeSessionId);
    expect(runtime.lastError).toBe("raw error must not be read");
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch);
    expect(await adminDb.select().from(agentSessionResetRequests)).toHaveLength(0);
    expect(await adminDb.select().from(agentSessionResetRequestTombstones)).toHaveLength(0);
    expect(await adminDb.select().from(activityLog)).toHaveLength(0);
  });

  it("rejects partial target state with a fresh key and preserves post-reset sessions and unrelated agent state on replay", async () => {
    const otherAgentId = randomUUID();
    const otherSessionId = `other-${randomUUID()}`;
    await adminDb.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "Unrelated agent",
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
    });
    await adminDb.insert(agentRuntimeState).values({
      agentId: otherAgentId,
      companyId: fixture.companyId,
      adapterType: GUARDED_SESSION_RESET_ADAPTER_TYPE,
      sessionId: otherSessionId,
      lastError: "unrelated error",
      stateJson: { keep: true },
    });
    const request = inputForFixture(fixture);
    const first = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    const newSessionId = randomUUID();
    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`
        insert into agent_task_sessions (id, company_id, agent_id, adapter_type, task_key, session_display_id)
        values (${newSessionId}::uuid, ${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid,
          ${GUARDED_SESSION_RESET_ADAPTER_TYPE}, ${TARGETS[0]}, 'ses_post_reset')
      `);
    });
    const replay = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    expect(replay).toEqual(first);
    const postReset = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.id, newSessionId));
    expect(postReset).toHaveLength(1);
    const [otherRuntime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, otherAgentId));
    expect(otherRuntime.sessionId).toBe(otherSessionId);
    expect(otherRuntime.lastError).toBe("unrelated error");
    expect(otherRuntime.stateJson).toEqual({ keep: true });
    const [runtime] = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(runtime.stateJson).toEqual({ preserve: "me" });

    await withFence(fixture.companyId, async (tx) => {
      await tx.execute(sql`delete from agent_task_sessions where id = ${newSessionId}`);
    });
    const [agentBefore] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    const requestMissing = inputForFixture(fixture, { expectedSessionResetEpoch: agentBefore.sessionResetEpoch });
    await resetAndExpectFailure(requestMissing, 409, "precondition_target_set");
    const [agentAfter] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agentAfter.sessionResetEpoch).toBe(agentBefore.sessionResetEpoch);
  });

  it("replays near the expiry boundary and refuses at the boundary without mutation", async () => {
    const request = inputForFixture(fixture);
    const first = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    const near = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000 + 60_000);
    await adminDb.update(agentSessionResetRequests)
      .set({ committedAt: near })
      .where(eq(agentSessionResetRequests.requestId, request.requestId));
    await adminDb.update(agentSessionResetRequestTombstones)
      .set({ committedAt: near })
      .where(eq(agentSessionResetRequestTombstones.requestId, request.requestId));
    const replay = await service.resetSessions({
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      companyId: fixture.companyId,
      actorType: "user",
      actorId: "board-user",
      request,
    });
    expect(replay).toEqual(first);

    const expired = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await adminDb.update(agentSessionResetRequests)
      .set({ committedAt: expired })
      .where(eq(agentSessionResetRequests.requestId, request.requestId));
    await resetAndExpectFailure(request, 409, "idempotency_result_expired");
    const audit = await adminDb.select().from(activityLog).where(eq(activityLog.action, "agent.runtime_session_reset_sessions"));
    expect(audit).toHaveLength(1);
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch + 1);
  });

  it("minimizes runtime reads and never materializes raw last_error or state_json", async () => {
    const source = readFileSync(new URL("../services/heartbeat/guarded-session-reset.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\.select\(\)\s*\n?\s*\.from\(\s*agentRuntimeState/);
    expect(source).not.toContain("stateJson");
    expect(source).not.toMatch(/runtime\.lastError\b/);
    expect(source).toContain("lastErrorIsNull");
    expect(source).toMatch(/lastError\} is null/);
  });

  it("maps every cascading foreign-key action that can mutate a protected queue row", async () => {
    const rows = await adminDb.execute<{
      conname: string;
      referencing: string;
      referenced: string;
      confdeltype: string;
      confupdtype: string;
    }>(sql`
      select con.conname,
        rn.nspname || '.' || rc.relname as referencing,
        fn.nspname || '.' || fc.relname as referenced,
        con.confdeltype::text as confdeltype,
        con.confupdtype::text as confupdtype
      from pg_constraint con
      join pg_class rc on rc.oid = con.conrelid
      join pg_namespace rn on rn.oid = rc.relnamespace
      join pg_class fc on fc.oid = con.confrelid
      join pg_namespace fn on fn.oid = fc.relnamespace
      where con.contype = 'f'
        and rc.relname in ('heartbeat_runs', 'agent_wakeup_requests')
        and (con.confdeltype <> 'a' or con.confupdtype <> 'a')
      order by con.conname
    `);
    expect(rows.map((row) => `${row.conname}:${row.confdeltype}:${row.confupdtype}`)).toEqual([
      "heartbeat_runs_issue_id_issues_id_fk:n:a",
      "heartbeat_runs_retry_of_run_id_heartbeat_runs_id_fk:n:a",
    ]);
  });

  it("denies a parent issue SET NULL cascade into a protected queue row without a capability", async () => {
    const issueId = TARGETS[0];
    const runId = randomUUID();
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      status: "succeeded",
      issueId,
      scopeKind: "issue",
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await expect(appDb.execute(sql`delete from issues where id = ${issueId}`)
      .catch((error) => { throw error; })).rejects.toMatchObject({ cause: { code: expect.stringMatching(/^(PC001|42501)$/) } });
    const [run] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run.issueId).toBe(issueId);
    const [issue] = await adminDb.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toBeTruthy();
  });

  it("keeps privileged fence entry points closed to paperclip_app", async () => {
    await expect(appDb.execute(sql`set role paperclip_fenced`)).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`select paperclip_fence.issue_capability(${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid)`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`select * from paperclip_fence.agent_fence_capabilities`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`insert into agent_session_fence_cutovers(company_id, agent_id) values (${fixture.companyId}::uuid, ${GUARDED_SESSION_RESET_AGENT_ID}::uuid)`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("makes the wakeup finalizer terminal-only and idempotent", async () => {
    const wakeId = randomUUID();
    await adminDb.execute(sql`update agents set session_write_guard = 'observe' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: null }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId: fixture.companyId,
      agentId: GUARDED_SESSION_RESET_AGENT_ID,
      source: "test",
      status: "queued",
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${GUARDED_SESSION_RESET_AGENT_ID}`);
    await adminDb.update(agentSessionFenceCutovers).set({ enforcedAt: new Date() }).where(eq(agentSessionFenceCutovers.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    await expect(appDb.execute(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'queued', 'queued')
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
    const first = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'queued', 'completed') as finalized
    `);
    expect(first[0]?.finalized).toBe(true);
    const replay = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${fixture.companyId}::uuid,
        ${GUARDED_SESSION_RESET_AGENT_ID}::uuid, 'completed', 'completed') as finalized
    `);
    expect(replay[0]?.finalized).toBe(true);
    const [wake] = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(wake.status).toBe("completed");
  });

  it("ignores stale application instance heartbeats older than 60 seconds during version convergence", async () => {
    await adminDb.update(applicationInstances).set({ lastSeenAt: new Date(Date.now() - 61_000) });
    await adminDb.insert(applicationInstances).values({
      instanceId: `stale-old-${randomUUID()}`,
      buildCommit: "old-build-commit",
      fenceSupport: false,
      lastSeenAt: new Date(Date.now() - 120_000),
    });
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, GUARDED_SESSION_RESET_AGENT_ID));
    expect(agent.sessionResetEpoch).toBe(fixture.epoch);
  });

  it("rejects a fresh application instance that does not report fence support", async () => {
    await adminDb.update(applicationInstances).set({ fenceSupport: false });
    await resetAndExpectFailure(inputForFixture(fixture), 409, "precondition_cutover_not_enforced");
    const sessions = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, GUARDED_SESSION_RESET_AGENT_ID));
    expect(sessions).toHaveLength(10);
  });
});
