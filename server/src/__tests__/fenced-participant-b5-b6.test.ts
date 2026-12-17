import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agentApiKeys,
  agentRuntimeState,
  agentSessionFenceCutovers,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  applicationInstances,
  chatConversations,
  chatEndpoints,
  companies,
  companySecretBindings,
  companySecrets,
  completionContracts,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issueQuestionResponseDeliveries,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  statusDecisionEffects,
  subscribeDatabaseWork,
  toolApplications,
  toolConnections,
  userCompanyPreferences,
  userSecretDeclarations,
  userSecretDefinitions,
  workAssessments,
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
  acquireAgentSessionFenceLocks,
  fencedTransaction,
  getFencedTransactionIdentity,
  getSharedFencedParticipantPool,
  resetSharedFencedParticipantPoolForTests,
  verifyAndConfigureSharedFencedParticipantPool,
} from "../services/fenced-participant-pool.js";
import {
  startApplicationInstanceHeartbeat,
  writeApplicationInstanceHeartbeat,
} from "../services/application-instance-heartbeat.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { createHeartbeatRunControl } from "../services/heartbeat/run-control.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { deleteCompany } from "../services/company-deletion.js";
import { HttpError } from "../errors.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { createPostgresWakeQueueAdapter } from "../modules/wake-queue/adapters/postgres.js";
import {
  fencedChatConnectionBinding,
  fencedRearmConnectionIntentDelivery,
  fencedWorkAssessmentLineage,
} from "../services/fenced-config-db.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { issueService } from "../services/issues.js";
import { commitNativeStatusDecision } from "../services/native-runtime/status-decision-committer.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION } from "../services/native-runtime/status-arbiter.js";
import { nativeSha256 } from "../services/native-runtime/canonical.js";
import { ensureNativeCompletionContract } from "../services/native-runtime/completion-contracts.js";
import { readNativePlanWait } from "../services/native-runtime/native-plan-wait.js";
import {
  readNativeBoardResponseWaitOrigin,
  readNativeBoardResponseWaitSource,
} from "../services/native-runtime/native-board-response-wait.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { buildQuestionResponseDeliveryEnvelope } from "../services/question-response-delivery.js";
import * as paperclipRunner from "../vendor/paperclip-runner/index.js";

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
    configureSharedFencedParticipantPool(createFencedParticipantPool({ db: fencedDb }), { verified: true });
    runtimeDb = createFencedParticipantAwareDb(appDb);
  }, 30_000);

  afterEach(async () => {
    await adminDb.execute(sql`update agents set session_write_guard = 'observe'`);
    await adminDb.delete(agentTaskSessions);
    await adminDb.execute(sql`update heartbeat_runs set retry_of_run_id = null`);
    await adminDb.delete(nativeRunFinalizations);
    await adminDb.delete(statusDecisionEffects);
    await adminDb.execute(sql`delete from public.status_decisions`);
    await adminDb.delete(workAssessments);
    await adminDb.delete(nativeRunResults);
    await adminDb.delete(completionContracts);
    await adminDb.delete(heartbeatRunEvents);
    await adminDb.execute(sql`delete from public.activity_log`);
    await adminDb.delete(heartbeatRuns);
    await adminDb.delete(agentWakeupRequests);
    await adminDb.delete(agentRuntimeState);
    await adminDb.execute(sql`delete from public.connection_intent_deliveries`);
    await adminDb.delete(issueQuestionResponseDeliveries);
    await adminDb.execute(sql`delete from public.issue_thread_interactions`);
    await adminDb.delete(chatConversations);
    await adminDb.delete(chatEndpoints);
    await adminDb.delete(toolConnections);
    await adminDb.delete(toolApplications);
    await adminDb.delete(issues);
    await adminDb.delete(agentApiKeys);
    await adminDb.delete(companySecretBindings);
    await adminDb.delete(userSecretDeclarations);
    await adminDb.delete(userSecretDefinitions);
    await adminDb.delete(companySecrets);
    await adminDb.delete(userCompanyPreferences);
    await adminDb.execute(sql`delete from public.budget_policies`);
    await adminDb.execute(sql`delete from public.budget_incidents`);
    await adminDb.execute(sql`delete from public.agent_config_revisions`);
    await adminDb.execute(sql`delete from public.resource_lifecycle_events`);
    await adminDb.execute(sql`delete from public.audit_log`).catch(() => undefined);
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
    const explicitReadChecks = await adminDb.execute<{ table_name: string; can_select: boolean }>(sql`
      select t.table_name, has_table_privilege('paperclip_fenced', format('public.%I', t.table_name), 'SELECT') as can_select
      from (values
        ('email_messages'),
        ('instance_settings'),
        ('tool_connections'),
        ('plugins'),
        ('mcp_event_subscriptions'),
        ('company_secrets'),
        ('agents'),
        ('issues'),
        ('heartbeat_runs'),
        ('budget_policies'),
        ('issue_comments')
      ) as t(table_name)
    `);
    const readByTable = Object.fromEntries(explicitReadChecks.map((row) => [row.table_name, row.can_select]));
    expect(readByTable).toMatchObject({
      email_messages: false,
      instance_settings: false,
      tool_connections: false,
      plugins: false,
      mcp_event_subscriptions: false,
      company_secrets: false,
      agents: true,
      issues: true,
      heartbeat_runs: true,
      budget_policies: true,
      issue_comments: true,
    });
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
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "42501" } });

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
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.update(heartbeatRuns).set({ responsibleUserId: "attacker" }).where(eq(heartbeatRuns.id, runId)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.update(agentWakeupRequests).set({ payload: { tampered: true } }).where(eq(agentWakeupRequests.id, wakeId)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.delete(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.insert(heartbeatRuns).values({ companyId, agentId, status: "queued" }))
      .rejects.toMatchObject({ cause: { code: "42501" } });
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
    })).rejects.toMatchObject({ cause: { code: "42501" } });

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

  it("runs S5 configuration updates under the fenced role with budget, secret metadata functions, lifecycle transitions and primary clearing", async () => {
    const { companyId, agentId } = await seedAgent();
    const secondAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: secondAgentId,
      companyId,
      name: "Second S5 agent",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
    });
    const secretId = randomUUID();
    await adminDb.insert(companySecrets).values({
      id: secretId,
      companyId,
      key: `s5_company_${secretId}`,
      name: `S5 company ${secretId}`,
      provider: "local_encrypted",
      status: "active",
      scope: "company",
      managedMode: "paperclip_managed",
    });
    const definitionId = randomUUID();
    await adminDb.insert(userSecretDefinitions).values({
      id: definitionId,
      companyId,
      key: `S5_USER_${definitionId}`,
      name: "S5 user secret",
      provider: "local_encrypted",
      status: "active",
      managedMode: "paperclip_managed",
    });
    await adminDb.insert(userCompanyPreferences).values({
      companyId,
      userId: "board-user-s5",
      primaryAgentId: agentId,
      primaryAgentInitialized: true,
    });
    await adminDb.insert(agentApiKeys).values({
      companyId,
      agentId,
      name: "s5-key",
      keyHash: `hash-${randomUUID()}`,
    });

    const lifecycle = createAgentLifecycle(runtimeDb);
    const updated = await lifecycle.updateConfiguration(agentId, {
      budgetMonthlyCents: 2500,
      adapterConfig: {
        env: {
          S5_COMPANY_REF: { type: "secret_ref", secretId },
          S5_USER_REF: { type: "user_secret_ref", key: `S5_USER_${definitionId}` },
        },
      },
    }, { createdByUserId: "board-user-s5", recordRevision: true });
    expect(updated?.budgetMonthlyCents).toBe(2500);
    const [agentRow] = await adminDb.select().from(agents).where(eq(agents.id, agentId));
    expect(agentRow.budgetMonthlyCents).toBe(2500);
    const policies = await adminDb.execute<{ amount: number }>(sql`
      select amount from public.budget_policies
      where company_id = ${companyId}::uuid and scope_type = 'agent' and scope_id = ${agentId}::uuid
    `);
    expect(policies).toHaveLength(1);
    expect(Number(policies[0]!.amount)).toBe(2500);
    const bindings = await adminDb.select().from(companySecretBindings)
      .where(and(eq(companySecretBindings.companyId, companyId), eq(companySecretBindings.targetId, agentId)));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.secretId).toBe(secretId);
    const declarations = await adminDb.select().from(userSecretDeclarations)
      .where(and(eq(userSecretDeclarations.companyId, companyId), eq(userSecretDeclarations.targetId, agentId)));
    expect(declarations).toHaveLength(1);
    expect(declarations[0]!.userSecretDefinitionId).toBe(definitionId);

    await lifecycle.updateConfiguration(agentId, {
      adapterType: "hermes_gateway",
      adapterConfig: { apiKey: "s5-test-plaintext-value" },
    });
    const managed = await adminDb.execute<{ id: string }>(sql`
      select id from public.company_secrets
      where company_id = ${companyId}::uuid and name like 'hermes_gateway.apikey.%'
    `);
    expect(managed).toHaveLength(1);
    const versions = await adminDb.execute<{ version: number; status: string }>(sql`
      select version, status from public.company_secret_versions
      where secret_id = ${managed[0]!.id}::uuid
    `);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ version: 1, status: "current" });
    const [managedAgent] = await adminDb.select().from(agents).where(eq(agents.id, agentId));
    expect((managedAgent?.adapterConfig as Record<string, unknown>).apiKey).toMatchObject({
      type: "secret_ref", secretId: managed[0]!.id,
    });

    await lifecycle.updateAndTransition(agentId, "terminate", { name: "Terminated via S5" });
    const [terminated] = await adminDb.select().from(agents).where(eq(agents.id, agentId));
    expect(terminated?.lifecycleState).toBe("terminating");
    expect(terminated?.name).toBe("Terminated via S5");
    const [pref] = await adminDb.select().from(userCompanyPreferences)
      .where(and(eq(userCompanyPreferences.companyId, companyId), eq(userCompanyPreferences.userId, "board-user-s5")));
    expect(pref?.primaryAgentId).toBeNull();
    const keys = await adminDb.select().from(agentApiKeys).where(eq(agentApiKeys.agentId, agentId));
    expect(keys[0]?.revokedAt).not.toBeNull();
    const lifecycleEvents = await adminDb.execute<{ action: string }>(sql`
      select action from public.resource_lifecycle_events
      where company_id = ${companyId}::uuid and resource_id = ${agentId}::uuid and resource_type = 'agent'
    `);
    expect(lifecycleEvents.map((row) => row.action)).toContain("terminate");

    const pausedAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: pausedAgentId,
      companyId,
      name: "Paused S5 agent",
      adapterType: "opencode_local",
      status: "paused",
      lifecycleState: "paused",
      lifecycleVersion: 2,
    });
    await lifecycle.updateAndTransition(pausedAgentId, "resume", { name: "Resumed via S5" });
    const [resumed] = await adminDb.select().from(agents).where(eq(agents.id, pausedAgentId));
    expect(resumed?.lifecycleState).toBe("resuming");

    const terminatedAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: terminatedAgentId,
      companyId,
      name: "Already terminated",
      adapterType: "opencode_local",
      status: "terminated",
      lifecycleState: "terminated",
      lifecycleVersion: 4,
    });
    await adminDb.insert(userCompanyPreferences).values({
      companyId,
      userId: "board-user-s5-terminated",
      primaryAgentId: terminatedAgentId,
      primaryAgentInitialized: true,
    });
    await lifecycle.updateConfiguration(terminatedAgentId, { name: "Renamed terminated" });
    const [renamedTerminated] = await adminDb.select().from(agents).where(eq(agents.id, terminatedAgentId));
    expect(renamedTerminated?.name).toBe("Renamed terminated");
    const [terminatedPref] = await adminDb.select().from(userCompanyPreferences)
      .where(and(eq(userCompanyPreferences.companyId, companyId), eq(userCompanyPreferences.userId, "board-user-s5-terminated")));
    expect(terminatedPref?.primaryAgentId).toBeNull();
  });

  it("denies direct fenced access to secret tables and unscoped agent columns/rows while allowing only constrained operations", async () => {
    const { companyId, agentId } = await seedAgent();
    const second = await seedAgent();
    const otherAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Other agent same company",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
    });
    const secretId = randomUUID();
    await adminDb.insert(companySecrets).values({
      id: secretId,
      companyId,
      key: `neg_company_${secretId}`,
      name: `Neg company ${secretId}`,
      provider: "local_encrypted",
      status: "active",
      scope: "company",
      managedMode: "paperclip_managed",
    });
    const otherSecretId = randomUUID();
    await adminDb.insert(companySecrets).values({
      id: otherSecretId,
      companyId: second.companyId,
      key: `neg_other_${otherSecretId}`,
      name: `Neg other ${otherSecretId}`,
      provider: "local_encrypted",
      status: "active",
      scope: "company",
      managedMode: "paperclip_managed",
    });
    await adminDb.insert(agentApiKeys).values({
      companyId,
      agentId,
      name: "neg-key",
      keyHash: `hash-${randomUUID()}`,
    });

    const privileges = await adminDb.execute<Record<string, boolean>>(sql`
      select
        has_table_privilege('paperclip_fenced', 'public.company_secrets', 'SELECT') as cs_select,
        has_table_privilege('paperclip_fenced', 'public.company_secrets', 'INSERT') as cs_insert,
        has_table_privilege('paperclip_fenced', 'public.company_secrets', 'UPDATE') as cs_update,
        has_table_privilege('paperclip_fenced', 'public.company_secrets', 'DELETE') as cs_delete,
        has_table_privilege('paperclip_fenced', 'public.company_secret_versions', 'SELECT') as csv_select,
        has_table_privilege('paperclip_fenced', 'public.company_secret_bindings', 'SELECT') as csb_select,
        has_table_privilege('paperclip_fenced', 'public.company_secret_bindings', 'INSERT') as csb_insert,
        has_table_privilege('paperclip_fenced', 'public.user_secret_definitions', 'SELECT') as usd_select,
        has_table_privilege('paperclip_fenced', 'public.user_secret_declarations', 'INSERT') as usdcl_insert,
        has_table_privilege('paperclip_fenced', 'public.secret_access_events', 'INSERT') as sae_insert,
        has_table_privilege('paperclip_fenced', 'public.agent_api_keys', 'SELECT') as aak_select,
        has_table_privilege('paperclip_fenced', 'public.agent_api_keys', 'UPDATE') as aak_update
    `);
    expect(Object.values(privileges[0]!).every((value) => value === false)).toBe(true);

    await expect(fencedDb.execute(sql`select * from public.company_secret_versions limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`select * from public.company_secrets limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`
      insert into public.company_secret_bindings (company_id, secret_id, target_type, target_id, config_path)
      values (${companyId}::uuid, ${secretId}::uuid, 'agent', ${agentId}::text, 'env.EVIL')
    `)).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`
      insert into public.user_secret_declarations (
        company_id, user_secret_definition_id, target_type, target_id, config_path, env_key
      ) values (${companyId}::uuid, ${randomUUID()}::uuid, 'agent', ${agentId}::text, 'env.EVIL', 'EVIL')
    `)).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`
      insert into public.secret_access_events (
        company_id, secret_id, version, provider, actor_type, consumer_type, consumer_id, outcome
      ) values (${companyId}::uuid, ${secretId}::uuid, 1, 'local_encrypted', 'system', 'agent', ${agentId}::text, 'success')
    `)).rejects.toMatchObject({ cause: { code: "42501" } });

    await expect(fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      await tx.update(agents).set({ spentMonthlyCents: 9 }).where(eq(agents.id, agentId));
    })).rejects.toMatchObject({ cause: { code: "42501" } });

    await expect(fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      await tx.update(agents).set({ name: "Cross-agent update" }).where(eq(agents.id, otherAgentId));
    })).rejects.toMatchObject({ cause: { code: "PC001" } });

    await expect(fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.fenced_replace_agent_secret_bindings(
          ${companyId}::uuid,
          ${otherAgentId}::uuid,
          true,
          '[]'::jsonb,
          ${JSON.stringify([{ secret_id: secretId, config_path: "env.EVIL" }])}::jsonb
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC001" } });

    const probes = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      const crossTenant = await tx.execute<{ metadata: unknown }>(sql`
        select paperclip_fence.fenced_company_secret_metadata(
          ${companyId}::uuid, ${agentId}::uuid, ${otherSecretId}::uuid
        ) as metadata
      `);
      return crossTenant[0]?.metadata ?? null;
    });
    expect(probes).toBeNull();
    await expect(fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      await tx.execute(sql`
        select paperclip_fence.fenced_company_secret_metadata(
          ${second.companyId}::uuid, ${agentId}::uuid, ${otherSecretId}::uuid
        )
      `);
    })).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("purges an agent atomically on the fenced role with protected rows, rollback on failure and conflict refusals", async () => {
    const lifecycle = createAgentLifecycle(runtimeDb);
    const { companyId, agentId } = await seedAgent({ epoch: 1 });
    await adminDb.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, agentId));
    const issueId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId, companyId, title: "Purge fenced task", identifier: `PF-${issueId.slice(0, 4)}`, assigneeAgentId: agentId,
    });
    const runId = randomUUID();
    await adminDb.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded" });
    await adminDb.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", status: "completed" });
    await adminDb.insert(agentTaskSessions).values({
      companyId, agentId, adapterType: "opencode_local", taskKey: issueId, sessionDisplayId: "ses_purge_fenced",
    });
    await adminDb.insert(agentRuntimeState).values({
      companyId, agentId, adapterType: "opencode_local", sessionId: "runtime_purge_fenced",
    });
    await adminDb.insert(heartbeatRunEvents).values({
      companyId, runId, agentId, seq: 1, eventType: "lifecycle", message: "purge",
    });
    await adminDb.insert(agentApiKeys).values({
      companyId, agentId, name: "purge-key", keyHash: `hash-${randomUUID()}`,
    });

    // Draining cutover refusal: protected rows survive.
    await adminDb.insert(agentSessionFenceCutovers).values({
      companyId, agentId, state: "draining",
    });
    await expect(lifecycle.purgeAgent(agentId)).rejects.toMatchObject({
      status: 409, details: { code: "agent_session_reset_in_progress" },
    });
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(1);
    await adminDb.delete(agentSessionFenceCutovers).where(and(
      eq(agentSessionFenceCutovers.companyId, companyId), eq(agentSessionFenceCutovers.agentId, agentId),
    ));

    // Retained case handoff refusal: protected rows survive.
    const caseId = randomUUID();
    const handoffId = randomUUID();
    await adminDb.execute(sql`
      insert into public.cases (
        id, company_id, case_number, identifier, case_type, title
      ) values (
        ${caseId}::uuid, ${companyId}::uuid, 1, ${`CASE-${caseId.slice(0, 6)}`}, 's6_test', 'Retained handoff case'
      )
    `);
    await adminDb.execute(sql`
      insert into public.case_handoffs (
        id, company_id, case_id, issue_id, version, from_agent_id,
        destination_kind, to_agent_id, phase, instructions, actor_type, actor_id,
        wakeup_request_id, idempotency_key, input_fingerprint, state
      ) values (
        ${handoffId}::uuid, ${companyId}::uuid, ${caseId}::uuid, ${issueId}::uuid,
        1, ${agentId}::uuid, 'done', NULL, 'awaiting_completion', 'retained handoff',
        'system', 'test', ${randomUUID()}::uuid, ${`handoff-${handoffId}`}, 'fingerprint', 'awaiting_completion'
      )
    `);
    await expect(lifecycle.purgeAgent(agentId)).rejects.toMatchObject({
      status: 409, details: { code: "agent_case_history_retained" },
    });
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(1);
    await adminDb.execute(sql`delete from public.case_handoffs where id = ${handoffId}::uuid`);
    await adminDb.execute(sql`delete from public.cases where id = ${caseId}::uuid`);

    // Retained decision accounting hold refusal: protected rows survive.
    const reservationId = randomUUID();
    await adminDb.execute(sql`
      insert into public.budget_reservations (
        id, company_id, agent_id, decision_invocation_id, amount_cents, state
      ) values (
        ${reservationId}::uuid, ${companyId}::uuid, ${agentId}::uuid, ${randomUUID()}::uuid, 10, 'held'
      )
    `);
    await expect(lifecycle.purgeAgent(agentId)).rejects.toMatchObject({
      status: 409, details: { code: "agent_decision_accounting_pending" },
    });
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(1);
    await adminDb.execute(sql`delete from public.budget_reservations where id = ${reservationId}::uuid`);

    // Failure after successful protected deletes rolls the whole purge back.
    await adminDb.execute(sql`
      create function public._fail_fenced_agent_delete() returns trigger language plpgsql as $$
      begin
        raise exception 'injected purge failure' using errcode = 'P0001';
      end $$;
      create trigger _fail_fenced_agent_delete before delete on public.agents
      for each row execute function public._fail_fenced_agent_delete();
    `);
    try {
      await expect(lifecycle.purgeAgent(agentId)).rejects.toThrow(/injected purge failure|Failed query/);
    } finally {
      await adminDb.execute(sql`
        drop trigger _fail_fenced_agent_delete on public.agents;
        drop function public._fail_fenced_agent_delete();
      `);
    }
    expect(await adminDb.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toHaveLength(1);
    expect(await adminDb.select().from(agentApiKeys).where(eq(agentApiKeys.agentId, agentId))).toHaveLength(1);

    // Successful atomic purge removes agent and all protected/ordinary rows.
    await lifecycle.purgeAgent(agentId);
    expect(await adminDb.select().from(agents).where(eq(agents.id, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentApiKeys).where(eq(agentApiKeys.agentId, agentId))).toHaveLength(0);
  });

  it("keeps the legacy superuser rollback path working with real agent state and still fails closed for non-superuser fallback", async () => {
    const { companyId, agentId } = await seedAgent({ epoch: 2 });
    await adminDb.update(agents).set({ lifecycleVersion: 7 }).where(eq(agents.id, agentId));
    const issueId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Legacy rollback task",
      identifier: `L-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
      statusVersion: 1,
    });

    const sharedPool = getSharedFencedParticipantPool();
    configureSharedFencedParticipantPool(null);
    try {
      await expect(fencedTransaction(runtimeDb, { companyId, agentId }, async () => "never"))
        .rejects.toMatchObject({ code: "fenced_pool_unconfigured" });

      const legacyDb = adminDb;
      const state = createHeartbeatRunState(legacyDb);
      const deps = createHeartbeatQueueTestDependencies(legacyDb);
      deps.getAgent.mockImplementation(async (id) => state.getAgent(id));
      deps.instanceSettings.getExperimental.mockResolvedValue({ enableCases: false, enableAgentChat: false } as never);
      deps.canStartNewExternalBotWork.mockResolvedValue(true);
      const queue = createHeartbeatQueue(legacyDb, deps);
      const run = await queue.enqueueWakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId },
        requestedByActorType: "user",
        requestedByActorId: "board",
      });
      expect(run?.status).toBe("queued");
      expect(Number(run?.sessionResetEpoch)).toBe(2);
    } finally {
      configureSharedFencedParticipantPool(sharedPool, { verified: true });
    }
  });

  it("re-checks the locked agent state after a concurrent writer races the fence acquisition", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Race task",
      identifier: `RC-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
      statusVersion: 1,
    });
    const state = createHeartbeatRunState(runtimeDb);
    const deps = createHeartbeatQueueTestDependencies(runtimeDb);
    deps.getAgent.mockImplementation(async (id) => state.getAgent(id));
    deps.instanceSettings.getExperimental.mockResolvedValue({ enableCases: false, enableAgentChat: false } as never);
    deps.canStartNewExternalBotWork.mockResolvedValue(true);
    const queue = createHeartbeatQueue(runtimeDb, deps);

    let releaseWriter!: () => void;
    const holdWriter = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let writerReady!: () => void;
    const ready = new Promise<void>((resolve) => { writerReady = resolve; });
    const writer = fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      const updated = await tx.update(agents).set({
        status: "terminated",
        lifecycleState: "terminated",
        lifecycleVersion: 2,
        updatedAt: new Date(),
      }).where(eq(agents.id, agentId)).returning({ id: agents.id });
      expect(updated).toHaveLength(1);
      writerReady();
      await holdWriter;
    });
    await ready;
    const pending = queue.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: "board",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    releaseWriter();
    await writer;
    await expect(pending).rejects.toMatchObject({
      status: 409,
      details: { reason: "agent_state_changed" },
    });
    expect(await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId))).toHaveLength(0);
    expect(await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toHaveLength(0);
  });

  it("does not hold an agent row lock that inverts accounting or issue-first lock order", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Lock order task",
      identifier: `LO-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
      statusVersion: 1,
    });
    let releaseFence!: () => void;
    const holdFence = new Promise<void>((resolve) => { releaseFence = resolve; });
    let fenceReady!: () => void;
    const ready = new Promise<void>((resolve) => { fenceReady = resolve; });
    const held = fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      await tx.insert(agentTaskSessions).values({
        companyId,
        agentId,
        adapterType: "opencode_local",
        taskKey: randomUUID(),
        sessionDisplayId: "ses_held_fence",
      });
      fenceReady();
      await holdFence;
    });
    await ready;
    const withTimeout = <T,>(promise: Promise<T>) => Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("lock_order_deadlock_timeout")), 2_000)),
    ]);
    try {
      // Company -> agent accounting/lifecycle lock order must not wait on the fence.
      await withTimeout(adminDb.transaction(async (tx) => {
        await tx.select({ id: companies.id }).from(companies)
          .where(eq(companies.id, companyId)).for("no key update");
        await tx.update(agents).set({ name: "Updated during fence" }).where(eq(agents.id, agentId));
      }));
      // Issue -> protected writer (FK key-share on agent) must not wait on the fence either.
      await withTimeout(adminDb.transaction(async (tx) => {
        await tx.select({ id: issues.id }).from(issues)
          .where(eq(issues.id, issueId)).for("update");
        await tx.insert(agentWakeupRequests).values({
          companyId,
          agentId,
          source: "automation",
          status: "cancelled",
          payload: { issueId },
        });
      }));
    } finally {
      releaseFence();
      await held;
    }
  });

  it("runs cross-agent scheduled-retry cancellation with the other agent capability under an active fence", async () => {
    const companyId = randomUUID();
    const oldAgentId = randomUUID();
    const newAgentId = randomUUID();
    const issueId = randomUUID();
    const wakeId = randomUUID();
    const oldRunId = randomUUID();
    await adminDb.insert(companies).values({
      id: companyId,
      name: "Reassign fixture",
      issuePrefix: `R${companyId.slice(0, 8).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    });
    await adminDb.insert(agents).values([
      {
        id: oldAgentId, companyId, name: "Old assignee", adapterType: "opencode_local",
        status: "idle", lifecycleState: "ready", lifecycleVersion: 1, sessionResetEpoch: 1,
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      },
      {
        id: newAgentId, companyId, name: "New assignee", adapterType: "opencode_local",
        status: "idle", lifecycleState: "ready", lifecycleVersion: 1, sessionResetEpoch: 1,
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      },
    ]);
    await adminDb.insert(issues).values({
      id: issueId, companyId, title: "Reassigned task", identifier: `RA-${issueId.slice(0, 4)}`,
      status: "in_progress", assigneeAgentId: newAgentId, responsibleUserId: "board-user", statusVersion: 1,
    });
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId: oldAgentId, source: "automation", status: "scheduled_retry",
      payload: { issueId },
    });
    await adminDb.insert(heartbeatRuns).values({
      id: oldRunId, companyId, agentId: oldAgentId, scopeKind: "issue", issueId,
      status: "scheduled_retry", wakeupRequestId: wakeId, contextSnapshot: { issueId },
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id in (${oldAgentId}, ${newAgentId})`);
    const queueDb = createFencedParticipantAwareDb(adminDb);
    const state = createHeartbeatRunState(queueDb);
    const deps = createHeartbeatQueueTestDependencies(queueDb);
    deps.getAgent.mockImplementation(async (id) => state.getAgent(id));
    deps.instanceSettings.getExperimental.mockResolvedValue({ enableCases: false, enableAgentChat: false } as never);
    deps.canStartNewExternalBotWork.mockResolvedValue(true);
    const queue = createHeartbeatQueue(queueDb, deps);

    const admitted = await queue.enqueueWakeup(newAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: "board",
    });
    expect(admitted?.agentId).toBe(newAgentId);
    const [oldRun] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, oldRunId));
    expect(oldRun.status).toBe("cancelled");
    expect(oldRun.errorCode).toBe("issue_reassigned");
    const [oldWake] = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(oldWake.status).toBe("cancelled");
    const [event] = await adminDb.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, oldRunId));
    expect(event?.agentId).toBe(oldAgentId);
  });

  it("does not expose a configured fenced pool that authenticates as the wrong role", async () => {
    const { companyId, agentId } = await seedAgent();
    const wrongPool = createFencedParticipantPool({ db: appDb });
    configureSharedFencedParticipantPool(wrongPool);
    expect(getSharedFencedParticipantPool()).toBeNull();
    await expect(verifyAndConfigureSharedFencedParticipantPool(wrongPool)).resolves.toBe(false);
    expect(getSharedFencedParticipantPool()).toBeNull();
    await expect(fencedTransaction(appDb, { companyId, agentId }, async () => "never"))
      .rejects.toMatchObject({ code: "fenced_pool_unconfigured" });
    await writeApplicationInstanceHeartbeat(appDb, {
      instanceId: "unverified-pool-heartbeat",
      buildCommit: "b".repeat(40),
      startedAt: new Date(),
      fenceSupport: true,
    });
    const [row] = await adminDb.select().from(applicationInstances)
      .where(eq(applicationInstances.instanceId, "unverified-pool-heartbeat"));
    expect(row?.fenceSupport).toBe(false);
    configureSharedFencedParticipantPool(createFencedParticipantPool({ db: fencedDb }), { verified: true });
  });

  it("runs verified fenced settings, blocker chat binding, and connection-intent helpers without direct table grants", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced live helper path",
      identifier: `FH-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: "board-user",
      conversationState: "active",
      statusVersion: 0,
    });
    await adminDb.insert(instanceSettings).values({
      singletonKey: "default",
      general: { censorUsernameInLogs: true },
      experimental: { enableAgentChat: true },
    }).onConflictDoUpdate({
      target: instanceSettings.singletonKey,
      set: {
        general: { censorUsernameInLogs: true },
        experimental: { enableAgentChat: true },
        updatedAt: new Date(),
      },
    });
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "failed",
      runtimeMode: "legacy",
      contextSnapshot: { issueId },
      finishedAt: new Date(),
    });
    await adminDb.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      status: "active",
      fingerprint: `fenced-helper:${runId}`,
      evidence: { runId },
      nextAction: "Inspect the failed execution.",
    });
    const [interaction] = await adminDb.insert(issueThreadInteractions).values({
      companyId,
      issueId,
      kind: "connection_intent",
      status: "accepted",
      payload: { version: 1, serviceSlug: "sentry", serviceName: "Sentry", phase: "requested" },
    }).returning();
    const now = new Date();
    await adminDb.execute(sql`
      insert into public.connection_intent_deliveries (interaction_id, company_id, delivered_at, next_attempt_at)
      values (${interaction!.id}::uuid, ${companyId}::uuid, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
    `);

    const helperApplicationId = randomUUID();
    const helperConnectionId = randomUUID();
    await adminDb.insert(toolApplications).values({
      id: helperApplicationId,
      companyId,
      applicationKey: `chat:slack:${helperConnectionId}`,
      name: "Fenced helper Slack",
      type: "chat",
      status: "active",
    });
    await adminDb.insert(toolConnections).values({
      id: helperConnectionId,
      companyId,
      applicationId: helperApplicationId,
      uid: helperConnectionId,
      name: "Fenced helper Slack",
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    const [chatEndpoint] = await adminDb.insert(chatEndpoints).values({
      companyId,
      connectionId: helperConnectionId,
      provider: "slack",
      publicId: `fenced-helper-${issueId.slice(0, 8)}`,
      assignedAgentId: agentId,
      status: "active",
    }).returning();
    await adminDb.insert(chatConversations).values({
      companyId,
      endpointId: chatEndpoint!.id,
      issueId,
      externalConversationId: `ext-${issueId}`,
      externalLabel: "Fenced helper chat",
      state: "active",
    });

    const adapter = createPostgresWakeQueueAdapter(runtimeDb, {
      resolveResponsibleUserId: async () => "board-user",
      getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
      resolveSessionBeforeForWakeup: async () => null,
    });
    const release = await adapter.withIssueExecutionLock(
      { companyId, runId, now: new Date() },
      async () => ({ outcome: { kind: "released" as const }, postCommitEffects: [] }),
    );
    expect(release.outcome.kind).toBe("released");

    const fencedResults = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      const general = await instanceSettingsService(tx).getGeneral();
      const experimental = await instanceSettingsService(tx).getExperimental();
      const blocker = await getExecutionBlocker(tx as unknown as Db, companyId, issueId);
      const rearmed = await fencedRearmConnectionIntentDelivery(
        tx,
        companyId,
        agentId,
        interaction!.id,
        new Date(now.getTime() + 5_000),
      );
      return { general, experimental, blocker, rearmed };
    });
    expect(fencedResults.general).toMatchObject({ censorUsernameInLogs: true });
    expect(fencedResults.experimental).toMatchObject({ enableAgentChat: true });
    expect(fencedResults.blocker?.recoveryActionId).toBeTruthy();
    expect(fencedResults.blocker?.nextAction).toContain("Send a new chat message");
    expect(fencedResults.rearmed).toBe(1);
    const [delivery] = await adminDb.execute<{ delivered_at: Date | null }>(sql`
      select delivered_at from public.connection_intent_deliveries
      where interaction_id = ${interaction!.id}::uuid
    `);
    expect(delivery?.delivered_at).toBeNull();

    await expect(fencedDb.execute(sql`select * from public.instance_settings limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`select * from public.tool_connections limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`select * from public.work_assessments limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`select * from public.connection_intent_deliveries limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`update public.instance_settings set general = '{}'::jsonb where singleton_key = 'default'`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`update public.tool_connections set enabled = false where false`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`update public.work_assessments set input_digest = input_digest where false`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(fencedDb.execute(sql`update public.connection_intent_deliveries set delivered_at = null where false`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await adminDb.delete(instanceSettings).where(eq(instanceSettings.singletonKey, "default"));
  });

  it("rearms a skipped connection-intent delivery from the verified fenced run-dispatch cancellation path", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const interactionId = randomUUID();
    const now = new Date();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced connection intent",
      identifier: `CI-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      responsibleUserId: "board-user",
      statusVersion: 1,
    });
    await adminDb.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "connection_intent",
      status: "pending",
      addresseeUserId: "connection-owner",
      payload: { version: 1, serviceSlug: "sentry", serviceName: "Sentry", phase: "requested" },
    });
    await adminDb.execute(sql`
      insert into public.connection_intent_deliveries (interaction_id, company_id, delivered_at, next_attempt_at)
      values (${interactionId}::uuid, ${companyId}::uuid, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
    `);
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "queued",
      runtimeMode: "legacy",
      responsibleUserId: "board-user",
      contextSnapshot: {
        issueId,
        connectionIntentResolution: "existing_connection",
        source: "connection_intent.resolved",
        interactionKind: "connection_intent",
        interactionId,
      },
    });

    const cancelled = await createPostgresRunDispatchAdapter(runtimeDb).cancelStaleQueuedRun({
      companyId,
      runId,
      expectedStatus: "queued",
      now: new Date(now.getTime() + 1_000),
    });
    expect(cancelled).toMatchObject({
      outcome: "cancelled",
      errorCode: "issue_waiting_for_response",
    });
    const [delivery] = await adminDb.execute<{ delivered_at: Date | null; next_attempt_at: Date }>(sql`
      select delivered_at, next_attempt_at from public.connection_intent_deliveries
      where interaction_id = ${interactionId}::uuid
    `);
    expect(delivery?.delivered_at).toBeNull();
    expect(new Date(delivery!.next_attempt_at).toISOString()).toBe(new Date(now.getTime() + 1_000).toISOString());
  });

  it("runs a native status superseding-assessment decision and comment under the verified fenced role", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const contractId = randomUUID();
    const resultId = randomUUID();
    const priorAssessmentId = randomUUID();
    const assessmentId = randomUUID();
    const priorResultId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced native decision",
      identifier: `FN-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      statusVersion: 0,
    });
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "succeeded",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date(),
      nativeIssueId: issueId,
      contextSnapshot: { issueId },
      completionContractId: contractId,
      completionContractSha256: "contract:fenced-native",
    });
    await adminDb.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "phase6-v1",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "fenced-v1", criteria: [{ id: "objective", requirement: "fenced" }] },
      canonicalSha256: "contract:fenced-native",
      createdByActorType: "system",
      createdByActorId: "fenced-test",
    });
    await adminDb.insert(nativeRunResults).values({
      id: resultId,
      companyId,
      issueId,
      runId,
      completionContractId: contractId,
      serverFingerprint: "fingerprint:fenced-native",
      schemaStatus: "accepted",
      resultJson: { result: { summary: "fenced" }, terminal: { runTerminalState: "succeeded" } },
      canonicalSha256: "result:fenced-native",
    });
    await adminDb.insert(workAssessments).values([
      {
        id: priorAssessmentId,
        companyId,
        issueId,
        runId,
        contractId,
        resultId,
        triggerKind: "native_result",
        triggerActorCompanyId: companyId,
        priorIssueStatus: "in_progress",
        priorStatusVersion: 0,
        priorDecisionId: null,
        policyVersion: "prior-policy",
        assessmentJson: { reason: "prior" },
        inputDigest: "assessment:fenced-prior",
      },
      {
        id: assessmentId,
        companyId,
        issueId,
        runId,
        contractId,
        resultId,
        triggerKind: "native_result",
        triggerActorCompanyId: companyId,
        priorIssueStatus: "in_progress",
        priorStatusVersion: 0,
        priorDecisionId: null,
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        assessmentJson: { reason: "superseding" },
        inputDigest: "assessment:fenced-current",
        supersedesAssessmentId: priorAssessmentId,
      },
    ]);
    await adminDb.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: "assessing",
      resultId,
      assessmentId,
    });

    const comment = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      issueService(tx).addComment(
        issueId,
        "Fenced status comment",
        { agentId, runId },
        undefined,
        tx,
      ));
    expect(comment?.body).toBe("Fenced status comment");

    const committed = await commitNativeStatusDecision({
      db: runtimeDb,
      companyId,
      issueId,
      runId,
      assessmentId,
      priorStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "preserve",
        toStatus: "in_progress",
        reasonCode: "fenced_superseding_assessment",
        unblockDescriptor: null,
        effects: [{ kind: "append_superseding_assessment" }],
      },
    });
    expect(committed.decision.id).toBeTruthy();
    const [effect] = await adminDb.select().from(statusDecisionEffects)
      .where(eq(statusDecisionEffects.decisionId, committed.decision.id));
    expect(effect).toMatchObject({
      effectKind: "append_superseding_assessment",
      payload: {
        assessmentId,
        supersedesAssessmentId: priorAssessmentId,
      },
    });

    const otherAgentId = randomUUID();
    const otherRunId = randomUUID();
    await adminDb.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Other fenced agent",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
    });
    await adminDb.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date(),
      nativeIssueId: issueId,
      contextSnapshot: { issueId },
    });
    const crossAgentLineage = await fencedTransaction(runtimeDb, { companyId, agentId: otherAgentId }, async (tx) =>
      fencedWorkAssessmentLineage(tx, companyId, otherAgentId, issueId, assessmentId, runId));
    expect(crossAgentLineage).toBeNull();
    const ownerLineage = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => ({
      own: await fencedWorkAssessmentLineage(tx, companyId, agentId, issueId, assessmentId, runId),
      nullRun: await fencedWorkAssessmentLineage(tx, companyId, agentId, issueId, assessmentId, null),
      wrongRun: await fencedWorkAssessmentLineage(tx, companyId, agentId, issueId, assessmentId, otherRunId),
    }));
    expect(ownerLineage).toEqual({
      own: { id: assessmentId, supersedesAssessmentId: priorAssessmentId },
      nullRun: null,
      wrongRun: null,
    });
  });

  async function seedFencedNativePlanWaitFixture() {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const instance = randomUUID();
    const interactionId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced plan wait",
      identifier: `FP-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      statusVersion: 0,
    });
    const { row: persistedContract, contract } = await ensureNativeCompletionContract({
      db: adminDb,
      companyId,
      issue: { id: issueId, title: "Fenced plan wait", description: "Plan wait fixture" },
      actorId: "test",
    });
    const contractId = persistedContract.id;
    const contractSha = persistedContract.canonicalSha256;
    const model = "gpt-5.6-luna[context=272k,reasoning=medium,fast=false]";
    const profile = paperclipRunner.resolveQualifiedAcpxProfile("cursor", model);
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date(),
      nativeIssueId: issueId,
      nativeSessionId: runId,
      runnerInstanceId: instance,
      completionContractId: contractId,
      completionContractSha256: contractSha,
      runnerProfileJson: {
        nativeExecutionInput: {
          binding: { companyId, issueId, runId, agentId },
          provider: {
            kind: "acpx",
            agent: "cursor",
            model,
            mode: "plan",
            permissionMode: "approve-all",
            profile,
          },
          session: { normalizedSessionId: runId },
          completionContract: { id: contractId, sha256: contractSha, contract },
        },
      },
      contextSnapshot: { issueId },
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    const planId = `plan-${"a".repeat(64)}`;
    const questionSet = {
      schema: "paperclip.question_set.v1",
      title: "Native plan",
      description: "Exact accepted revision",
      questions: [{
        id: planId,
        prompt: "Proceed?",
        required: true,
        answerMode: "single_select",
        options: [
          { id: "accept", label: "Accept" },
          { id: "reject", label: "Reject" },
          { id: "cancel", label: "Cancel" },
        ],
      }],
    };
    const [interaction] = await adminDb.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      sourceRunId: runId,
      createdByAgentId: agentId,
      kind: "ask_user_questions",
      status: "answered",
      continuationPolicy: "none",
      idempotencyKey: `paperclip-runner-question:${runId}:request`,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date(Date.now() - 1000),
      payload: {
        version: 1,
        questions: [{
          id: planId,
          prompt: "Proceed?",
          selectionMode: "single",
          required: true,
          allowOther: false,
          options: [
            { id: "accept", label: "Accept" },
            { id: "reject", label: "Reject" },
            { id: "cancel", label: "Cancel" },
          ],
        }],
        runtimeRequestId: "request",
        questionSet: questionSet as never,
      },
      result: { version: 1, answers: [{ questionId: planId, optionIds: ["accept"] }] },
    }).returning();
    const answer = buildQuestionResponseDeliveryEnvelope(interaction as never);
    await adminDb.insert(issueQuestionResponseDeliveries).values({
      companyId,
      issueId,
      interactionId,
      sourceRunId: runId,
      targetRunId: runId,
      correlationId: randomUUID(),
      status: "delivered",
      deliveryMode: "steered",
      acknowledgedAt: new Date(),
      payloadSha256: nativeSha256(answer),
    });
    const port = new PaperclipControlPlanePort(adminDb, {
      companyId,
      issueId,
      runId,
      agentId,
      sessionId: runId,
      completionContractId: contractId,
      completionContractSha256: contractSha,
      sourceInstanceId: instance,
      controlPlaneSourceInstanceId: `control-${runId}`,
    });
    const events = [
      {
        eventType: "runtime_request.created",
        payload: {
          request: {
            schema: "paperclip.runtime_request.v2",
            requestKind: "runtime",
            requestId: "request",
            type: "input",
            status: "pending",
            turnId: "turn",
            itemId: "native-plan-tool",
            prompt: "Review plan",
            origin: { adapter: "acpx-runtime-sidecar", provider: "cursor", method: "cursor/create_plan" },
            input: questionSet,
          },
        },
      },
      {
        eventType: "tool.execution.started",
        payload: {
          schema: "paperclip.tool.execution.v1",
          executionId: "native-plan-tool",
          transport: "builtin",
          operation: "execute",
          status: "running",
          readOnly: false,
          namespace: null,
          name: "Create Plan",
          target: null,
          inputUpdated: true,
          output: null,
          outputBytes: 0,
          outputTruncated: false,
          outputDigest: null,
          progress: null,
          exitCode: null,
          durationMs: null,
        },
      },
      {
        eventType: "runtime_request.resolved",
        payload: { requestId: "request", turnId: "turn", action: "submit", response: answer.response },
      },
      {
        eventType: "tool.execution.completed",
        payload: {
          schema: "paperclip.tool.execution.v1",
          executionId: "native-plan-tool",
          transport: "builtin",
          operation: "execute",
          status: "completed",
          readOnly: false,
          namespace: null,
          name: "Create Plan",
          target: null,
          inputUpdated: false,
          output: null,
          outputBytes: 0,
          outputTruncated: false,
          outputDigest: null,
          progress: null,
          exitCode: null,
          durationMs: null,
        },
      },
      {
        eventType: "turn.completed",
        payload: { status: "completed", error: null },
      },
    ];
    for (const [index, event] of events.entries()) {
      await port.appendEvent({
        schema: "paperclip.prp.event.v1",
        sourceEventId: `${instance}:${index + 1}`,
        sourceSeq: index + 1,
        sourceInstanceId: instance,
        sourceKind: "runner",
        runId,
        normalizedSessionId: runId,
        turnId: "turn",
        schemaVersion: 1,
        priority: 0,
        emittedAt: new Date().toISOString(),
        ...event,
      } as never);
    }
    const proof = await readNativePlanWait(adminDb, { companyId, issueId, runId, agentId });
    expect(proof).not.toBeNull();
    await port.completeRun({
      result: proof!.result,
      turnId: "turn",
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        runTerminalState: "succeeded",
        turnTerminalState: "completed",
        reportedWorkDisposition: proof!.result.reportedWorkDisposition,
      },
    });
    const [resultRow] = await adminDb.select().from(nativeRunResults).where(eq(nativeRunResults.runId, runId));
    const assessmentId = randomUUID();
    await adminDb.insert(workAssessments).values({
      id: assessmentId,
      companyId,
      issueId,
      runId,
      contractId,
      resultId: resultRow!.id,
      triggerKind: "native_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      assessmentJson: { reason: "fenced plan wait" },
      inputDigest: "assessment:fenced-plan-wait",
    });
    await adminDb.update(nativeRunFinalizations)
      .set({ phase: "assessing", assessmentId, resultId: resultRow!.id })
      .where(eq(nativeRunFinalizations.runId, runId));
    return { companyId, agentId, issueId, runId, assessmentId, proof: proof! };
  }

  async function seedFencedNativeBoardResponseWaitFixture() {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const commentId = randomUUID();
    const runnerInstanceId = randomUUID();
    const commentAt = new Date(Date.now() - 5_000);
    const startedAt = new Date(Date.now() - 1_000);
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "automation",
      reason: "issue_commented",
      status: "completed",
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      runId,
      payload: { issueId, commentId },
      claimedAt: startedAt,
      finishedAt: new Date(),
    });
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced board response wait",
      identifier: `FB-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      statusVersion: 0,
    });
    await adminDb.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "responsible-user",
      body: "Report status and wait for my next response.",
      createdAt: commentAt,
      updatedAt: commentAt,
    });
    const { row: persistedContract, contract } = await ensureNativeCompletionContract({
      db: adminDb,
      companyId,
      issue: { id: issueId, title: "Fenced board response wait", description: "Board wait fixture" },
      actorId: "test",
    });
    const contractId = persistedContract.id;
    const contractSha = persistedContract.canonicalSha256;
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: "succeeded",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date(),
      nativeIssueId: issueId,
      nativeSessionId: runId,
      wakeupRequestId,
      completionContractId: contractId,
      completionContractSha256: contractSha,
      runnerInstanceId,
      startedAt,
      finishedAt: new Date(),
      contextSnapshot: { issueId, taskId: issueId, source: "native_status_decision" },
    });
    const port = new PaperclipControlPlanePort(adminDb, {
      companyId,
      issueId,
      runId,
      agentId,
      sessionId: runId,
      completionContractId: contractId,
      completionContractSha256: contractSha,
      sourceInstanceId: runnerInstanceId,
      controlPlaneSourceInstanceId: `control-${runId}`,
    });
    const summary = "Status reported. Waiting for the board's next response.";
    await port.completeRun({
      result: {
        schema: "paperclip.run_result.v1",
        reportedWorkDisposition: "yielded",
        summary,
        continuation: {
          kind: "response_wake",
          summary: "Waiting for the next Board response.",
          idempotencyKey: `board-wait-${runId}`,
        },
        completionClaim: {
          contractRevision: String(contract.revision),
          objectiveSatisfied: false,
          criteria: [{ criterionId: "objective", status: "unknown", evidenceRefs: [] }],
          remainingWork: [],
        },
        evidence: [],
        verification: [],
        attentionRequests: [],
        artifacts: [],
      } as never,
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        runTerminalState: "succeeded",
        turnTerminalState: "completed",
        reportedWorkDisposition: "yielded",
      },
    });
    const [resultRow] = await adminDb.select().from(nativeRunResults).where(eq(nativeRunResults.runId, runId));
    const assessmentId = randomUUID();
    await adminDb.insert(workAssessments).values({
      id: assessmentId,
      companyId,
      issueId,
      runId,
      contractId,
      resultId: resultRow!.id,
      triggerKind: "native_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
      assessmentJson: { reason: "fenced board response wait" },
      inputDigest: "assessment:fenced-board-wait",
    });
    await adminDb.update(nativeRunFinalizations)
      .set({ phase: "assessing", assessmentId, resultId: resultRow!.id })
      .where(eq(nativeRunFinalizations.runId, runId));
    const binding = { companyId, issueId, runId, agentId };
    const source = await readNativeBoardResponseWaitSource(adminDb, binding);
    const origin = await readNativeBoardResponseWaitOrigin(adminDb, binding);
    expect(source).not.toBeNull();
    expect(origin).not.toBeNull();
    return { companyId, agentId, issueId, runId, assessmentId, source: source!, origin: origin!, summary };
  }

  it("commits the plan-wait and board-response comment branches under the verified fenced role", async () => {
    const plan = await seedFencedNativePlanWaitFixture();
    const planCommitted = await commitNativeStatusDecision({
      db: runtimeDb,
      companyId: plan.companyId,
      issueId: plan.issueId,
      runId: plan.runId,
      assessmentId: plan.assessmentId,
      priorStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "in_progress",
        toStatus: "in_progress",
        reasonCode: "native_plan_accepted_waiting_for_continuation",
        unblockDescriptor: null,
        effects: [],
      },
      requirePlanWaitSource: plan.proof.source,
    });
    expect(planCommitted.decision).toMatchObject({
      reasonCode: "native_plan_accepted_waiting_for_continuation",
      applicationState: "applied",
      toStatus: "in_progress",
    });
    const planComments = await adminDb.select().from(issueComments)
      .where(and(eq(issueComments.issueId, plan.issueId), eq(issueComments.createdByRunId, plan.runId)));
    expect(planComments).toHaveLength(1);
    expect(planComments[0]?.body).toContain("next message");

    const board = await seedFencedNativeBoardResponseWaitFixture();
    const boardCommitted = await commitNativeStatusDecision({
      db: runtimeDb,
      companyId: board.companyId,
      issueId: board.issueId,
      runId: board.runId,
      assessmentId: board.assessmentId,
      priorStatus: "in_progress",
      priorStatusVersion: 0,
      priorDecisionId: null,
      decision: {
        policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION,
        statusAction: "in_progress",
        toStatus: "in_progress",
        reasonCode: "board_response_waiting",
        unblockDescriptor: null,
        effects: [],
      },
      requireBoardResponseWaitSource: board.source.source,
      requireBoardResponseWaitOrigin: board.origin,
    });
    expect(boardCommitted.decision).toMatchObject({
      reasonCode: "board_response_waiting",
      applicationState: "applied",
      toStatus: "in_progress",
    });
    const boardComments = await adminDb.select().from(issueComments)
      .where(and(eq(issueComments.issueId, board.issueId), eq(issueComments.createdByRunId, board.runId)));
    expect(boardComments).toHaveLength(1);
    expect(boardComments[0]?.body).toBe(board.summary);
  });

  it("binds chat and connection-intent helpers to the fenced agent's own issue target", async () => {
    const { companyId, agentId } = await seedAgent();
    const otherAgentId = randomUUID();
    await adminDb.insert(agents).values({
      id: otherAgentId,
      companyId,
      name: "Other target owner",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
    });
    const ownIssueId = randomUUID();
    const otherIssueId = randomUUID();
    await adminDb.insert(issues).values([
      {
        id: ownIssueId,
        companyId,
        title: "Own issue",
        identifier: `OW-${ownIssueId.slice(0, 4)}`,
        status: "in_progress",
        assigneeAgentId: agentId,
        conversationAgentId: agentId,
        conversationUserId: "board-user",
        conversationState: "active",
        statusVersion: 1,
      },
      {
        id: otherIssueId,
        companyId,
        title: "Other issue",
        identifier: `OT-${otherIssueId.slice(0, 4)}`,
        status: "in_progress",
        assigneeAgentId: otherAgentId,
        conversationAgentId: otherAgentId,
        conversationUserId: "board-user",
        conversationState: "active",
        statusVersion: 1,
      },
    ]);
    const targetApplicationId = randomUUID();
    const ownConnectionId = randomUUID();
    const otherConnectionId = randomUUID();
    await adminDb.insert(toolApplications).values({
      id: targetApplicationId,
      companyId,
      applicationKey: `chat:slack:${targetApplicationId}`,
      name: "Target binding Slack",
      type: "chat",
      status: "active",
    });
    await adminDb.insert(toolConnections).values([
      {
        id: ownConnectionId,
        companyId,
        applicationId: targetApplicationId,
        uid: ownConnectionId,
        name: "Own Slack",
        connectionPurpose: "channel",
        transport: "chat_sdk",
        status: "active",
        enabled: true,
      },
      {
        id: otherConnectionId,
        companyId,
        applicationId: targetApplicationId,
        uid: otherConnectionId,
        name: "Other Slack",
        connectionPurpose: "channel",
        transport: "chat_sdk",
        status: "active",
        enabled: true,
      },
    ]);
    const [ownEndpoint, otherEndpoint] = await adminDb.insert(chatEndpoints).values([
      {
        companyId,
        connectionId: ownConnectionId,
        provider: "slack",
        publicId: `own-${ownIssueId.slice(0, 8)}`,
        assignedAgentId: agentId,
        status: "active",
      },
      {
        companyId,
        connectionId: otherConnectionId,
        provider: "slack",
        publicId: `other-${otherIssueId.slice(0, 8)}`,
        assignedAgentId: otherAgentId,
        status: "active",
      },
    ]).returning();
    await adminDb.insert(chatConversations).values([
      {
        companyId,
        endpointId: ownEndpoint!.id,
        issueId: ownIssueId,
        externalConversationId: `ext-own-${ownIssueId}`,
        externalLabel: "Own chat",
        state: "active",
      },
      {
        companyId,
        endpointId: otherEndpoint!.id,
        issueId: otherIssueId,
        externalConversationId: `ext-other-${otherIssueId}`,
        externalLabel: "Other chat",
        state: "unavailable",
      },
    ]);
    const otherInteractionId = randomUUID();
    const now = new Date();
    await adminDb.insert(issueThreadInteractions).values({
      id: otherInteractionId,
      companyId,
      issueId: otherIssueId,
      kind: "connection_intent",
      status: "pending",
      payload: { version: 1, serviceSlug: "sentry", serviceName: "Sentry", phase: "requested" },
    });
    await adminDb.execute(sql`
      insert into public.connection_intent_deliveries (interaction_id, company_id, delivered_at, next_attempt_at)
      values (${otherInteractionId}::uuid, ${companyId}::uuid, ${now.toISOString()}::timestamptz, ${now.toISOString()}::timestamptz)
    `);

    const results = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => ({
      ownBinding: await fencedChatConnectionBinding(tx, companyId, agentId, ownIssueId),
      otherBinding: await fencedChatConnectionBinding(tx, companyId, agentId, otherIssueId),
      otherRearmed: await fencedRearmConnectionIntentDelivery(tx, companyId, agentId, otherInteractionId, new Date(now.getTime() + 1_000)),
    }));
    expect(results.ownBinding).toMatchObject({ state: "active" });
    expect(results.otherBinding).toBeNull();
    expect(results.otherRearmed).toBe(0);
    const [delivery] = await adminDb.execute<{ delivered_at: Date | null }>(sql`
      select delivered_at from public.connection_intent_deliveries
      where interaction_id = ${otherInteractionId}::uuid
    `);
    expect(delivery?.delivered_at).not.toBeNull();
  });

  it("runs the queued-comment interrupt cleanup path under the verified fenced role", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const wakeId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced run-control cleanup",
      identifier: `RC-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      statusVersion: 1,
    });
    await adminDb.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "board-user",
      body: "Continue after interrupt",
    });
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      status: "deferred_issue_execution",
      payload: {
        issueId,
        queuedCommentInterrupt: { actorId: "board-user" },
        _paperclipWakeContext: {
          wakeCommentIds: [commentId],
          wakeCommentId: commentId,
          commentId,
        },
      },
    });
    const [agent] = await adminDb.select().from(agents).where(eq(agents.id, agentId));
    const control = createHeartbeatRunControl(runtimeDb, {
      getAgent: async (id: string) => (id === agentId ? agent ?? null : null),
      enqueueWakeup: async () => null,
      options: {},
      activeRunExecutions: new Set(),
      processRunCancellationSettlements: new Map(),
      failedProcessRunCancellations: new Map(),
    } as unknown as Parameters<typeof createHeartbeatRunControl>[1]);

    await expect(
      control.resumeQueuedCommentInterrupt(companyId, wakeId, { retryCleanup: true }),
    ).resolves.toBeUndefined();
    const [wake] = await adminDb.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(wake.status).toBe("deferred_issue_execution");
  });

  it("requires an active capability for all fenced helper functions", async () => {
    const { companyId, agentId } = await seedAgent();
    const issueId = randomUUID();
    const assessmentId = randomUUID();
    const runId = randomUUID();
    const interactionId = randomUUID();
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Capability target",
      identifier: `CP-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: "board-user",
      conversationState: "active",
      statusVersion: 0,
    });
    await expect(fencedDb.execute(sql`
      select paperclip_fence.fenced_instance_settings(${companyId}::uuid, ${agentId}::uuid)
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(fencedDb.execute(sql`
      select paperclip_fence.fenced_chat_connection_binding(${companyId}::uuid, ${agentId}::uuid, ${issueId}::uuid)
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(fencedDb.execute(sql`
      select paperclip_fence.fenced_work_assessment_lineage(
        ${companyId}::uuid, ${agentId}::uuid, ${assessmentId}::uuid, ${issueId}::uuid, ${runId}::uuid
      )
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
    await expect(fencedDb.execute(sql`
      select paperclip_fence.fenced_rearm_connection_intent_delivery(
        ${companyId}::uuid, ${agentId}::uuid, ${interactionId}::uuid, now()
      )
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
  });

  it("serializes a nested cross-agent fence behind the nested agent lock and rejects undeclared targets", async () => {
    const companyId = randomUUID();
    const oldAgentId = randomUUID();
    const newAgentId = randomUUID();
    const issueId = randomUUID();
    const wakeId = randomUUID();
    const oldRunId = randomUUID();
    await adminDb.insert(companies).values({
      id: companyId,
      name: "Nested lock fixture",
      issuePrefix: `N${companyId.slice(0, 8).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    });
    await adminDb.insert(agents).values([
      {
        id: oldAgentId, companyId, name: "Old assignee", adapterType: "opencode_local",
        status: "idle", lifecycleState: "ready", lifecycleVersion: 1, sessionResetEpoch: 1,
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      },
      {
        id: newAgentId, companyId, name: "New assignee", adapterType: "opencode_local",
        status: "idle", lifecycleState: "ready", lifecycleVersion: 1, sessionResetEpoch: 1,
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      },
    ]);
    await adminDb.insert(issues).values({
      id: issueId, companyId, title: "Nested lock task", identifier: `NL-${issueId.slice(0, 4)}`,
      status: "in_progress", assigneeAgentId: newAgentId, responsibleUserId: "board-user", statusVersion: 1,
    });
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId: oldAgentId, source: "automation", status: "scheduled_retry",
      payload: { issueId },
    });
    await adminDb.insert(heartbeatRuns).values({
      id: oldRunId, companyId, agentId: oldAgentId, scopeKind: "issue", issueId,
      status: "scheduled_retry", wakeupRequestId: wakeId, contextSnapshot: { issueId },
    });
    await adminDb.execute(sql`update agents set session_write_guard = 'enforced' where id in (${oldAgentId}, ${newAgentId})`);

    const state = createHeartbeatRunState(runtimeDb);
    const deps = createHeartbeatQueueTestDependencies(runtimeDb);
    deps.getAgent.mockImplementation(async (id) => state.getAgent(id));
    deps.instanceSettings.getExperimental.mockResolvedValue({ enableCases: false, enableAgentChat: false } as never);
    deps.canStartNewExternalBotWork.mockResolvedValue(true);
    const queue = createHeartbeatQueue(runtimeDb, deps);

    await expect(fencedTransaction(runtimeDb, { companyId, agentId: newAgentId }, async (tx) => {
      await fencedTransaction(tx, { companyId, agentId: oldAgentId }, async () => "nested");
    })).rejects.toMatchObject({ code: "fence_target_not_prelocked" });

    let releaseOld!: () => void;
    const oldLockHeld = new Promise<void>((resolve) => { releaseOld = resolve; });
    let oldLockReady!: () => void;
    const oldReady = new Promise<void>((resolve) => { oldLockReady = resolve; });
    const holder = fencedDb.transaction(async (tx) => {
      await acquireAgentSessionFenceLocks(tx as unknown as Db, [{ companyId, agentId: oldAgentId }]);
      oldLockReady();
      await oldLockHeld;
    });
    await oldReady;
    const pending = queue.enqueueWakeup(newAgentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      requestedByActorType: "user",
      requestedByActorId: "board",
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const [beforeRelease] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, oldRunId));
    expect(beforeRelease.status).toBe("scheduled_retry");
    releaseOld();
    await holder;
    const admitted = await pending;
    expect(admitted?.agentId).toBe(newAgentId);
    const [afterRelease] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, oldRunId));
    expect(afterRelease).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
  });

  it("requires an active capability for the fenced censor-username flag function", async () => {
    const { companyId, agentId } = await seedAgent();
    await expect(fencedDb.execute(sql`
      select paperclip_fence.fenced_instance_censor_username_flag(${companyId}::uuid, ${agentId}::uuid)
    `)).rejects.toMatchObject({ cause: { code: "PC001" } });
    const enabled = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) => {
      const rows = await tx.execute<{ enabled: boolean }>(sql`
        select paperclip_fence.fenced_instance_censor_username_flag(${companyId}::uuid, ${agentId}::uuid) as enabled
      `);
      return rows[0]?.enabled;
    });
    expect(typeof enabled).toBe("boolean");
  });
});
