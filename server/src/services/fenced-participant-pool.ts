import { AsyncLocalStorage } from "node:async_hooks";
import { getTableName, sql, type SQL } from "drizzle-orm";
import { adoptDatabaseClientIdentity, createDb, type Db } from "@paperclipai/db";

export const FENCED_PARTICIPANT_SUPPORT = true;
export const FENCED_PARTICIPANT_HEARTBEAT_SUPPORT = "paperclip.fenced-participant.v1";

const PROTECTED_TABLES = new Set([
  "heartbeat_runs",
  "agent_wakeup_requests",
  "agent_task_sessions",
  "agent_runtime_state",
]);

export class FencedParticipantError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FencedParticipantError";
    this.code = code;
  }
}

export type LockedAgentSessionFence = {
  agentId: string;
  companyId: string;
  status: string | null;
  lifecycleState: string | null;
  lifecycleVersion: number;
  sessionResetEpoch: number;
  sessionWriteGuard: string;
  terminatedAt: Date | string | null;
  nonce: string;
  /** False only for the legacy test-double/mock rollback path where no real agent row could be read. */
  authoritative: boolean;
};

export type FenceTarget = {
  companyId?: string | null;
  agentId?: string | null;
  runId?: string | null;
  wakeupId?: string | null;
};

export type AgentFenceTarget = {
  companyId: string;
  agentId: string;
};

export type FencedParticipantPool = {
  url: string;
  db: Db;
  maxConnections: number;
  applicationName: string;
  close(): Promise<void>;
};

export type FencedParticipantPoolOptions = {
  url?: string;
  db?: Db;
  maxConnections?: number;
  applicationName?: string;
};

type FenceContext = {
  tx?: Db;
  fence?: LockedAgentSessionFence;
  pool?: FencedParticipantPool;
  fenceTransactions?: boolean;
  target?: FenceTarget;
  lockedAgentTargets?: Set<string>;
};

const fenceContext = new AsyncLocalStorage<FenceContext>();

const fencedAwareDbs = new WeakSet<object>();
let sharedPool: FencedParticipantPool | null = null;
let sharedPoolUrl: string | null = null;
let sharedPoolVerified = false;
let sharedPoolExplicitlyConfigured = false;

export function createFencedParticipantPool(
  options: FencedParticipantPoolOptions = {},
): FencedParticipantPool | null {
  const url = options.db ? (options.url ?? "injected://fenced") : (options.url ?? process.env.PAPERCLIP_FENCED_DATABASE_URL)?.trim();
  if (!options.db && !url) return null;
  const maxConnections = options.maxConnections ?? 8;
  const applicationName = options.applicationName ?? "paperclip-fenced-participant";
  const db = options.db ?? createDb(url!, {
    maxConnections,
    applicationName,
    prepare: false,
  });
  return {
    url: url!,
    db,
    maxConnections,
    applicationName,
    async close() {
      if (options.db) return;
      const client = (db as unknown as { $client?: { end?: (opts?: { timeout?: number }) => Promise<void> } }).$client;
      await client?.end?.({ timeout: 1 }).catch(() => undefined);
    },
  };
}

export async function verifyFencedParticipantPoolReady(pool: FencedParticipantPool): Promise<boolean> {
  try {
    const rows = await pool.db.execute<{ role: string }>(sql`select session_user::text as role`);
    return rows[0]?.role === "paperclip_fenced";
  } catch {
    return false;
  }
}

/**
 * True only inside a transaction whose session role is the least-privilege
 * fenced participant login. Capability-sensitive paths use this to fail closed
 * deterministically instead of surfacing a PostgreSQL privilege error (42501).
 */
export async function isFencedParticipantSession(tx: Db): Promise<boolean> {
  if (typeof (tx as { execute?: unknown }).execute !== "function") return false;
  const rows = await tx.execute<{ session_user: string }>(sql`select session_user::text as session_user`);
  return rows[0]?.session_user === "paperclip_fenced";
}

/**
 * Only a pool whose runtime role authenticated as paperclip_fenced is exposed
 * to runtime consumers. A configured-but-unverified pool is disabled until
 * verification succeeds, so fence_support, wrappers, heartbeats, and writers
 * all agree on fail-closed state.
 */
export function getSharedFencedParticipantPool(): FencedParticipantPool | null {
  if (sharedPoolVerified && sharedPool) return sharedPool;
  if (sharedPool || sharedPoolExplicitlyConfigured) return null;
  const url = process.env.PAPERCLIP_FENCED_DATABASE_URL?.trim() ?? "";
  if (!url) return null;
  sharedPool = createFencedParticipantPool({ url });
  sharedPoolUrl = sharedPool ? url : null;
  sharedPoolVerified = false;
  sharedPoolExplicitlyConfigured = true;
  return null;
}

export function isSharedFencedParticipantPoolVerified(): boolean {
  return sharedPoolVerified && sharedPool !== null;
}

export function configureSharedFencedParticipantPool(
  pool: FencedParticipantPool | null,
  options?: { verified?: boolean },
): void {
  sharedPool = pool;
  sharedPoolUrl = pool ? pool.url : null;
  sharedPoolVerified = Boolean(pool && options?.verified === true);
  sharedPoolExplicitlyConfigured = true;
}

export async function verifyAndConfigureSharedFencedParticipantPool(
  pool: FencedParticipantPool,
): Promise<boolean> {
  const ready = await verifyFencedParticipantPoolReady(pool);
  configureSharedFencedParticipantPool(pool, { verified: ready });
  if (!ready) await pool.close?.().catch(() => undefined);
  return ready;
}

export async function resetSharedFencedParticipantPoolForTests(): Promise<void> {
  const pool = sharedPool;
  sharedPool = null;
  sharedPoolUrl = null;
  sharedPoolVerified = false;
  sharedPoolExplicitlyConfigured = false;
  await pool?.close?.();
}

export function isProtectedParticipantTable(table: unknown): boolean {
  try {
    return PROTECTED_TABLES.has(getTableName(table as never));
  } catch {
    return false;
  }
}

export function isRunEpochStale(
  runEpoch: number | bigint | null | undefined,
  fence: Pick<LockedAgentSessionFence, "sessionResetEpoch">,
): boolean {
  return Number(runEpoch ?? 0) < Number(fence.sessionResetEpoch ?? 0);
}

export function getActiveFencedTransaction(): { tx: Db; fence: LockedAgentSessionFence } | null {
  const ctx = fenceContext.getStore();
  return ctx?.tx && ctx.fence ? { tx: ctx.tx, fence: ctx.fence } : null;
}

export async function getFencedTransactionIdentity(tx: Db): Promise<{
  sessionUser: string;
  backendPid: number;
  xactId: string;
}> {
  const rows = await tx.execute<{ session_user: string; backend_pid: number; xact_id: string }>(sql`
    select session_user::text as session_user, pg_backend_pid() as backend_pid, pg_current_xact_id()::text as xact_id
  `);
  const row = rows[0];
  if (!row) throw new FencedParticipantError("fenced_identity_unavailable", "Fenced transaction identity is unavailable.");
  return {
    sessionUser: row.session_user,
    backendPid: Number(row.backend_pid),
    xactId: row.xact_id,
  };
}

function agentFenceLockKey(companyId: string, agentId: string): string {
  return `paperclip.agent_session_fence:${companyId}:${agentId}`;
}

function agentFenceTargetKey(companyId: string, agentId: string): string {
  return `${companyId}:${agentId}`;
}

function uniqueAgentFenceTargets(targets: AgentFenceTarget[]): AgentFenceTarget[] {
  const unique = new Map<string, AgentFenceTarget>();
  for (const target of targets) {
    if (!target.companyId || !target.agentId) continue;
    unique.set(agentFenceTargetKey(target.companyId, target.agentId), target);
  }
  return [...unique.values()];
}

function lockedAgentTargetKeys(targets: AgentFenceTarget[]): Set<string> {
  return new Set(uniqueAgentFenceTargets(targets).map((target) =>
    agentFenceTargetKey(target.companyId, target.agentId)));
}

export async function acquireAgentSessionFenceLock(
  tx: Db,
  companyId: string,
  agentId: string,
): Promise<void> {
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${agentFenceLockKey(companyId, agentId)}, 0))
  `);
}

/**
 * Acquire per-agent fence advisory locks in deterministic lock-key order so a
 * transaction that spans more than one agent cannot deadlock with another
 * multi-agent fence or a guarded reset.
 */
export async function acquireAgentSessionFenceLocks(
  tx: Db,
  targets: AgentFenceTarget[],
): Promise<void> {
  const ordered = uniqueAgentFenceTargets(targets)
    .sort((left, right) => {
      const leftKey = agentFenceLockKey(left.companyId, left.agentId);
      const rightKey = agentFenceLockKey(right.companyId, right.agentId);
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    });
  for (const target of ordered) {
    await acquireAgentSessionFenceLock(tx, target.companyId, target.agentId);
  }
}

async function issueCapabilityNonce(tx: Db, companyId: string, agentId: string): Promise<string> {
  const rows = await tx.execute<{ nonce: string }>(sql`
    select paperclip_fence.issue_capability(${companyId}::uuid, ${agentId}::uuid) as nonce
  `);
  const nonce = rows[0]?.nonce;
  if (!nonce) {
    throw new FencedParticipantError("capability_issue_failed", "Fence capability issuance returned no nonce.");
  }
  return nonce;
}

async function applyFenceCapabilityGuc(
  tx: Db,
  companyId: string,
  agentId: string,
  nonce: string,
): Promise<void> {
  await tx.execute(sql`
    select set_config('paperclip.agent_session_fence', ${`${companyId}:${agentId}:${nonce}`}, true)
  `);
}

export async function issueCapabilityForAgent(
  tx: Db,
  companyId: string,
  agentId: string,
): Promise<string> {
  const nonce = await issueCapabilityNonce(tx, companyId, agentId);
  await applyFenceCapabilityGuc(tx, companyId, agentId, nonce);
  return nonce;
}

type AgentFenceRow = {
  id: string;
  company_id: string;
  status: string | null;
  lifecycle_state: string | null;
  lifecycle_version: number | string;
  session_reset_epoch: number | string;
  session_write_guard: string;
  terminated_at: Date | string | null;
};

async function readAgentFenceRow(
  tx: Db,
  companyId: string,
  agentId: string,
): Promise<AgentFenceRow | null> {
  const rows = await tx.execute<AgentFenceRow>(sql`
    select id, company_id, status, lifecycle_state, lifecycle_version,
           session_reset_epoch, session_write_guard,
           case when lifecycle_state in ('terminated', 'rejected') then updated_at else null end as terminated_at
    from public.agents
    where id = ${agentId}::uuid and company_id = ${companyId}::uuid
  `);
  return rows[0] ?? null;
}

function fenceFromRow(row: AgentFenceRow, nonce: string): LockedAgentSessionFence {
  return {
    agentId: row.id,
    companyId: row.company_id,
    status: row.status,
    lifecycleState: row.lifecycle_state,
    lifecycleVersion: Number(row.lifecycle_version ?? 0),
    sessionResetEpoch: Number(row.session_reset_epoch ?? 0),
    sessionWriteGuard: row.session_write_guard,
    terminatedAt: row.terminated_at ?? null,
    nonce,
    authoritative: true,
  };
}

/**
 * Acquire the per-agent fence advisory lock, issue the private capability, and
 * install its transaction-local GUC. The advisory lock serializes fenced
 * transactions and guarded session resets for one agent without taking a row
 * lock that would invert the application's company/issue/agent lock order.
 */
export async function lockAgentSessionFence(
  tx: Db,
  companyId: string,
  agentId: string,
  options?: { serializeAgent?: boolean },
): Promise<LockedAgentSessionFence> {
  const roleRows = await tx.execute<{ session_user: string }>(sql`select session_user::text as session_user`);
  if (roleRows[0]?.session_user !== "paperclip_fenced") {
    throw new FencedParticipantError(
      "fenced_role_required",
      "Participant fence transactions require the paperclip_fenced login role.",
    );
  }
  if (options?.serializeAgent !== false) {
    await acquireAgentSessionFenceLock(tx, companyId, agentId);
  }
  const row = await readAgentFenceRow(tx, companyId, agentId);
  if (!row) {
    throw new FencedParticipantError(
      "agent_not_found",
      `Agent ${agentId} was not found in company ${companyId}.`,
    );
  }
  const nonce = await issueCapabilityForAgent(tx, companyId, agentId);
  return fenceFromRow(row, nonce);
}

async function resolveFenceTarget(db: Db, target: FenceTarget): Promise<{ companyId: string; agentId: string }> {
  if (target.companyId && target.agentId) {
    return { companyId: target.companyId, agentId: target.agentId };
  }
  if (target.agentId) {
    const rows = await db.execute<{ company_id: string }>(sql`
      select company_id::text as company_id from public.agents where id = ${target.agentId}::uuid limit 1
    `);
    const companyId = rows[0]?.company_id;
    if (companyId) return { companyId, agentId: target.agentId };
  }
  if (target.runId) {
    const rows = await db.execute<{ company_id: string; agent_id: string }>(sql`
      select company_id::text as company_id, agent_id::text as agent_id
      from public.heartbeat_runs where id = ${target.runId}::uuid limit 1
    `);
    if (rows[0]?.company_id && rows[0]?.agent_id) {
      return { companyId: rows[0].company_id, agentId: rows[0].agent_id };
    }
  }
  if (target.wakeupId) {
    const rows = await db.execute<{ company_id: string; agent_id: string }>(sql`
      select company_id::text as company_id, agent_id::text as agent_id
      from public.agent_wakeup_requests where id = ${target.wakeupId}::uuid limit 1
    `);
    if (rows[0]?.company_id && rows[0]?.agent_id) {
      return { companyId: rows[0].company_id, agentId: rows[0].agent_id };
    }
  }
  throw new FencedParticipantError(
    "fence_target_unresolved",
    "A fenced participant transaction requires a resolvable company and agent.",
  );
}

async function setFenceTimeouts(tx: Db, options?: { lockTimeoutMs?: number; statementTimeoutMs?: number }) {
  const lockTimeoutMs = Math.max(1, options?.lockTimeoutMs ?? 10_000);
  const statementTimeoutMs = Math.max(1, options?.statementTimeoutMs ?? 60_000);
  await tx.execute(sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`);
  await tx.execute(sql`select set_config('statement_timeout', ${`${statementTimeoutMs}ms`}, true)`);
}

const legacySuperuserCache = new WeakMap<object, Promise<boolean>>();

async function isLegacySuperuserDb(db: Db): Promise<boolean> {
  const key = db as unknown as object;
  let pending = legacySuperuserCache.get(key);
  if (!pending) {
    // Unit-test doubles and in-memory facades have no Postgres execute(). They
    // are not production database clients; preserve the legacy rollback path
    // for them instead of issuing a query that cannot exist.
    if (typeof (db as { execute?: unknown }).execute !== "function") return true;
    pending = db
      .execute<{ superuser: boolean }>(sql`
        select coalesce((select rolsuper from pg_roles where rolname = current_user), false) as superuser
      `)
      .then((rows) => rows[0]?.superuser === true)
      .catch(() => false);
    legacySuperuserCache.set(key, pending);
  }
  return pending;
}

async function resolveLegacyFence(
  tx: Db,
  target: FenceTarget,
  options?: { serializeAgent?: boolean; prelockAgents?: AgentFenceTarget[] },
): Promise<LockedAgentSessionFence> {
  const fallback: LockedAgentSessionFence = {
    agentId: target.agentId ?? "",
    companyId: target.companyId ?? "",
    status: null,
    lifecycleState: null,
    lifecycleVersion: 0,
    sessionResetEpoch: 0,
    sessionWriteGuard: "observe",
    terminatedAt: null,
    nonce: "",
    authoritative: false,
  };
  if (typeof (tx as { execute?: unknown }).execute !== "function") return fallback;
  let companyId = target.companyId ?? null;
  let agentId = target.agentId ?? null;
  if (!companyId || !agentId) {
    if (target.agentId) {
      const rows = await tx.execute<{ company_id: string }>(sql`
        select company_id::text as company_id from public.agents where id = ${target.agentId}::uuid limit 1
      `);
      if (rows[0]?.company_id) companyId = rows[0].company_id;
    } else if (target.runId) {
      const rows = await tx.execute<{ company_id: string; agent_id: string }>(sql`
        select company_id::text as company_id, agent_id::text as agent_id
        from public.heartbeat_runs where id = ${target.runId}::uuid limit 1
      `);
      if (rows[0]?.company_id && rows[0]?.agent_id) {
        companyId = rows[0].company_id;
        agentId = rows[0].agent_id;
      }
    } else if (target.wakeupId) {
      const rows = await tx.execute<{ company_id: string; agent_id: string }>(sql`
        select company_id::text as company_id, agent_id::text as agent_id
        from public.agent_wakeup_requests where id = ${target.wakeupId}::uuid limit 1
      `);
      if (rows[0]?.company_id && rows[0]?.agent_id) {
        companyId = rows[0].company_id;
        agentId = rows[0].agent_id;
      }
    }
  }
  if (!companyId || !agentId) return fallback;
  if (options?.serializeAgent !== false) {
    await acquireAgentSessionFenceLocks(tx, [
      { companyId, agentId },
      ...(options?.prelockAgents ?? []),
    ]);
  }
  const row = await readAgentFenceRow(tx, companyId, agentId);
  if (!row) return { ...fallback, agentId, companyId, authoritative: true };
  return { ...fenceFromRow(row, ""), nonce: "" };
}

export async function fencedTransaction<T>(
  db: Db,
  target: FenceTarget,
  fn: (tx: Db, fence: LockedAgentSessionFence) => Promise<T>,
  options?: {
    lockTimeoutMs?: number;
    statementTimeoutMs?: number;
    requireFence?: boolean;
    serializeAgent?: boolean;
    prelockAgents?: AgentFenceTarget[];
  },
): Promise<T> {
  const active = fenceContext.getStore();
  const dbIsTransaction = Boolean(
    db && typeof db === "object" && "nestedIndex" in (db as unknown as object),
  );
  const sameActiveTransaction = Boolean(active?.tx && active.fence && (
    db === active.tx
    || !dbIsTransaction
    || (
      typeof (db as { session?: unknown }).session === "object"
      && (db as { session?: unknown }).session === (active.tx as unknown as { session?: unknown }).session
    )
  ));
  if (sameActiveTransaction && active?.tx && active.fence) {
    const resolvedNested = await resolveFenceTarget(active.tx, target);
    if (
      resolvedNested.companyId === active.fence.companyId
      && resolvedNested.agentId === active.fence.agentId
    ) {
      return fn(active.tx, active.fence);
    }
    // Cross-agent work inside an active fenced transaction (for example
    // cancelling a reassigned agent's stale scheduled retry) runs with its own
    // capability in the same transaction. The nested agent must already be in
    // the outer transaction's sorted prelock set; acquiring a lock lazily here
    // would violate lock-key order and could deadlock with a guarded reset.
    const nestedKey = agentFenceTargetKey(resolvedNested.companyId, resolvedNested.agentId);
    if (!active.lockedAgentTargets?.has(nestedKey)) {
      throw new FencedParticipantError(
        "fence_target_not_prelocked",
        `Cross-agent fenced target ${resolvedNested.agentId} was not included in the outer sorted fence lock set.`,
      );
    }
    if (!active.pool || !active.fence.nonce) {
      if (typeof (active.tx as { execute?: unknown }).execute !== "function") {
        return fn(active.tx, {
          agentId: resolvedNested.agentId,
          companyId: resolvedNested.companyId,
          status: null,
          lifecycleState: null,
          lifecycleVersion: 0,
          sessionResetEpoch: 0,
          sessionWriteGuard: "observe",
          terminatedAt: null,
          nonce: "",
          authoritative: false,
        });
      }
      const row = await readAgentFenceRow(active.tx, resolvedNested.companyId, resolvedNested.agentId);
      if (!row) {
        throw new FencedParticipantError(
          "agent_not_found",
          `Agent ${resolvedNested.agentId} was not found in company ${resolvedNested.companyId}.`,
        );
      }
      const nestedFence = { ...fenceFromRow(row, ""), nonce: "" };
      return fenceContext.run(
        { ...active, fence: nestedFence, target: resolvedNested },
        () => fn(active.tx!, nestedFence),
      );
    }
    const row = await readAgentFenceRow(active.tx, resolvedNested.companyId, resolvedNested.agentId);
    if (!row) {
      throw new FencedParticipantError(
        "agent_not_found",
        `Agent ${resolvedNested.agentId} was not found in company ${resolvedNested.companyId}.`,
      );
    }
    const nestedNonce = await issueCapabilityNonce(active.tx, resolvedNested.companyId, resolvedNested.agentId);
    await applyFenceCapabilityGuc(active.tx, resolvedNested.companyId, resolvedNested.agentId, nestedNonce);
    const nestedFence = fenceFromRow(row, nestedNonce);
    try {
      return await fenceContext.run(
        { ...active, fence: nestedFence, target: resolvedNested },
        () => fn(active.tx!, nestedFence),
      );
    } finally {
      try {
        await applyFenceCapabilityGuc(
          active.tx,
          active.fence.companyId,
          active.fence.agentId,
          active.fence.nonce,
        );
      } catch {
        // If the transaction aborted, the capability GUC is discarded with it.
      }
    }
  }
  const pool = getSharedFencedParticipantPool();
  if (!pool) {
    if (options?.requireFence) {
      throw new FencedParticipantError(
        "fenced_pool_unconfigured",
        "PAPERCLIP_FENCED_DATABASE_URL is required for this fenced participant transaction.",
      );
    }
    if (!(await isLegacySuperuserDb(db))) {
      throw new FencedParticipantError(
        "fenced_pool_unconfigured",
        "PAPERCLIP_FENCED_DATABASE_URL is required for a non-superuser runtime; only the legacy superuser rollback path may run without it.",
      );
    }
    return db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const legacyFence = await resolveLegacyFence(tx, target, {
        serializeAgent: options?.serializeAgent,
        prelockAgents: options?.prelockAgents,
      });
      const lockedTargets = options?.serializeAgent === false
        ? new Set<string>()
        : lockedAgentTargetKeys([
            { companyId: legacyFence.companyId, agentId: legacyFence.agentId },
            ...(options?.prelockAgents ?? []),
          ]);
      return fenceContext.run({
        tx,
        fence: legacyFence,
        fenceTransactions: true,
        lockedAgentTargets: lockedTargets,
      }, () => fn(tx, legacyFence));
    });
  }
  const resolved = await resolveFenceTarget(db, target);
  return pool.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    await setFenceTimeouts(tx, options);
    const prelockTargets = options?.serializeAgent === false
      ? []
      : [
          { companyId: resolved.companyId, agentId: resolved.agentId },
          ...(options?.prelockAgents ?? []),
        ];
    if (prelockTargets.length > 0) {
      await acquireAgentSessionFenceLocks(tx, prelockTargets);
    }
    const fence = await lockAgentSessionFence(tx, resolved.companyId, resolved.agentId, {
      serializeAgent: false,
    });
    return fenceContext.run({
      tx,
      fence,
      pool,
      fenceTransactions: true,
      lockedAgentTargets: lockedAgentTargetKeys(prelockTargets),
    }, () => fn(tx, fence));
  });
}

export function runWithFencedParticipantContext<T>(
  target: FenceTarget,
  fn: () => Promise<T>,
): Promise<T> {
  const existing = fenceContext.getStore();
  if (existing?.tx) return fn();
  return fenceContext.run({ target, fenceTransactions: true }, fn);
}

function builderTableName(builder: unknown): { table: unknown; name: string | null } {
  const config = (builder as { config?: { table?: unknown } } | null)?.config;
  const table = config?.table;
  if (!table) return { table: null, name: null };
  try {
    return { table, name: getTableName(table as never) };
  } catch {
    return { table, name: null };
  }
}

function isQueryBuilder(value: unknown): value is { config?: { table?: unknown }; _prepare?: (...args: unknown[]) => unknown; session?: unknown; authToken?: unknown; execute?: (...args: unknown[]) => Promise<unknown> } {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as { then?: unknown }).then === "function"
    && (typeof (value as { _prepare?: unknown })._prepare === "function"
      || typeof (value as { getSQL?: unknown }).getSQL === "function"),
  );
}

async function executeOnSession(builder: {
  _prepare?: (...args: unknown[]) => { execute: (...args: unknown[]) => Promise<unknown> };
  session?: unknown;
  authToken?: unknown;
  execute?: (...args: unknown[]) => Promise<unknown>;
}, session: unknown, args?: unknown[]): Promise<unknown> {
  if (typeof builder._prepare === "function") {
    const previous = builder.session;
    builder.session = session;
    try {
      const prepared = builder._prepare();
      return await prepared.execute(args?.[0], builder.authToken);
    } finally {
      builder.session = previous;
    }
  }
  if (typeof builder.execute === "function") {
    return await builder.execute(...(args ?? []));
  }
  throw new FencedParticipantError("fenced_query_unpreparable", "Unable to execute a fenced participant query.");
}

function unwrapValue(value: unknown): unknown {
  if (value && typeof value === "object" && "value" in value) return (value as { value: unknown }).value;
  return value;
}

function insertTargets(builder: { config?: { values?: unknown } }): Array<{ companyId: string; agentId: string }> {
  const rawValues = builder.config?.values;
  const values = Array.isArray(rawValues) ? rawValues : [];
  const pairs = new Map<string, { companyId: string; agentId: string }>();
  for (const entry of values) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const companyId = unwrapValue(record.companyId);
    const agentId = unwrapValue(record.agentId);
    if (typeof companyId === "string" && typeof agentId === "string" && companyId && agentId) {
      pairs.set(`${companyId}:${agentId}`, { companyId, agentId });
    }
  }
  return [...pairs.values()];
}

function wrapBuilder<T extends object>(
  appDb: Db,
  builder: T,
  table: unknown,
  operation: "insert" | "update" | "delete" | "select",
): T {
  const { name: tableName } = builderTableName(builder);
  const protectedTable = tableName !== null && PROTECTED_TABLES.has(tableName);
  let proxy: T;

  const run = async (args?: unknown[]): Promise<unknown> => {
    const ctx = fenceContext.getStore();
    if (ctx?.tx) return executeOnSession(builder as never, (ctx.tx as unknown as { session: unknown }).session, args);
    // Reads never require a fence capability and must stay on the general app pool.
    if (!protectedTable || operation === "select") {
      return executeOnSession(builder as never, (builder as { session?: unknown }).session, args);
    }

    const pool = getSharedFencedParticipantPool();
    if (!pool) return executeOnSession(builder as never, (builder as { session?: unknown }).session, args);
    let targets: Array<{ companyId: string; agentId: string }>;
    if (operation === "insert") {
      targets = insertTargets(builder as never);
      if (targets.length === 0) {
        const config = (builder as { config?: { values?: unknown[]; select?: unknown } }).config;
        const single = Array.isArray(config?.values) ? config?.values?.[0] as Record<string, unknown> | undefined : undefined;
        const companyId = unwrapValue(single?.companyId);
        const agentId = unwrapValue(single?.agentId);
        if (typeof companyId === "string" && typeof agentId === "string") {
          targets = [{ companyId, agentId }];
        }
      }
    } else {
      targets = await resolveProtectedBuilderTargets(appDb, builder);
    }
    if (targets.length === 0) {
      // Update/delete that matches no row cannot mutate protected state.
      return executeOnSession(builder as never, (builder as { session?: unknown }).session, args);
    }
    if (targets.length > 1) {
      throw new FencedParticipantError(
        "fenced_multi_agent_write",
        "Protected multi-agent writes must use fencedTransaction with per-agent capabilities.",
      );
    }
    const { companyId, agentId } = targets[0]!;
    if (!companyId || !agentId) {
      throw new FencedParticipantError(
        "fence_target_unresolved",
        "Protected write is missing company or agent identity.",
      );
    }
    return pool.db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      await setFenceTimeouts(tx);
      const fence = await lockAgentSessionFence(tx, companyId, agentId);
      return fenceContext.run({ tx, fence, pool, fenceTransactions: true }, () =>
        executeOnSession(builder as never, (tx as unknown as { session: unknown }).session, args));
    });
  };

  proxy = new Proxy(builder, {
    get(target, prop, receiver) {
      if (prop === "then") {
        return (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          run().then(onFulfilled, onRejected);
      }
      if (prop === "catch") {
        return (onRejected?: (reason: unknown) => unknown) => run().then(undefined, onRejected);
      }
      if (prop === "finally") {
        return (onFinally?: () => void) => run().finally(onFinally);
      }
      if (prop === "execute") {
        return (...args: unknown[]) => run(args);
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const result = value.apply(target, args);
          if (isQueryBuilder(result)) {
            const nextTable = builderTableName(result).table ?? table;
            return wrapBuilder(appDb, result, nextTable, operation);
          }
          return result;
        };
      }
      return value;
    },
  });
  return proxy;
}

async function resolveProtectedBuilderTargets(
  appDb: unknown,
  builder: object,
): Promise<Array<{ companyId: string; agentId: string }>> {
  const config = (builder as { config?: { table?: unknown; where?: unknown } }).config;
  const table = config?.table;
  if (!table) return [];
  // The builder session holds the app database in production; fall back to the
  // builder session's client only for the read that resolves the fence target.
  let db = appDb as Db;
  if (!db || typeof (db as { execute?: unknown }).execute !== "function") {
    const session = (builder as { session?: { db?: Db; client?: Db } }).session;
    db = (session?.db ?? session?.client) as Db;
  }
  if (!db || typeof (db as { execute?: unknown }).execute !== "function") {
    throw new FencedParticipantError(
      "fenced_target_resolution_unavailable",
      "Could not resolve the target of a protected participant write.",
    );
  }
  const where = config?.where;
  const query = where
    ? sql`select distinct company_id::text as company_id, agent_id::text as agent_id from ${table as never} where ${where as SQL}`
    : sql`select distinct company_id::text as company_id, agent_id::text as agent_id from ${table as never}`;
  const rows = await db.execute<{ company_id: string; agent_id: string }>(query);
  return (rows as unknown as Array<{ company_id: string; agent_id: string }>).map((row) => ({
    companyId: row.company_id,
    agentId: row.agent_id,
  }));
}

export function createFencedParticipantAwareDb(appDb: Db): Db {
  const runtime = {
    select(...args: unknown[]) {
      const builder = (appDb.select as (...a: unknown[]) => object)(...args);
      return wrapBuilder(appDb, builder, (builder as { config?: { table?: unknown } }).config?.table, "select");
    },
    insert(table: unknown) {
      const builder = (appDb.insert as (t: unknown) => object)(table);
      return wrapBuilder(appDb, builder, table, "insert");
    },
    update(table: unknown) {
      const builder = (appDb.update as (t: unknown) => object)(table);
      return wrapBuilder(appDb, builder, table, "update");
    },
    delete(table: unknown) {
      const builder = (appDb.delete as (t: unknown) => object)(table);
      return wrapBuilder(appDb, builder, table, "delete");
    },
    execute(query: unknown, ...rest: unknown[]) {
      const ctx = fenceContext.getStore();
      if (ctx?.tx) return (ctx.tx.execute as (...a: unknown[]) => Promise<unknown>)(query, ...rest);
      return (appDb.execute as (...a: unknown[]) => Promise<unknown>)(query, ...rest);
    },
    transaction(...args: unknown[]) {
      const ctx = fenceContext.getStore();
      const [fn, config] = args as [(tx: unknown) => Promise<unknown>, unknown];
      if (ctx?.tx) {
        const tx = ctx.tx as unknown as { transaction?: (f: (t: unknown) => Promise<unknown>, c?: unknown) => Promise<unknown> };
        if (typeof tx.transaction === "function") return tx.transaction(fn, config);
        return fn(ctx.tx);
      }
      if (ctx?.fenceTransactions && ctx.target) {
        const pool = getSharedFencedParticipantPool();
        if (pool) {
          return (fencedTransaction as unknown as (
            db: Db,
            target: FenceTarget,
            work: (tx: Db, fence: LockedAgentSessionFence) => Promise<unknown>,
          ) => Promise<unknown>)(appDb, ctx.target, (tx) => fn(tx));
        }
      }
      return (appDb.transaction as (...a: unknown[]) => Promise<unknown>)(fn, config);
    },
  };
  const proxy = new Proxy(runtime as unknown as Db, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      const value = Reflect.get(appDb as object, prop, appDb);
      return typeof value === "function" ? value.bind(appDb) : value;
    },
  });
  adoptDatabaseClientIdentity(proxy as unknown as Db, appDb);
  fencedAwareDbs.add(proxy as unknown as object);
  return proxy;
}

export function isFencedParticipantAwareDb(db: Db): boolean {
  return fencedAwareDbs.has(db as unknown as object);
}

export function ensureFencedParticipantAwareDb(db: Db): Db {
  return isFencedParticipantAwareDb(db) ? db : createFencedParticipantAwareDb(db);
}
