import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  approvals,
  budgetIncidents,
  budgetPolicies,
  caseHandoffs,
  cases,
  chatTaskHandoffs,
  companies,
  companySecretProposals,
  costEvents,
  createDb,
  heartbeatRuns,
  inspectMigrations,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
  issues,
  runIdentityContexts,
  statusCardUpdates,
  statusCards,
  summarySlots,
  toolActionRequests,
  toolApplications,
  toolConnections,
  toolInvocations,
  toolOauthStates,
} from "@paperclipai/db";
import type { AskUserQuestionsInteraction } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  configureSharedFencedParticipantPool,
  createFencedParticipantAwareDb,
  createFencedParticipantPool,
  fencedTransaction,
  resetSharedFencedParticipantPoolForTests,
} from "../services/fenced-participant-pool.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { acceptSteeredIdentity, initializeRunIdentity } from "../services/run-identity.js";
import { budgetService } from "../services/budgets.js";
import { reserveRunBudget } from "../services/budget-reservations.js";
import { questionResponseDeliveryValues } from "../services/question-response-delivery.js";
import { resolveExternalChatResponseWaitAuthorizationInTransaction } from "../services/native-runtime/chat-attachment-reuse.js";
import { FencedSpekoResponseUnsupportedError } from "../services/native-runtime/external-chat-question-response.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;

function urlWithCredentials(connectionString: string, username: string, password: string): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  return url.toString();
}

function sqlErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown; cause?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

describePostgres("MAR-1713 migration 0377 fenced transaction privilege fix", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let adminDb: ReturnType<typeof createDb>;
  let fencedDb: ReturnType<typeof createDb>;
  let runtimeDb: ReturnType<typeof createDb>;
  let adminUrl: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-fenced-0377-");
    adminUrl = database.connectionString;
    adminDb = createDb(adminUrl);
    const fencedPassword = randomUUID().replaceAll("-", "");
    const appPassword = randomUUID().replaceAll("-", "");
    await adminDb.execute(sql.raw(`alter role paperclip_fenced password '${fencedPassword}'`));
    await adminDb.execute(sql.raw(`alter role paperclip_app password '${appPassword}'`));
    fencedDb = createDb(urlWithCredentials(adminUrl, "paperclip_fenced", fencedPassword));
    const appDb = createDb(urlWithCredentials(adminUrl, "paperclip_app", appPassword));
    configureSharedFencedParticipantPool(createFencedParticipantPool({ db: fencedDb }), { verified: true });
    runtimeDb = createFencedParticipantAwareDb(appDb);
  }, 30_000);

  afterAll(async () => {
    await resetSharedFencedParticipantPoolForTests();
    await database?.cleanup();
  });

  async function seedRunFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await adminDb.insert(companies).values({
      id: companyId,
      name: "Fenced 0377 fixture",
      issuePrefix: `F${companyId.slice(0, 8).toUpperCase()}`,
    });
    await adminDb.insert(agents).values({
      id: agentId,
      companyId,
      name: "Hermione Fixture",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
      lifecycleVersion: 1,
      sessionResetEpoch: 3,
    });
    await adminDb.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId },
      responsibleUserId: "board-user",
    });
    await adminDb.insert(issues).values({
      id: issueId,
      companyId,
      title: "Fenced 0377 task",
      identifier: `T-${issueId.slice(0, 4)}`,
      status: "in_progress",
      assigneeAgentId: agentId,
      executionRunId: runId,
      statusVersion: 1,
      responsibleUserId: "board-user",
    });
    return { companyId, agentId, issueId, runId };
  }

  it("applies 0377 and preserves fenced least-privilege and credential boundaries", async () => {
    const migrations = await inspectMigrations(adminUrl);
    expect(migrations.status).toBe("upToDate");
    expect(migrations.appliedMigrations).toContain("0377_fenced_transaction_lock_grants.sql");

    const privileges = await adminDb.execute<Record<string, boolean>>(sql`
      select
        has_column_privilege('paperclip_fenced', 'public.budget_reservations', 'id', 'UPDATE') as budget_id_lock,
        has_column_privilege('paperclip_fenced', 'public.budget_reservations', 'state', 'UPDATE') as budget_state_write,
        has_column_privilege('paperclip_fenced', 'public.budget_reservations', 'amount_cents', 'UPDATE') as budget_amount_write,
        has_table_privilege('paperclip_fenced', 'public.budget_reservations', 'INSERT') as budget_insert,
        has_table_privilege('paperclip_fenced', 'public.budget_reservations', 'DELETE') as budget_delete,
        has_table_privilege('paperclip_fenced', 'public.budget_reservations', 'TRUNCATE') as budget_truncate,
        has_column_privilege('paperclip_fenced', 'public.approvals', 'status', 'UPDATE') as approval_status_update,
        has_column_privilege('paperclip_fenced', 'public.projects', 'pause_reason', 'UPDATE') as project_pause_update,
        has_column_privilege('paperclip_fenced', 'public.companies', 'issue_counter', 'UPDATE') as company_counter_update,
        has_table_privilege('paperclip_fenced', 'public.issues', 'INSERT') as issue_insert,
        has_column_privilege('paperclip_fenced', 'public.issues', 'continuation_identity_context_id', 'UPDATE') as issue_steer_update,
        has_column_privilege('paperclip_fenced', 'public.case_handoffs', 'state', 'UPDATE') as handoff_update,
        has_column_privilege('paperclip_fenced', 'public.environment_leases', 'status', 'UPDATE') as lease_update,
        has_column_privilege('paperclip_fenced', 'public.chat_conversations', 'id', 'UPDATE') as conversation_lock,
        has_column_privilege('paperclip_fenced', 'public.chat_voice_sessions', 'caller_authority', 'SELECT') as voice_guest_check,
        has_column_privilege('paperclip_fenced', 'public.dot_agent_bindings', 'revoked_at', 'SELECT') as dot_binding_read,
        has_sequence_privilege('paperclip_fenced', 'public.dot_mailbox_items_id_seq', 'USAGE') as dot_mailbox_seq,
        has_table_privilege('paperclip_fenced', 'public.heartbeat_runs', 'TRUNCATE') as fenced_protected_truncate,
        has_table_privilege('paperclip_app', 'public.heartbeat_runs', 'TRUNCATE') as app_protected_truncate,
        has_column_privilege('paperclip_fenced', 'public.company_secret_proposals', 'value_ciphertext', 'SELECT') as secret_ciphertext_read,
        has_column_privilege('paperclip_fenced', 'public.chat_identity_links', 'confirmation_token_hash', 'SELECT') as chat_link_secret_read,
        has_column_privilege('paperclip_fenced', 'public.chat_voice_sessions', 'tool_token_hash', 'SELECT') as voice_token_read,
        has_column_privilege('paperclip_fenced', 'public.muse_agent_bindings', 'ticket_hash', 'SELECT') as muse_ticket_read,
        has_column_privilege('paperclip_fenced', 'public.dot_agent_bindings', 'pairing_code_hash', 'SELECT') as dot_pairing_read,
        has_table_privilege('paperclip_fenced', 'public.agent_api_keys', 'SELECT') as fenced_api_keys_read,
        has_table_privilege('paperclip_fenced', 'public.company_secrets', 'SELECT') as fenced_company_secrets_read,
        has_table_privilege('paperclip_fenced', 'public.chat_voice_tool_calls', 'SELECT') as fenced_voice_tool_calls_read,
        has_table_privilege('paperclip_fenced', 'public.chat_voice_replies', 'SELECT') as fenced_voice_replies_read,
        has_table_privilege('paperclip_fenced', 'public.connection_grants', 'SELECT') as fenced_connection_grants_read
    `);
    expect(privileges[0]).toMatchObject({
      budget_id_lock: true,
      budget_state_write: false,
      budget_amount_write: false,
      budget_insert: false,
      budget_delete: false,
      budget_truncate: false,
      approval_status_update: true,
      project_pause_update: true,
      company_counter_update: true,
      issue_insert: true,
      issue_steer_update: true,
      handoff_update: true,
      lease_update: true,
      conversation_lock: true,
      voice_guest_check: true,
      dot_binding_read: true,
      dot_mailbox_seq: true,
      fenced_protected_truncate: false,
      app_protected_truncate: false,
      secret_ciphertext_read: false,
      chat_link_secret_read: false,
      voice_token_read: false,
      muse_ticket_read: false,
      dot_pairing_read: false,
      fenced_api_keys_read: false,
      fenced_company_secrets_read: false,
      fenced_voice_tool_calls_read: false,
      fenced_voice_replies_read: false,
      fenced_connection_grants_read: false,
    });

    await expect(
      fencedDb.execute(sql.raw("create table public.fenced_ddl_should_fail (id integer)")),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("reproduces the paperclip_fenced budget_reservations FOR UPDATE failure and dispatches after the 0377 grant", async () => {
    const { companyId, agentId, runId } = await seedRunFixture();
    const reservation = await reserveRunBudget(adminDb, companyId, runId, null);
    const adapter = createPostgresRunDispatchAdapter(runtimeDb);
    const dispatch = vi.fn(async () => "provider-started");

    await adminDb.execute(sql`revoke update (id) on public.budget_reservations from paperclip_fenced`);
    let missingGrant: unknown;
    try {
      await adapter.dispatchResolvedInteractionIfCurrent({
        companyId,
        runId,
        reservationId: reservation.id,
        expectedStatus: "running",
        now: new Date(),
        dispatch,
      });
    } catch (error) {
      missingGrant = error;
    } finally {
      await adminDb.execute(sql`grant update (id) on public.budget_reservations to paperclip_fenced`);
    }
    expect(sqlErrorCode(missingGrant)).toBe("42501");
    expect(dispatch).not.toHaveBeenCalled();

    const outcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId,
      runId,
      reservationId: reservation.id,
      expectedStatus: "running",
      now: new Date(),
      dispatch,
    });
    expect(outcome.dispatched).toBe(true);
    if (!outcome.dispatched) throw new Error("expected fenced dispatch admission");
    expect(await outcome.resultPromise).toBe("provider-started");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [run] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.usageJson?.budgetDispatch).toMatchObject({ reservationId: reservation.id });
    expect(agentId).toBeTruthy();
  });

  it("commits a fenced budget hard-stop and later resolves its approval without owner privileges", async () => {
    const { companyId, agentId, runId } = await seedRunFixture();
    const budgets = budgetService(adminDb);
    await budgets.upsertPolicy(companyId, {
      scopeType: "company",
      scopeId: companyId,
      metric: "billed_cents",
      windowKind: "lifetime",
      amount: 100,
      reservationCents: 10,
      hardStopEnabled: true,
      notifyEnabled: false,
    }, null);
    const reservation = await reserveRunBudget(adminDb, companyId, runId, null);
    await adminDb.insert(costEvents).values({
      companyId,
      agentId,
      provider: "test",
      model: "fenced-budget-hard-stop",
      inputTokens: 1,
      outputTokens: 1,
      costCents: 110,
      occurredAt: new Date(),
    });

    const adapter = createPostgresRunDispatchAdapter(runtimeDb);
    const blockedDispatch = vi.fn(async () => "must-not-run");
    const outcome = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId,
      runId,
      reservationId: reservation.id,
      expectedStatus: "running",
      now: new Date(),
      dispatch: blockedDispatch,
    });
    expect(outcome).toMatchObject({ dispatched: false, admissionBlockReason: expect.any(String) });
    expect(blockedDispatch).not.toHaveBeenCalled();
    const [pausedCompany] = await adminDb.select().from(companies).where(eq(companies.id, companyId));
    expect(pausedCompany).toMatchObject({ status: "paused", pauseReason: "budget" });
    const [hardIncident] = await adminDb.select().from(budgetIncidents).where(and(
      eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open"),
      eq(budgetIncidents.thresholdType, "hard"),
    ));
    expect(hardIncident?.approvalId).toBeTruthy();
    const [approval] = await adminDb.select().from(approvals).where(eq(approvals.id, hardIncident!.approvalId!));
    expect(approval?.status).toBe("pending");
    const [policy] = await adminDb.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "company"),
    ));
    expect(policy!.enforcementVersion).toBeGreaterThan(policy!.enforcementDeliveredVersion);

    await adminDb.delete(costEvents).where(eq(costEvents.companyId, companyId));
    const allowedDispatch = vi.fn(async () => "provider-started");
    const resolved = await adapter.dispatchResolvedInteractionIfCurrent({
      companyId,
      runId,
      reservationId: reservation.id,
      expectedStatus: "running",
      now: new Date(),
      dispatch: allowedDispatch,
    });
    expect(resolved.dispatched).toBe(true);
    if (!resolved.dispatched) throw new Error("expected budget stop to resolve");
    expect(await resolved.resultPromise).toBe("provider-started");
    expect(allowedDispatch).toHaveBeenCalledTimes(1);
    const [activeCompany] = await adminDb.select().from(companies).where(eq(companies.id, companyId));
    expect(activeCompany).toMatchObject({ status: "active", pauseReason: null });
    const [resolvedApproval] = await adminDb.select().from(approvals).where(eq(approvals.id, hardIncident!.approvalId!));
    expect(resolvedApproval).toMatchObject({
      status: "approved",
      decidedByUserId: "budget_service",
    });
  }, 30_000);

  it("runs fenced terminal issue side effects under paperclip_fenced", async () => {
    const { companyId, agentId, issueId, runId } = await seedRunFixture();
    const interactionId = randomUUID();
    const proposalId = randomUUID();
    await adminDb.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "none",
      payload: {
        version: 1,
        prompt: "Approve the fenced change?",
        secretProposal: {
          version: 1,
          proposalId,
          sourceSecretLabel: "Fenced secret",
          configPath: "env.FENCED",
          targetAgentId: agentId,
          targetAgentName: "Hermione Fixture",
          justification: "Prove fenced terminal scrub",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    await adminDb.insert(companySecretProposals).values({
      id: proposalId,
      companyId,
      kind: "secret",
      status: "pending",
      proposedName: "Fenced secret",
      proposedKey: "FENCED_SECRET",
      justification: "Prove fenced terminal scrub",
      valueCiphertext: { ciphertext: "not-readable-by-fenced" },
      proposedByAgentId: agentId,
      originIssueId: issueId,
      originRunId: runId,
      interactionId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const slotId = randomUUID();
    await adminDb.insert(summarySlots).values({
      id: slotId,
      companyId,
      scopeKind: "project",
      scopeId: randomUUID(),
      slotKey: "header",
      status: "generating",
      generatingIssueId: issueId,
    });
    const cardId = randomUUID();
    await adminDb.insert(statusCards).values({
      id: cardId,
      companyId,
      interestPrompt: "Fenced status card",
      queries: [],
      refreshPolicy: {},
      state: "compiling",
      generatingIssueId: issueId,
    });
    const cardUpdateId = randomUUID();
    await adminDb.insert(statusCardUpdates).values({
      id: cardUpdateId,
      cardId,
      kind: "full",
      trigger: "manual",
      generationIssueId: issueId,
      status: "running",
    });
    const caseId = randomUUID();
    await adminDb.insert(cases).values({
      id: caseId,
      companyId,
      caseNumber: 1,
      identifier: `C-${caseId.slice(0, 6)}`,
      caseType: "fenced-test",
      title: "Fenced terminal case",
      workIssueId: issueId,
      handoffVersion: 1,
    });
    const handoffId = randomUUID();
    await adminDb.insert(caseHandoffs).values({
      id: handoffId,
      companyId,
      caseId,
      issueId,
      version: 1,
      fromAgentId: agentId,
      destinationKind: "done",
      phase: "done",
      instructions: "Complete with the fenced status",
      actorType: "user",
      actorId: "board",
      responsibleUserId: "board-user",
      wakeupRequestId: randomUUID(),
      idempotencyKey: `fenced-handoff-${handoffId}`,
      inputFingerprint: "fenced",
      state: "awaiting_completion",
    });
    await adminDb.insert(chatTaskHandoffs).values({
      taskId: issueId,
      companyId,
      conversationId: issueId,
      agentId,
      sessionGeneration: 1,
    });

    const pendingConfirmationId = randomUUID();
    await adminDb.insert(issueThreadInteractions).values({
      id: pendingConfirmationId,
      companyId,
      issueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "none",
      idempotencyKey: `fenced-tool-action-${pendingConfirmationId}`,
      payload: { version: 1, prompt: "Approve the fenced tool action?" },
    });
    const invocationId = randomUUID();
    await adminDb.insert(toolInvocations).values({
      id: invocationId,
      companyId,
      toolName: "fenced-test-tool",
      actorType: "system",
    });
    const actionRequestId = randomUUID();
    await adminDb.insert(toolActionRequests).values({
      id: actionRequestId,
      companyId,
      invocationId,
      issueId,
      interactionId: pendingConfirmationId,
      status: "pending",
      canonicalArgumentsHash: `fenced-args-${actionRequestId}`,
      canonicalArgumentsSummary: {},
    });

    const connectionIntentId = randomUUID();
    await adminDb.insert(issueThreadInteractions).values({
      id: connectionIntentId,
      companyId,
      issueId,
      kind: "connection_intent",
      status: "pending",
      continuationPolicy: "none",
      idempotencyKey: `fenced-connection-intent-${connectionIntentId}`,
      payload: {
        version: 1,
        serviceSlug: "fenced-service",
        serviceName: "Fenced service",
        requestingAgentId: agentId,
        requestingAgentName: "Hermione Fixture",
        phase: "requested",
      },
    });
    const applicationId = randomUUID();
    await adminDb.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `fenced-app-${applicationId}`,
      name: `Fenced app ${applicationId}`,
      type: "tool",
    });
    const connectionId = randomUUID();
    await adminDb.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Fenced connection",
      uid: `fenced-connection-${connectionId}`,
      transport: "mcp_remote",
    });
    const oauthState = `fenced-oauth-${randomUUID()}`;
    await adminDb.insert(toolOauthStates).values({
      state: oauthState,
      companyId,
      connectionId,
      codeVerifier: "fenced-code-verifier",
      interactionId: connectionIntentId,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const updated = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      issueService(runtimeDb).update(issueId, { status: "done" }, tx),
    );
    expect(updated?.status).toBe("done");

    const [settledAction] = await adminDb.select().from(toolActionRequests).where(eq(toolActionRequests.id, actionRequestId));
    expect(settledAction).toMatchObject({ status: "expired" });
    expect(await adminDb.select().from(toolOauthStates).where(eq(toolOauthStates.interactionId, connectionIntentId))).toHaveLength(0);
    const [expiredConnectionIntent] = await adminDb.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, connectionIntentId));
    expect(expiredConnectionIntent?.status).toBe("expired");

    const [interaction] = await adminDb.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
    expect(interaction?.status).toBe("expired");
    const [scrubbedProposal] = await adminDb.select().from(companySecretProposals).where(eq(companySecretProposals.id, proposalId));
    expect(scrubbedProposal).toMatchObject({ status: "expired", valueCiphertext: null });
    expect(scrubbedProposal?.ciphertextScrubbedAt).toBeTruthy();
    const [slot] = await adminDb.select().from(summarySlots).where(eq(summarySlots.id, slotId));
    expect(slot?.status).toBe("failed");
    const [card] = await adminDb.select().from(statusCards).where(eq(statusCards.id, cardId));
    expect(card).toMatchObject({ state: "error", generatingIssueId: null });
    const [cardUpdate] = await adminDb.select().from(statusCardUpdates).where(eq(statusCardUpdates.id, cardUpdateId));
    expect(cardUpdate?.status).toBe("failed");
    const [handoff] = await adminDb.select().from(caseHandoffs).where(eq(caseHandoffs.id, handoffId));
    expect(["cancelled", "completed"]).toContain(handoff?.state);
    const caseEventRows = await adminDb.execute<{ count: number }>(sql`
      select count(*)::int as count from public.case_events where case_id = ${caseId}::uuid
    `);
    expect(caseEventRows[0]?.count).toBeGreaterThan(0);
    const [run] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run).toBeTruthy();
  }, 30_000);

  it("creates a native system interaction as paperclip_fenced without leaking voice token columns", async () => {
    const { companyId, agentId, issueId, runId } = await seedRunFixture();
    const [issue] = await adminDb.select().from(issues).where(eq(issues.id, issueId));
    const interaction = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      issueThreadInteractionService(tx).create(
        issue!,
        {
          kind: "ask_user_questions",
          idempotencyKey: `native-attention:${randomUUID()}`,
          sourceRunId: runId,
          title: "Fenced attention request",
          summary: "The native runner needs a board response.",
          continuationPolicy: "wake_assignee",
          payload: {
            version: 1,
            questions: [{
              id: "response",
              prompt: "Continue?",
              selectionMode: "single",
              options: [{ id: "continue", label: "Continue" }],
            }],
          },
        },
        { systemId: "native-status-committer", runId },
      ),
    );
    expect(interaction).toMatchObject({ kind: "ask_user_questions", status: "pending" });
  });

  it("creates an idempotent delegated issue and accepts a steered identity under paperclip_fenced", async () => {
    const { companyId, agentId, issueId, runId } = await seedRunFixture();
    const idempotencyKey = `native-delegation:${randomUUID()}`;
    const created = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      issueService(runtimeDb).create(companyId, {
        title: "Fenced delegated issue",
        status: "todo",
        priority: "medium",
        parentId: issueId,
        assigneeAgentId: agentId,
        createdByAgentId: agentId,
        workMode: "standard",
        idempotencyKey,
      }, tx),
    );
    expect(created).toMatchObject({ companyId, title: "Fenced delegated issue", status: "todo" });
    const keys = await adminDb.execute<{ count: number }>(sql`
      select count(*)::int as count from public.issue_create_idempotency_keys
      where company_id = ${companyId}::uuid and idempotency_key = ${idempotencyKey}
    `);
    expect(keys[0]?.count).toBe(1);
    const [company] = await adminDb.select().from(companies).where(eq(companies.id, companyId));
    expect(company!.issueCounter).toBeGreaterThan(0);

    const blocked = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      issueService(runtimeDb).update(created.id, { status: "blocked" }, tx),
    );
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.blockedTransitionAt).toBeTruthy();

    const contextId = randomUUID();
    await adminDb.insert(runIdentityContexts).values({
      id: contextId,
      companyId,
      runId,
      revision: 1,
      responsibleUserId: "board-user",
      cause: "steering",
      correlationId: `fenced-steer-${contextId}`,
      status: "pending",
    });
    const [context] = await adminDb.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, contextId));
    await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      acceptSteeredIdentity(tx, context!),
    );
    const [accepted] = await adminDb.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, contextId));
    expect(accepted?.status).toBe("accepted");
    expect(accepted?.acceptedAt).toBeTruthy();
    const [run] = await adminDb.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(run?.activeIdentityContextId).toBe(contextId);
    const [steeredIssue] = await adminDb.select().from(issues).where(eq(issues.id, issueId));
    expect(steeredIssue?.continuationIdentityContextId).toBe(contextId);
  }, 30_000);

  it("fails closed deterministically for Speko voice response authorization under paperclip_fenced", async () => {
    const { companyId, agentId, issueId, runId } = await seedRunFixture();
    const sourceRunId = randomUUID();
    const interactionId = randomUUID();
    const wakeId = randomUUID();
    const commentId = randomUUID();
    const userId = `speko-user-${randomUUID()}`;
    const sourceContext = {
      source: "chat:speko",
      paperclipHarnessCheckedOut: true,
      issueId,
      wakeCommentId: commentId,
      wakeCommentIds: [commentId],
      paperclipWake: {
        reason: "External chat message received",
        externalChatProvider: "speko",
        checkedOutByHarness: true,
        issue: { id: issueId, workMode: "standard" },
        commentIds: [commentId],
      },
    };
    await adminDb.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId,
      agentId,
      status: "succeeded",
      runtimeMode: "native",
      nativeIssueId: issueId,
      contextSnapshot: sourceContext,
    });
    const [interaction] = await adminDb
      .insert(issueThreadInteractions)
      .values({
        id: interactionId,
        companyId,
        issueId,
        kind: "ask_user_questions",
        status: "answered",
        sourceRunId,
        createdByAgentId: agentId,
        resolvedByUserId: userId,
        resolvedAt: new Date(),
        idempotencyKey: `speko-fenced-${interactionId}`,
        payload: {
          version: 1,
          questions: [
            {
              id: "color",
              prompt: "Choose a color",
              selectionMode: "single",
              required: true,
              allowOther: false,
              options: [
                { id: "cobalt", label: "Cobalt" },
                { id: "amber", label: "Amber" },
              ],
            },
          ],
        },
        result: { version: 1, answers: [{ questionId: "color", optionIds: ["cobalt"] }] },
      })
      .returning();
    await adminDb.insert(issueQuestionResponseDeliveries).values({
      ...questionResponseDeliveryValues(interaction! as unknown as AskUserQuestionsInteraction),
      status: "fallback_queued",
      deliveryMode: "wake_fallback",
      targetRunId: runId,
      attemptCount: 1,
      acknowledgedAt: new Date(),
    });
    await adminDb.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      requestedByActorType: "user",
      requestedByActorId: userId,
      idempotencyKey: `question-response:${interactionId}`,
      status: "claimed",
      runId,
      payload: {
        issueId,
        interactionId,
        sourceRunId,
        sourceCommentId: commentId,
        externalChatContinuation: true,
      },
    });
    const context = {
      issueId,
      taskId: issueId,
      source: "issue.interaction.respond",
      wakeReason: "issue_commented",
      interactionId,
      interactionKind: "ask_user_questions",
      interactionStatus: "answered",
      sourceRunId,
      sourceCommentId: commentId,
      wakeCommentId: commentId,
      wakeCommentIds: [commentId],
      externalChatContinuation: true,
    };
    await adminDb
      .update(heartbeatRuns)
      .set({
        wakeupRequestId: wakeId,
        contextSnapshot: context,
        status: "running",
        runtimeMode: "native",
        nativeIssueId: issueId,
      })
      .where(eq(heartbeatRuns.id, runId));
    const binding = { companyId, issueId, runId, agentId };

    const failure = await fencedTransaction(runtimeDb, { companyId, agentId }, async (tx) =>
      resolveExternalChatResponseWaitAuthorizationInTransaction(
        tx as unknown as Parameters<typeof resolveExternalChatResponseWaitAuthorizationInTransaction>[0],
        binding,
        "nonblocking",
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(FencedSpekoResponseUnsupportedError);
    expect((failure as FencedSpekoResponseUnsupportedError).code).toBe(
      "paperclip_fenced_speko_response_unsupported",
    );
    expect(sqlErrorCode(failure)).not.toBe("42501");

    await expect(
      resolveExternalChatResponseWaitAuthorizationInTransaction(adminDb, binding, "read"),
    ).resolves.toBe("not_applicable");
  }, 30_000);

  it("initializes run identity through the fenced participant when 0378 queue ACLs are active", async () => {
    const fixture = await seedRunFixture();
    const identity = await initializeRunIdentity(runtimeDb, {
      companyId: fixture.companyId,
      runId: fixture.runId,
      responsibleUserId: "board-user",
      issueId: fixture.issueId,
      cause: "dispatch",
    });
    expect(identity.responsibleUserId).toBe("board-user");
    const [run] = await adminDb
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId));
    expect(run?.activeIdentityContextId).toBe(identity.id);
    expect(run?.responsibleUserId).toBe("board-user");
    const [issue] = await adminDb
      .select()
      .from(issues)
      .where(eq(issues.id, fixture.issueId));
    expect(issue?.continuationIdentityContextId).toBe(identity.id);
  }, 30_000);
});
