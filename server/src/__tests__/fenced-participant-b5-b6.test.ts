import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agentRuntimeState,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  applicationInstances,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  subscribeDatabaseWork,
  withDedicatedDbConnection,
  livenessDb,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  configureSharedFencedParticipantPool,
  createFencedParticipantAwareDb,
  createFencedParticipantPool,
  fencedTransaction,
  getFencedTransactionIdentity,
  resetSharedFencedParticipantPoolForTests,
} from "../services/fenced-participant-pool.js";
import {
  startApplicationInstanceHeartbeat,
  writeApplicationInstanceHeartbeat,
} from "../services/application-instance-heartbeat.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { deleteCompany } from "../services/company-deletion.js";
import { HttpError } from "../errors.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;

function urlWithCredentials(connectionString: string, username: string, password: string): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  return url.toString();
}

describePostgres("MAR-1667 B5/B6 fenced participant pool, heartbeat, and migration 0376", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let adminDb: ReturnType<typeof createDb>;
  let appDb: ReturnType<typeof createDb>;
  let fencedDb: ReturnType<typeof createDb>;
  let runtimeDb: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-fenced-participant-");
    adminDb = createDb(database.connectionString);
    const fencedPassword = randomUUID().replaceAll("-", "");
    const appPassword = randomUUID().replaceAll("-", "");
    await adminDb.execute(sql.raw(`alter role paperclip_fenced password '${fencedPassword}'`));
    await adminDb.execute(sql.raw(`alter role paperclip_app password '${appPassword}'`));
    fencedDb = createDb(urlWithCredentials(database.connectionString, "paperclip_fenced", fencedPassword));
    appDb = createDb(urlWithCredentials(database.connectionString, "paperclip_app", appPassword));
    configureSharedFencedParticipantPool(createFencedParticipantPool({ db: fencedDb }));
    runtimeDb = createFencedParticipantAwareDb(appDb);
  }, 30_000);

  afterEach(async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe'`);
    await adminDb.delete(agentTaskSessions);
    await adminDb.execute(sql`update heartbeat_runs set retry_of_run_id = null`);
    await adminDb.delete(heartbeatRunEvents);
    await adminDb.delete(heartbeatRuns);
    await adminDb.delete(agentWakeupRequests);
    await adminDb.delete(agentRuntimeState);
    await adminDb.delete(issues);
    await adminDb.delete(agents);
    await adminDb.delete(companies);
    await adminDb.delete(applicationInstances);
  });

  afterAll(async () => {
    await resetSharedFencedParticipantPoolForTests();
    await database?.cleanup();
  });

  async function seedAgent(options: { epoch?: number } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await adminDb.insert(companies).values({
      id: companyId,
      name: "Fence fixture",
      issuePrefix: `F${companyId.slice(0, 8).toUpperCase()}`,
    });
    await adminDb.insert(agents).values({
      id: agentId,
      companyId,
      name: "Alastor Moody",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
      sessionResetEpoch: options.epoch ?? 3,
    });
    return { companyId, agentId };
  }

  it("pins capability issuance and the protected write to the same fenced login, backend, and transaction", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    await adminDb.insert(issues).values({ id: issueId, companyId, title: "Task", identifier: `T-${issueId.slice(0, 4)}` });

    const result = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx, fence) => {
      const before = await getFencedTransactionIdentity(tx);
      const row = await tx.insert(agentTaskSessions).values({
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey: issueId,
        sessionDisplayId: "ses_pinned",
      }).returning().then((rows) => rows[0]!);
      const after = await getFencedTransactionIdentity(tx);
      return { before, after, row, fence };
    });

    expect(result.before.sessionUser).toBe("paperclip_fenced");
    expect(result.after.sessionUser).toBe("paperclip_fenced");
    expect(result.before.backendPid).toBe(result.after.backendPid);
    expect(result.before.xactId).toBe(result.after.xactId);
    expect(result.fence.nonce).toBeTruthy();
    expect(result.row.sessionDisplayId).toBe("ses_pinned");
  });

  it("auto-fences direct protected writes through the configured pool and denies old writers once enforced", async () => {
    const { companyId, agentId } = await seedAgent();
    const inserted = await runtimeDb.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_local",
      taskKey: randomUUID(),
      sessionDisplayId: "ses_wrapper",
    }).returning().then((rows) => rows[0]!);
    expect(inserted.sessionDisplayId).toBe("ses_wrapper");

    const updated = await runtimeDb.update(agentTaskSessions)
      .set({ sessionDisplayId: "ses_wrapper_2" })
      .where(eq(agentTaskSessions.id, inserted.id))
      .returning().then((rows) => rows[0]!);
    expect(updated.sessionDisplayId).toBe("ses_wrapper_2");

    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);
    await expect(appDb.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_local",
      taskKey: randomUUID(),
    })).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.update(agentTaskSessions)
      .set({ sessionDisplayId: "old-writer" })
      .where(eq(agentTaskSessions.id, inserted.id))).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.delete(agentTaskSessions).where(eq(agentTaskSessions.id, inserted.id)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });

    const viaFence = await runtimeDb.update(agentTaskSessions)
      .set({ sessionDisplayId: "ses_fenced_after_enforce" })
      .where(eq(agentTaskSessions.id, inserted.id))
      .returning().then((rows) => rows[0]!);
    expect(viaFence.sessionDisplayId).toBe("ses_fenced_after_enforce");

    // Multi-agent reads on protected tables stay on the general read path.
    const second = await seedAgent();
    await adminDb.insert(agentTaskSessions).values({
      companyId: second.companyId,
      agentId: second.agentId,
      adapterType: "opencode_local",
      taskKey: randomUUID(),
      sessionDisplayId: "ses_second",
    });
    const allSessions = await runtimeDb.select().from(agentTaskSessions);
    expect(allSessions.map((row) => row.sessionDisplayId).sort()).toEqual(["ses_fenced_after_enforce", "ses_second"]);
  });

  it("writes the B5 application_instances heartbeat with stable id/commit and fails without grants", async () => {
    const buildCommit = "a".repeat(40);
    let currentNow = new Date();
    const handle = startApplicationInstanceHeartbeat(appDb, {
      instanceId: "pod-test-0",
      buildCommit,
      intervalMs: 30,
      startedAt: currentNow,
      now: () => currentNow,
    });
    await handle.ready;
    const startedAt = await adminDb.select().from(applicationInstances).where(eq(applicationInstances.instanceId, "pod-test-0")).then((rows) => rows[0]!);
    expect(startedAt.buildCommit).toBe(buildCommit);
    expect(startedAt.fenceSupport).toBe(true);
    expect(startedAt.startedAt.toISOString()).toBe(currentNow.toISOString());

    currentNow = new Date(currentNow.getTime() + 15_000);
    await expect(handle.tick()).resolves.toBe(true);
    const refreshed = await adminDb.select().from(applicationInstances).where(eq(applicationInstances.instanceId, "pod-test-0")).then((rows) => rows[0]!);
    expect(refreshed.instanceId).toBe("pod-test-0");
    expect(refreshed.lastSeenAt.toISOString()).toBe(currentNow.toISOString());
    expect(refreshed.startedAt.toISOString()).toBe(startedAt.startedAt.toISOString());
    await handle.stop();

    await expect(writeApplicationInstanceHeartbeat(fencedDb, {
      instanceId: "no-grant",
      buildCommit,
      startedAt: new Date(),
    })).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(writeApplicationInstanceHeartbeat(appDb, {
      instanceId: "missing-commit",
      buildCommit: null,
      startedAt: new Date(),
    })).rejects.toThrow("application_instance_heartbeat_missing_build_commit");
  });

  it("grants application_instances only the heartbeat verbs and keeps fenced write grants least-privilege", async () => {
    const rows = await adminDb.execute<{
      role_name: string;
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
    }>(sql`
      select r.role_name,
        has_table_privilege(r.role_name, 'public.application_instances', 'SELECT') as can_select,
        has_table_privilege(r.role_name, 'public.application_instances', 'INSERT') as can_insert,
        has_table_privilege(r.role_name, 'public.application_instances', 'UPDATE') as can_update,
        has_table_privilege(r.role_name, 'public.application_instances', 'DELETE') as can_delete
      from (values ('paperclip_app'), ('paperclip_fenced')) as r(role_name)
      order by r.role_name
    `);
    const byRole = Object.fromEntries(rows.map((row) => [row.role_name, row]));
    expect(byRole.paperclip_app).toMatchObject({ can_select: true, can_insert: true, can_update: true, can_delete: false });
    expect(byRole.paperclip_fenced).toMatchObject({ can_select: true, can_insert: false, can_update: false, can_delete: false });
    const credentialTables = await adminDb.execute<{ table_name: string; can_select: boolean }>(sql`
      select t.table_name, has_table_privilege('paperclip_fenced', format('public.%I', t.table_name), 'SELECT') as can_select
      from (values
        ('account'),
        ('session'),
        ('user'),
        ('verification'),
        ('adapter_auth_sessions'),
        ('agent_api_keys'),
        ('agent_identity_keys'),
        ('board_api_keys'),
        ('mcp_oauth_tokens'),
        ('mcp_oauth_grants'),
        ('tool_oauth_states'),
        ('muse_credentials'),
        ('tool_mcp_gateway_tokens'),
        ('tool_gateway_sessions')
      ) as t(table_name)
    `);
    expect(credentialTables.every((row) => row.can_select === false)).toBe(true);
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "queued" });
    const { appendHeartbeatRunEvent } = await import("../services/heartbeat-run-events.js");
    const appended = await appendHeartbeatRunEvent(runtimeDb, {
      companyId, runId, agentId, eventType: "lifecycle", message: "sequence grant proof",
    });
    expect(appended?.row.id).toBeGreaterThan(0);
    await adminDb.delete(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    await adminDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  });

  it("skips stale-epoch session writes and runtime pointer updates under the fence", async () => {
    const { companyId, agentId } = await seedAgent({ epoch: 5 });
    const issueId = randomUUID();
    const staleRunId = randomUUID();
    await adminDb.insert(issues).values({ id: issueId, companyId, title: "Task", identifier: `T-${issueId.slice(0, 4)}` });
    await adminDb.insert(heartbeatRuns).values({
      id: staleRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      sessionResetEpoch: 4,
    });
    await adminDb.execute(sql`update heartbeat_runs set session_reset_epoch = 4 where id = ${staleRunId}`);
    await adminDb.insert(agentTaskSessions).values({
      companyId,
      agentId,
      adapterType: "opencode_local",
      taskKey: issueId,
      sessionDisplayId: "ses_existing",
    });
    await adminDb.insert(agentRuntimeState).values({
      companyId,
      agentId,
      adapterType: "opencode_local",
      sessionId: "runtime_existing",
    });

    const state = createHeartbeatRunState(runtimeDb);
    const staleWrite = await state.upsertTaskSession({
      companyId,
      agentId,
      adapterType: "opencode_local",
      taskKey: issueId,
      sessionParamsJson: null,
      sessionDisplayId: "ses_stale_overwrite",
      lastRunId: staleRunId,
      lastError: null,
    });
    expect(staleWrite).toBeNull();
    const stillExisting = await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId)).then((rows) => rows[0]!);
    expect(stillExisting.sessionDisplayId).toBe("ses_existing");

    const cleared = await state.clearTaskSessions(companyId, agentId, { taskKey: issueId, expectedRunId: staleRunId });
    expect(cleared).toBe(0);

    const freshRunId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({
      id: freshRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
    });
    const fresh = await adminDb.select({ epoch: heartbeatRuns.sessionResetEpoch }).from(heartbeatRuns).where(eq(heartbeatRuns.id, freshRunId)).then((rows) => rows[0]!);
    expect(Number(fresh.epoch)).toBe(5);
    const warmed = await state.upsertTaskSession({
      companyId,
      agentId,
      adapterType: "opencode_local",
      taskKey: issueId,
      sessionParamsJson: null,
      sessionDisplayId: "ses_fresh",
      lastRunId: freshRunId,
      lastError: null,
    });
    expect(warmed?.sessionDisplayId).toBe("ses_fresh");
  });

  it("allows only safe terminal finalization on paperclip_app and rejects admission transitions", async () => {
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);

    await expect(appDb.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });

    const finalized = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(${runId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'queued', 'succeeded') as finalized
    `);
    expect(finalized[0]?.finalized).toBe(true);
    const row = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0]!);
    expect(row.status).toBe("succeeded");

    await expect(appDb.execute(sql`
      select public.finalize_run_status(${runId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'succeeded', 'running')
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("runs normal admission and claim transactions on the configured fenced pool with epoch copy and stale-claim cancellation", async () => {
    const { companyId, agentId } = await seedAgent({ epoch: 3 });
    const issueId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queue task",
      identifier: `Q-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
      statusVersion: 1,
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);
    const queueDb = createFencedParticipantAwareDb(adminDb);
    const state = createHeartbeatRunState(queueDb);
    const deps = createHeartbeatQueueTestDependencies(queueDb);
    deps.getAgent.mockImplementation(async (id) => state.getAgent(id));
    deps.instanceSettings.getExperimental.mockResolvedValue({ enableCases: false, enableAgentChat: false } as never);
    deps.canStartNewExternalBotWork.mockResolvedValue(true);
    const queue = createHeartbeatQueue(queueDb, deps);

    const run = await queue.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: "board",
    });
    expect(run?.status).toBe("queued");
    expect(Number(run?.sessionResetEpoch)).toBe(3);

    const claimedRow = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)).then((rows) => rows[0]!);
    expect(claimedRow.status).toBe("running");
    expect(Number(claimedRow.sessionResetEpoch)).toBe(3);

    const staleRun = await fencedTransaction(queueDb, { companyId, agentId }, async (tx) => {
      const inserted = await tx.insert(heartbeatRuns).values({
        companyId,
        agentId,
        scopeKind: "issue",
        issueId,
        status: "queued",
        sessionResetEpoch: 2,
        contextSnapshot: { issueId },
      }).returning().then((rows) => rows[0]!);
      await tx.update(heartbeatRuns).set({ sessionResetEpoch: 2 }).where(eq(heartbeatRuns.id, inserted.id));
      return { ...inserted, sessionResetEpoch: 2 };
    });
    const staleClaim = await queue.claimQueuedRun(staleRun);
    expect(staleClaim).toBeNull();
    const afterStale = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, staleRun.id)).then((rows) => rows[0]!);
    expect(afterStale.status).toBe("cancelled");
    expect(afterStale.errorCode).toBe("stale_after_session_reset");
  });

  it("enforces capability lifecycle and old-writer privilege denial across queue and session tables", async () => {
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    const wakeId = randomUUID();
    const issueId = randomUUID();
    await adminDb.insert(issues).values({ id: issueId, companyId, title: "Fenced task", identifier: `F-${issueId.slice(0, 4)}` });
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      status: "queued",
    });
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "queued",
      wakeupRequestId: wakeId,
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);

    // An app-role writer that guesses the GUC and takes the advisory lock is denied.
    await expect(appDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('paperclip.agent_session_fence', ${`${companyId}:${agentId}:${randomUUID()}`}, true)`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${companyId}, 0))`);
      await tx.insert(agentTaskSessions).values({
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey: issueId,
      });
    })).rejects.toMatchObject({ cause: { code: "PC001" } });

    // Privilege probes: issuer, private schema/table, role escalation, queue admission columns.
    await expect(appDb.execute(sql`select paperclip_fence.issue_capability(${companyId}::uuid, ${agentId}::uuid)`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`select * from paperclip_fence.agent_fence_capabilities limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`set role paperclip_fenced`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.update(heartbeatRuns).set({ responsibleUserId: "attacker" }).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.update(agentWakeupRequests).set({ payload: { tampered: true } }).where(eq(agentWakeupRequests.id, wakeId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.delete(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(appDb.insert(heartbeatRuns).values({ companyId, agentId, status: "queued" }))
      .rejects.toMatchObject({ cause: { code: "PC001" } });
    // Benign bookkeeping UPDATE remains available on paperclip_app.
    const benign = await appDb.update(heartbeatRuns).set({ updatedAt: new Date() }).where(eq(heartbeatRuns.id, runId)).returning({ id: heartbeatRuns.id });
    expect(benign).toHaveLength(1);

    // A capability from transaction A is inert in transaction B even when its GUC is replayed.
    const committedNonce = await fencedDb.transaction(async (tx) => {
      await tx.execute(sql`select id from public.agents where id = ${agentId}::uuid and company_id = ${companyId}::uuid for update`);
      const rows = await tx.execute<{ nonce: string }>(sql`
        select paperclip_fence.issue_capability(${companyId}::uuid, ${agentId}::uuid) as nonce
      `);
      await tx.execute(sql`select set_config('paperclip.agent_session_fence', ${`${companyId}:${agentId}:${rows[0]!.nonce}`}, true)`);
      await tx.insert(agentTaskSessions).values({
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey: issueId,
        sessionDisplayId: "ses_tx_a",
      });
      return rows[0]!.nonce;
    });
    await expect(fencedDb.transaction(async (tx) => {
      await tx.execute(sql`select set_config('paperclip.agent_session_fence', ${`${companyId}:${agentId}:${committedNonce}`}, true)`);
      await tx.insert(agentTaskSessions).values({
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey: issueId,
        sessionDisplayId: "ses_tx_b_replay",
      });
    })).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("proves terminal finalizers are idempotent, reject non-terminal targets, and change only allowlisted bookkeeping", async () => {
    const { companyId, agentId } = await seedAgent();
    const runId = randomUUID();
    const wakeId = randomUUID();
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      status: "queued",
    });
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      wakeupRequestId: wakeId,
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);

    const first = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(${runId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'queued', 'failed') as finalized
    `);
    expect(first[0]?.finalized).toBe(true);
    const replay = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(${runId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'queued', 'failed') as finalized
    `);
    expect(replay[0]?.finalized).toBe(true);
    const wrongCompany = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_run_status(${runId}::uuid, ${randomUUID()}::uuid, ${agentId}::uuid, 'queued', 'failed') as finalized
    `);
    expect(wrongCompany[0]?.finalized).toBe(false);
    await expect(appDb.execute(sql`
      select public.finalize_run_status(${runId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'failed', 'running')
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });

    const wakeFinal = await appDb.execute<{ finalized: boolean }>(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'queued', 'completed') as finalized
    `);
    expect(wakeFinal[0]?.finalized).toBe(true);
    const wakeRow = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)).then((rows) => rows[0]!);
    expect(wakeRow.status).toBe("completed");
    await expect(appDb.execute(sql`
      select public.finalize_wakeup_request(${wakeId}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'completed', 'claimed')
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("keeps the production heartbeat and fenced pool wired into server startup and source inventory", async () => {
    const { readFileSync } = await import("node:fs");
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect(index).toContain("createFencedParticipantPool");
    expect(index).toContain("ensureFencedParticipantAwareDb");
    expect(index).toContain("startApplicationInstanceHeartbeat");
    const heartbeat = readFileSync(new URL("../services/application-instance-heartbeat.ts", import.meta.url), "utf8");
    expect(heartbeat).toContain("APPLICATION_INSTANCE_HEARTBEAT_MAX_INTERVAL_MS = 20_000");
    expect(heartbeat).toContain("FENCED_PARTICIPANT_SUPPORT");
  });

  it("runs agent purge deletes on the fenced pool and blocks company deletion while an agent fence is enforced", async () => {
    const { companyId, agentId } = await seedAgent({ epoch: 2 });
    await adminDb.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, agentId));
    const issueId = randomUUID();
    await adminDb.insert(issues).values({ id: issueId, companyId, title: "Purge task", identifier: `P-${issueId.slice(0, 4)}`, assigneeAgentId: agentId });
    await adminDb.insert(agentTaskSessions).values({
      companyId, agentId, adapterType: "opencode_local", taskKey: issueId, sessionDisplayId: "ses_purge",
    });
    await adminDb.insert(agentRuntimeState).values({
      companyId, agentId, adapterType: "opencode_local", sessionId: "runtime_purge",
    });
    await adminDb.insert(agentWakeupRequests).values({
      companyId, agentId, source: "automation", status: "completed",
    });
    await adminDb.insert(heartbeatRuns).values({
      companyId, agentId, status: "succeeded",
    });
    const lifecycleDb = createFencedParticipantAwareDb(adminDb);
    await createAgentLifecycle(lifecycleDb).purgeAgent(agentId);
    expect(await adminDb.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(0);

    const { companyId: enforcedCompanyId, agentId: enforcedAgentId } = await seedAgent();
    await adminDb.update(agents).set({ sessionWriteGuard: "enforced" }).where(eq(agents.id, enforcedAgentId));
    await expect(deleteCompany(lifecycleDb, enforcedCompanyId)).rejects.toMatchObject({
      status: 409,
      details: { code: "company_deletion_blocked_by_enforced_fence" },
    });
  });

  it("preserves database work-signal and dedicated/liveness client identity across the fenced wrapper", async () => {
    const unsubscribe = subscribeDatabaseWork(runtimeDb, "fenced.wrapper.identity", () => {});
    unsubscribe();
    const dedicated = await withDedicatedDbConnection(runtimeDb, (connection) =>
      connection.execute<{ one: number }>(sql`select 1 as one`));
    expect(dedicated[0]?.one).toBe(1);
    expect(livenessDb(runtimeDb)).toBe(livenessDb(appDb));
    const { createDeliveryWorkCoordinator } = await import("../services/delivery-work-coordinator.js");
    const coordinator = createDeliveryWorkCoordinator({ owner: runtimeDb, canRun: () => false, onError: () => {} });
    coordinator.register("fenced.wrapper.test", { retryMs: 60_000, run: async () => {}, hasPending: () => false });
    await coordinator.stop();
  });

  it("fails closed for protected writes inside a generic transaction and fences multi-agent tree wake cancellation per agent", async () => {
    const { companyId, agentId } = await seedAgent();
    const secondAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: secondAgentId,
      companyId,
      name: "Second fenced agent",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
    });
    const rootIssueId = randomUUID();
    await adminDb.insert(issues).values({
      id: rootIssueId, companyId, title: "Tree root", identifier: `R-${rootIssueId.slice(0, 4)}`,
    });
    await adminDb.insert(agentWakeupRequests).values([agentId, secondAgentId].map((ownerId) => ({
      id: randomUUID(),
      companyId,
      agentId: ownerId,
      source: "automation",
      status: "queued",
      payload: { issueId: rootIssueId },
    })));
    const runId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "queued" });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id = ${agentId}`);

    await expect(runtimeDb.transaction(async (tx) => {
      await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    })).rejects.toMatchObject({ cause: { code: "PC001" } });

    const cancelled = await issueTreeControlService(runtimeDb).cancelUnclaimedWakeupsForTree(companyId, rootIssueId, "tree paused");
    expect(cancelled.map((row) => row.agentId).sort()).toEqual([agentId, secondAgentId].sort());
    const remaining = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(remaining.every((row) => row.status === "cancelled")).toBe(true);
  });

  it("clears sessions after an execution configuration change through the fenced pool", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    await adminDb.insert(issues).values({ id: issueId, companyId, title: "Config task", identifier: `C-${issueId.slice(0, 4)}`, assigneeAgentId: agentId });
    await adminDb.insert(agentTaskSessions).values({
      companyId, agentId, adapterType: "opencode_local", taskKey: issueId, sessionDisplayId: "ses_config",
    });
    await adminDb.insert(agentRuntimeState).values({
      companyId, agentId, adapterType: "opencode_local", sessionId: "runtime_config",
    });
    const lifecycleDb = createFencedParticipantAwareDb(adminDb);
    await createAgentLifecycle(lifecycleDb).updateConfiguration(agentId, { adapterType: "codex_local" });
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(0);
    const runtime = await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)).then((rows) => rows[0]!);
    expect(runtime.sessionId).toBeNull();
  });
});
