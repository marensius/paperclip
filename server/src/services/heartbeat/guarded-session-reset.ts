import { createHash, randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";
import { createDb, type Db } from "@paperclipai/db";
import {
  activityLog,
  agentRuntimeState,
  agentSessionResetRequests,
  agentSessionResetRequestTombstones,
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  applicationInstances,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { acquireAgentSessionFenceLock, getSharedFencedParticipantPool } from "../fenced-participant-pool.js";

export const GUARDED_SESSION_RESET_AGENT_ID = "b52dd0c8-3b5d-4979-813c-816b51203b3d";
export const GUARDED_SESSION_RESET_ADAPTER_TYPE = "opencode_local";
export const GUARDED_SESSION_RESET_TARGETS = [
  "7d2640fb-1163-416b-96a0-cfa045329045",
  "de04c89c-21db-43ef-9e0a-0622978e5fa9",
  "d34f32bc-ffa6-42f3-8e19-346804fce4f8",
  "54c8d090-f65d-4b60-9847-82ce6df9f7bd",
  "791db1fd-f270-4e1f-83ae-ebba07a088e3",
  "de4429f6-c864-4c63-8187-7debce7cdf0f",
  "b8d1b959-bac1-4277-b705-6bbceafd33f1",
  "51df6959-fc8c-47d1-8cdc-a77cb8908a83",
  "2c950f4f-9e35-4c83-a219-f361bcc06856",
  "1db79030-84fa-4761-887c-a35117355593",
] as const;

const TARGET_KEYS = new Set<string>(GUARDED_SESSION_RESET_TARGETS);
const LIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;
const LIVE_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"] as const;
const RETRY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

export type GuardedSessionResetInput = {
  requestId: string;
  clientCreatedAt: string;
  taskKeys: string[];
  expectedTaskSessionIds: string[];
  expectedSessionDisplayIds: string[];
  expectedLifecycleVersion: number;
  expectedStatus: "paused";
  expectedLifecycleState: "paused";
  expectedRuntimeSessionId: string | null;
  expectedSessionResetEpoch: number;
};

export type GuardedSessionResetResult = {
  requestId: string;
  taskKeys: string[];
  deletedTaskSessionIds: string[];
  clearedTaskSessions: number;
  sessionResetEpochBefore: number;
  sessionResetEpochAfter: number;
  lifecycleVersion: number;
  status: "paused";
  auditId: string;
  committedAt: string;
};

type GuardedSessionResetOptions = {
  fencedDb?: Db | null;
  now?: () => Date;
  lockTimeoutMs?: number;
};

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function requestHash(input: GuardedSessionResetInput): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

function normalizeInput(input: GuardedSessionResetInput): GuardedSessionResetInput {
  const rows = input.taskKeys.map((taskKey, index) => ({
    taskKey,
    rowId: input.expectedTaskSessionIds[index],
    displayId: input.expectedSessionDisplayIds[index],
  }));
  rows.sort((left, right) => left.taskKey.localeCompare(right.taskKey));
  return {
    requestId: input.requestId,
    clientCreatedAt: input.clientCreatedAt,
    taskKeys: rows.map((row) => row.taskKey),
    expectedTaskSessionIds: rows.map((row) => row.rowId),
    expectedSessionDisplayIds: rows.map((row) => row.displayId),
    expectedLifecycleVersion: input.expectedLifecycleVersion,
    expectedStatus: input.expectedStatus,
    expectedLifecycleState: input.expectedLifecycleState,
    expectedRuntimeSessionId: input.expectedRuntimeSessionId,
    expectedSessionResetEpoch: input.expectedSessionResetEpoch,
  };
}

function failure(status: number, code: string, message: string, extra?: Record<string, unknown>): never {
  throw new HttpError(status, message, { code, ...extra });
}

function resultClock(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

let defaultFencedDb: { url: string; db: Db } | null = null;

function resolveFencedDb(options: GuardedSessionResetOptions): Db {
  if (options.fencedDb) return options.fencedDb;
  const shared = getSharedFencedParticipantPool();
  if (shared) return shared.db;
  const url = process.env.PAPERCLIP_FENCED_DATABASE_URL?.trim();
  if (!url) {
    failure(
      409,
      "precondition_cutover_not_enforced",
      "The fenced database pool is not configured.",
    );
  }
  if (defaultFencedDb?.url !== url) {
    defaultFencedDb = { url, db: createDb(url) };
  }
  return defaultFencedDb.db;
}

function setLocal(tx: Transaction, name: string, value: string) {
  return tx.execute(sql`select set_config(${name}, ${value}, true)`);
}

async function readCapability(tx: Transaction, companyId: string, agentId: string): Promise<string> {
  const rows = await tx.execute<{ nonce: string }>(
    sql`select paperclip_fence.issue_capability(${companyId}::uuid, ${agentId}::uuid) as nonce`,
  );
  const nonce = rows[0]?.nonce;
  if (!nonce) failure(503, "transaction_aborted", "Fence capability issuance failed.");
  return nonce;
}

async function assertFencedSession(tx: Transaction) {
  const rows = await tx.execute<{ session_user: string }>(sql`select session_user`);
  if (rows[0]?.session_user !== "paperclip_fenced") {
    failure(409, "precondition_cutover_not_enforced", "The reset transaction did not use the fenced role.");
  }
}

async function assertVersionConvergence(tx: Transaction) {
  const rows = await tx
    .select({
      instanceId: applicationInstances.instanceId,
      buildCommit: applicationInstances.buildCommit,
      fenceSupport: applicationInstances.fenceSupport,
    })
    .from(applicationInstances)
    .where(sql`${applicationInstances.lastSeenAt} > clock_timestamp() - interval '60 seconds'`);
  if (rows.length === 0) {
    failure(409, "precondition_cutover_not_enforced", "No current application instance reports fence support.");
  }
  const builds = new Set(rows.map((row) => row.buildCommit));
  if (builds.size !== 1 || rows.some((row) => !row.fenceSupport)) {
    failure(409, "precondition_cutover_not_enforced", "Application instances have not converged on the fenced build.");
  }
}

async function expireAtBoundary(
  tx: Transaction,
  committedAt: Date,
  now?: () => Date,
): Promise<boolean> {
  const rows = now
    ? await tx.execute<{ expired: boolean }>(
      sql`select paperclip_fence.result_is_expired(${committedAt.toISOString()}, ${now().toISOString()}::timestamptz) as expired`,
    )
    : await tx.execute<{ expired: boolean }>(
      sql`select paperclip_fence.result_is_expired(${committedAt.toISOString()}, statement_timestamp()) as expired`,
    );
  return rows[0]?.expired === true;
}

async function findRequest(
  tx: Transaction,
  companyId: string,
  agentId: string,
  requestId: string,
) {
  return tx
    .select({
      requestId: agentSessionResetRequests.requestId,
      requestHash: agentSessionResetRequests.requestHash,
      state: agentSessionResetRequests.state,
      resultJson: agentSessionResetRequests.resultJson,
      committedAt: agentSessionResetRequests.committedAt,
    })
    .from(agentSessionResetRequests)
    .where(
      and(
        eq(agentSessionResetRequests.companyId, companyId),
        eq(agentSessionResetRequests.agentId, agentId),
        eq(agentSessionResetRequests.requestId, requestId),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

async function findTombstone(
  tx: Transaction,
  companyId: string,
  agentId: string,
  requestId: string,
) {
  return tx
    .select({
      requestId: agentSessionResetRequestTombstones.requestId,
      requestHash: agentSessionResetRequestTombstones.requestHash,
      committedAt: agentSessionResetRequestTombstones.committedAt,
    })
    .from(agentSessionResetRequestTombstones)
    .where(
      and(
        eq(agentSessionResetRequestTombstones.companyId, companyId),
        eq(agentSessionResetRequestTombstones.agentId, agentId),
        eq(agentSessionResetRequestTombstones.requestId, requestId),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

async function assertNoLiveWork(tx: Transaction, companyId: string, agentId: string) {
  const runs = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId),
        inArray(heartbeatRuns.status, LIVE_RUN_STATUSES),
      ),
    )
    .limit(1);
  if (runs.length > 0) {
    failure(409, "precondition_live_or_queued_work", "The agent has live or queued work.");
  }
  const wakes = await tx
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, agentId),
        inArray(agentWakeupRequests.status, LIVE_WAKE_STATUSES),
      ),
    )
    .limit(1);
  if (wakes.length > 0) {
    failure(409, "precondition_live_or_queued_work", "The agent has a claimable wake request.");
  }
}

function assertExpectedInputShape(input: GuardedSessionResetInput) {
  if (input.taskKeys.length !== GUARDED_SESSION_RESET_TARGETS.length) {
    failure(409, "precondition_target_set", "The request must contain exactly ten target task keys.");
  }
  if (new Set(input.taskKeys).size !== GUARDED_SESSION_RESET_TARGETS.length) {
    failure(409, "precondition_target_set", "The request contains a duplicate target task key.");
  }
  if (!input.taskKeys.every((taskKey) => TARGET_KEYS.has(taskKey))) {
    failure(409, "precondition_target_set", "The request contains an unknown target task key.");
  }
  if (input.expectedTaskSessionIds.length !== 10 || input.expectedSessionDisplayIds.length !== 10) {
    failure(409, "precondition_target_set", "The expected row and display ID sets must each contain ten entries.");
  }
}

async function verifyPostconditions(
  tx: Transaction,
  companyId: string,
  agentId: string,
  adapterType: string,
  expectedRowIds: readonly string[],
  epochBefore: number,
  agentStatus: string,
  lifecycleState: string,
  lifecycleVersion: number,
) {
  const remaining = await tx
    .select({ id: agentTaskSessions.id, taskKey: agentTaskSessions.taskKey })
    .from(agentTaskSessions)
    .where(
      and(
        eq(agentTaskSessions.companyId, companyId),
        eq(agentTaskSessions.agentId, agentId),
        eq(agentTaskSessions.adapterType, adapterType),
        inArray(agentTaskSessions.id, [...expectedRowIds]),
      ),
    );
  if (remaining.length !== 0) {
    failure(503, "transaction_aborted", "Postcondition failed: target session rows remain.", {
      state: "indeterminate",
    });
  }

  const runtime = await tx
    .select({
      sessionId: agentRuntimeState.sessionId,
      lastErrorIsNull: sql<boolean>`${agentRuntimeState.lastError} is null`.as("last_error_is_null"),
    })
    .from(agentRuntimeState)
    .where(and(eq(agentRuntimeState.companyId, companyId), eq(agentRuntimeState.agentId, agentId)))
    .then((rows) => rows[0] ?? null);
  if (!runtime || runtime.sessionId !== null || runtime.lastErrorIsNull !== true) {
    failure(503, "transaction_aborted", "Postcondition failed: runtime pointer was not cleared.", {
      state: "indeterminate",
    });
  }

  const agent = await tx
    .select({
      sessionResetEpoch: agents.sessionResetEpoch,
      status: agents.status,
      lifecycleState: agents.lifecycleState,
      lifecycleVersion: agents.lifecycleVersion,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
    .then((rows) => rows[0] ?? null);
  if (!agent
    || agent.sessionResetEpoch !== epochBefore + 1
    || agent.status !== agentStatus
    || agent.lifecycleState !== lifecycleState
    || agent.lifecycleVersion !== lifecycleVersion) {
    failure(503, "transaction_aborted", "Postcondition failed: agent epoch or lifecycle changed unexpectedly.", {
      state: "indeterminate",
    });
  }

  const audit = await tx
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.agentId, agentId),
        eq(activityLog.action, "agent.runtime_session_reset_sessions"),
      ),
    );
  if (audit.length !== 1) {
    failure(503, "transaction_aborted", "Postcondition failed: audit row count is not exactly one.", {
      state: "indeterminate",
    });
  }

}

export function createGuardedSessionResetService(
  _db: Db,
  options: GuardedSessionResetOptions = {},
) {
  return {
    async resetSessions(input: {
      agentId: string;
      companyId: string;
      actorType: "user";
      actorId: string;
      request: GuardedSessionResetInput;
    }): Promise<GuardedSessionResetResult> {
      if (input.agentId !== GUARDED_SESSION_RESET_AGENT_ID) {
        failure(409, "precondition_agent_state", "This route is bound to the approved agent only.");
      }
      assertExpectedInputShape(input.request);
      const normalized = normalizeInput(input.request);
      const hash = requestHash(normalized);
      const fencedDb = resolveFencedDb(options);

      return fencedDb.transaction(async (tx) => {
        const lockTimeoutMs = Math.max(1, Math.floor(options.lockTimeoutMs ?? 5000));
        await tx.execute(sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`);
        await tx.execute(sql`set local statement_timeout = '30s'`);

        await assertFencedSession(tx);
        await acquireAgentSessionFenceLock(tx as unknown as Db, input.companyId, input.agentId);

        const agent = await tx
          .select({
            id: agents.id,
            companyId: agents.companyId,
            status: agents.status,
            lifecycleState: agents.lifecycleState,
            lifecycleVersion: agents.lifecycleVersion,
            adapterType: agents.adapterType,
            sessionResetEpoch: agents.sessionResetEpoch,
          })
          .from(agents)
          .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!agent) {
          failure(409, "precondition_agent_state", "The agent was not found in the company.");
        }

        const nonce = await readCapability(tx, input.companyId, input.agentId);
        await setLocal(tx, "paperclip.agent_session_fence", `${input.companyId}:${input.agentId}:${nonce}`);

        try {
          await tx.execute(
            sql`select paperclip_fence.assert_fence_integrity(${input.companyId}::uuid, ${input.agentId}::uuid)`,
          );
        } catch (error) {
          const code = (error as { code?: string; cause?: { code?: string } }).code
            ?? (error as { cause?: { code?: string } }).cause?.code;
          if (code === "PC002") {
            failure(409, "precondition_cutover_not_enforced", "The database fence is not in the enforced state.");
          }
          throw error;
        }
        await assertVersionConvergence(tx);

        const existing = await findRequest(tx, input.companyId, input.agentId, normalized.requestId);
        if (existing) {
          if (existing.requestHash !== hash) {
            failure(409, "idempotency_key_reuse", "The request id was reused with different request content.");
          }
          if (existing.state !== "committed") {
            failure(503, "request_indeterminate", "The prior request is indeterminate; reconcile before retrying.", {
              state: "indeterminate",
            });
          }
          if (await expireAtBoundary(tx, existing.committedAt, options.now)) {
            failure(409, "idempotency_result_expired", "The stored result is expired; reconcile by request id.", {
              state: "indeterminate",
              committedAt: resultClock(existing.committedAt),
            });
          }
          return existing.resultJson as GuardedSessionResetResult;
        }

        const tombstone = await findTombstone(tx, input.companyId, input.agentId, normalized.requestId);
        if (tombstone) {
          failure(409, "idempotency_result_expired", "The stored result is expired; reconcile by request id.", {
            state: "indeterminate",
            committedAt: resultClock(tombstone.committedAt),
          });
        }

        const clockRows = await tx.execute<{ now: Date }>(sql`select now() as now`);
        const serverNow = clockRows[0]?.now ? new Date(clockRows[0].now) : options.now?.() ?? new Date();
        const clientCreatedAt = new Date(normalized.clientCreatedAt);
        if (
          Number.isNaN(clientCreatedAt.getTime())
          || clientCreatedAt.getTime() < serverNow.getTime() - RETRY_WINDOW_MS
          || clientCreatedAt.getTime() > serverNow.getTime() + FUTURE_SKEW_MS
        ) {
          failure(409, "request_outside_retry_window", "The client-created timestamp is outside the accepted retry window.");
        }

        if (
          agent.status !== normalized.expectedStatus
          || agent.lifecycleState !== normalized.expectedLifecycleState
          || agent.lifecycleVersion !== normalized.expectedLifecycleVersion
          || agent.adapterType !== GUARDED_SESSION_RESET_ADAPTER_TYPE
          || agent.sessionResetEpoch !== normalized.expectedSessionResetEpoch
        ) {
          failure(409, "precondition_agent_state", "The agent status, lifecycle, adapter, or epoch precondition failed.");
        }

        await assertNoLiveWork(tx, input.companyId, input.agentId);

        const issueRows = await tx
          .select({
            id: issues.id,
            identifier: issues.identifier,
            status: issues.status,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, input.companyId),
              inArray(issues.id, normalized.taskKeys),
            ),
          )
          .orderBy(asc(issues.id))
          .for("update");
        if (issueRows.length !== 10 || new Set(issueRows.map((row) => row.id)).size !== 10) {
          failure(409, "precondition_target_set", "The exact ten target issues were not found.");
        }
        if (issueRows.some((row) => row.status !== "done")) {
          failure(409, "precondition_target_set", "At least one target issue is not done.");
        }

        const issueById = new Map(issueRows.map((row) => [row.id, row]));
        const expectedByTaskKey = new Map(
          normalized.taskKeys.map((taskKey, index) => [
            taskKey,
            {
              rowId: normalized.expectedTaskSessionIds[index],
              displayId: normalized.expectedSessionDisplayIds[index],
            },
          ]),
        );
        const aliases = new Set<string>([...normalized.taskKeys]);
        for (const issue of issueRows) {
          const identifier = issue.identifier?.toUpperCase();
          if (identifier) aliases.add(identifier);
        }

        const sessionRows = await tx
          .select({
            id: agentTaskSessions.id,
            taskKey: agentTaskSessions.taskKey,
            sessionDisplayId: agentTaskSessions.sessionDisplayId,
          })
          .from(agentTaskSessions)
          .where(
            and(
              eq(agentTaskSessions.companyId, input.companyId),
              eq(agentTaskSessions.agentId, input.agentId),
              eq(agentTaskSessions.adapterType, GUARDED_SESSION_RESET_ADAPTER_TYPE),
              inArray(agentTaskSessions.taskKey, [...aliases]),
            ),
          )
          .orderBy(asc(agentTaskSessions.id))
          .for("update");
        if (sessionRows.length !== 10) {
          failure(409, "precondition_target_set", "The exact ten target session rows were not found.");
        }

        const rowByIssue = new Map<string, (typeof sessionRows)[number]>();
        for (const session of sessionRows) {
          const directIssue = issueById.get(session.taskKey);
          const aliasIssue = issueRows.find(
            (issue) => issue.identifier?.toUpperCase() === session.taskKey.toUpperCase(),
          );
          const issue = directIssue ?? aliasIssue;
          if (!issue) {
            failure(409, "precondition_target_set", "A session row does not resolve to a target issue.");
          }
          if (rowByIssue.has(issue.id)) {
            failure(409, "precondition_target_set", "An alias-only sibling row is present.");
          }
          rowByIssue.set(issue.id, session);
          const expected = expectedByTaskKey.get(issue.id);
          if (!expected || session.id !== expected.rowId) {
            failure(409, "precondition_row_mismatch", "A target session row id does not match the expected row id.");
          }
          if (session.sessionDisplayId !== expected.displayId) {
            failure(409, "precondition_row_mismatch", "A target session display id does not match the expected display id.");
          }
        }
        if (rowByIssue.size !== 10) {
          failure(409, "precondition_target_set", "The exact one-row-per-target set was not found.");
        }

        const runtime = await tx
          .select({
            adapterType: agentRuntimeState.adapterType,
            sessionId: agentRuntimeState.sessionId,
          })
          .from(agentRuntimeState)
          .where(and(eq(agentRuntimeState.companyId, input.companyId), eq(agentRuntimeState.agentId, input.agentId)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!runtime
          || runtime.adapterType !== GUARDED_SESSION_RESET_ADAPTER_TYPE
          || runtime.sessionId !== normalized.expectedRuntimeSessionId) {
          failure(409, "precondition_runtime_state", "The runtime session pointer does not match the expected value.");
        }

        const committedAt = new Date();
        const auditId = randomUUID();
        const afterEpoch = agent.sessionResetEpoch + 1;
        const result: GuardedSessionResetResult = {
          requestId: normalized.requestId,
          taskKeys: [...normalized.taskKeys],
          deletedTaskSessionIds: [...normalized.expectedTaskSessionIds],
          clearedTaskSessions: 10,
          sessionResetEpochBefore: agent.sessionResetEpoch,
          sessionResetEpochAfter: afterEpoch,
          lifecycleVersion: agent.lifecycleVersion,
          status: "paused",
          auditId,
          committedAt: committedAt.toISOString(),
        };

        await tx.insert(agentSessionResetRequests).values({
          companyId: input.companyId,
          agentId: input.agentId,
          requestId: normalized.requestId,
          requestHash: hash,
          state: "committed",
          resultJson: result,
          actorType: input.actorType,
          actorId: input.actorId,
          committedAt,
        });
        await tx.insert(agentSessionResetRequestTombstones).values({
          companyId: input.companyId,
          agentId: input.agentId,
          requestId: normalized.requestId,
          requestHash: hash,
          committedAt,
          tombstonedAt: committedAt,
        });

        const deleted = await tx
          .delete(agentTaskSessions)
          .where(
            and(
              eq(agentTaskSessions.companyId, input.companyId),
              eq(agentTaskSessions.agentId, input.agentId),
              eq(agentTaskSessions.adapterType, GUARDED_SESSION_RESET_ADAPTER_TYPE),
              inArray(agentTaskSessions.id, [...normalized.expectedTaskSessionIds]),
            ),
          )
          .returning({ id: agentTaskSessions.id });
        const deletedIds = new Set(deleted.map((row) => row.id));
        if (deleted.length !== 10
          || normalized.expectedTaskSessionIds.some((rowId) => !deletedIds.has(rowId))) {
          failure(409, "precondition_delete_count", "The exact ten-row delete postcondition failed.");
        }

        const runtimeWhere = runtime.sessionId === null
          ? and(
              eq(agentRuntimeState.companyId, input.companyId),
              eq(agentRuntimeState.agentId, input.agentId),
              isNull(agentRuntimeState.sessionId),
            )
          : and(
              eq(agentRuntimeState.companyId, input.companyId),
              eq(agentRuntimeState.agentId, input.agentId),
              eq(agentRuntimeState.sessionId, runtime.sessionId),
            );
        const runtimeUpdated = await tx
          .update(agentRuntimeState)
          .set({ sessionId: null, lastError: null, updatedAt: committedAt })
          .where(runtimeWhere)
          .returning({ agentId: agentRuntimeState.agentId });
        if (runtimeUpdated.length !== 1) {
          failure(409, "precondition_runtime_state", "The runtime pointer changed during the reset.");
        }

        const agentUpdated = await tx
          .update(agents)
          .set({
            sessionResetEpoch: sql`${agents.sessionResetEpoch} + 1`,
          })
          .where(
            and(
              eq(agents.companyId, input.companyId),
              eq(agents.id, input.agentId),
              eq(agents.sessionResetEpoch, agent.sessionResetEpoch),
            ),
          )
          .returning({ sessionResetEpoch: agents.sessionResetEpoch });
        if (agentUpdated.length !== 1 || agentUpdated[0].sessionResetEpoch !== afterEpoch) {
          failure(409, "precondition_agent_state", "The agent epoch changed during the reset.");
        }

        await tx.insert(activityLog).values({
          id: auditId,
          companyId: input.companyId,
          actorType: input.actorType,
          actorId: input.actorId,
          action: "agent.runtime_session_reset_sessions",
          entityType: "agent",
          entityId: input.agentId,
          agentId: input.agentId,
          details: {
            requestId: normalized.requestId,
            taskKeys: [...normalized.taskKeys],
            deletedTaskSessionIds: [...normalized.expectedTaskSessionIds],
            clearedTaskSessions: 10,
            sessionResetEpochBefore: agent.sessionResetEpoch,
            sessionResetEpochAfter: afterEpoch,
            lifecycleVersion: agent.lifecycleVersion,
          },
        });

        await verifyPostconditions(
          tx,
          input.companyId,
          input.agentId,
          GUARDED_SESSION_RESET_ADAPTER_TYPE,
          normalized.expectedTaskSessionIds,
          agent.sessionResetEpoch,
          agent.status,
          agent.lifecycleState,
          agent.lifecycleVersion,
        );

        return result;
      });
    },
  };
}
