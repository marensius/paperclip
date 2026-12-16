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
};

const fenceContext = new AsyncLocalStorage<FenceContext>();

const fencedAwareDbs = new WeakSet<object>();
let sharedPool: FencedParticipantPool | null = null;
let sharedPoolUrl: string | null = null;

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

export function getSharedFencedParticipantPool(): FencedParticipantPool | null {
  if (sharedPool) return sharedPool;
  const url = process.env.PAPERCLIP_FENCED_DATABASE_URL?.trim() ?? "";
  if (!url) return null;
  sharedPool = createFencedParticipantPool({ url });
  sharedPoolUrl = sharedPool ? url : null;
  return sharedPool;
}

export function configureSharedFencedParticipantPool(pool: FencedParticipantPool | null): void {
  sharedPool = pool;
  sharedPoolUrl = pool ? pool.url : null;
}

export async function resetSharedFencedParticipantPoolForTests(): Promise<void> {
  const pool = sharedPool;
  sharedPool = null;
  sharedPoolUrl = null;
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

export async function issueCapabilityForAgent(
  tx: Db,
  companyId: string,
  agentId: string,
): Promise<string> {
  const rows = await tx.execute<{ nonce: string }>(sql`
    select paperclip_fence.issue_capability(${companyId}::uuid, ${agentId}::uuid) as nonce
  `);
  const nonce = rows[0]?.nonce;
  if (!nonce) {
    throw new FencedParticipantError("capability_issue_failed", "Fence capability issuance returned no nonce.");
  }
  await tx.execute(sql`
    select set_config('paperclip.agent_session_fence', ${`${companyId}:${agentId}:${nonce}`}, true)
  `);
  return nonce;
}

/**
 * Acquire the per-agent fence as the first lock-taking statement in a
 * participant transaction, issue the private capability, and install its
 * transaction-local GUC.
 */
export async function lockAgentSessionFence(
  tx: Db,
  companyId: string,
  agentId: string,
): Promise<LockedAgentSessionFence> {
  const roleRows = await tx.execute<{ session_user: string }>(sql`select session_user::text as session_user`);
  if (roleRows[0]?.session_user !== "paperclip_fenced") {
    throw new FencedParticipantError(
      "fenced_role_required",
      "Participant fence transactions require the paperclip_fenced login role.",
    );
  }
  const rows = await tx.execute<{
    id: string;
    company_id: string;
    status: string | null;
    lifecycle_state: string | null;
    lifecycle_version: number | string;
    session_reset_epoch: number | string;
    session_write_guard: string;
    terminated_at: Date | string | null;
  }>(sql`
    select id, company_id, status, lifecycle_state, lifecycle_version,
           session_reset_epoch, session_write_guard,
           case when lifecycle_state in ('terminated', 'rejected') then updated_at else null end as terminated_at
    from public.agents
    where id = ${agentId}::uuid and company_id = ${companyId}::uuid
    for update
  `);
  const row = rows[0];
  if (!row) {
    throw new FencedParticipantError(
      "agent_not_found",
      `Agent ${agentId} was not found in company ${companyId}.`,
    );
  }
  const nonce = await issueCapabilityForAgent(tx, companyId, agentId);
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

async function resolveLegacyFence(tx: Db, target: FenceTarget): Promise<LockedAgentSessionFence> {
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
  const rows = await tx.execute<{
    id: string;
    company_id: string;
    status: string | null;
    lifecycle_state: string | null;
    lifecycle_version: number | string;
    session_reset_epoch: number | string;
    session_write_guard: string;
    terminated_at: Date | string | null;
  }>(sql`
    select id, company_id, status, lifecycle_state, lifecycle_version,
           session_reset_epoch, session_write_guard,
           case when lifecycle_state in ('terminated', 'rejected') then updated_at else null end as terminated_at
    from public.agents
    where id = ${agentId}::uuid and company_id = ${companyId}::uuid
    for update
  `);
  const row = rows[0];
  if (!row) return { ...fallback, agentId, companyId, authoritative: true };
  return {
    agentId: row.id,
    companyId: row.company_id,
    status: row.status,
    lifecycleState: row.lifecycle_state,
    lifecycleVersion: Number(row.lifecycle_version ?? 0),
    sessionResetEpoch: Number(row.session_reset_epoch ?? 0),
    sessionWriteGuard: row.session_write_guard,
    terminatedAt: row.terminated_at ?? null,
    nonce: "",
    authoritative: true,
  };
}

export async function fencedTransaction<T>(
  db: Db,
  target: FenceTarget,
  fn: (tx: Db, fence: LockedAgentSessionFence) => Promise<T>,
  options?: {
    lockTimeoutMs?: number;
    statementTimeoutMs?: number;
    requireFence?: boolean;
  },
): Promise<T> {
  const active = fenceContext.getStore();
  if (active?.tx && active.fence) {
    const resolvedNested = await resolveFenceTarget(active.tx, target);
    if (
      resolvedNested.companyId !== active.fence.companyId
      || resolvedNested.agentId !== active.fence.agentId
    ) {
      throw new FencedParticipantError(
        "fenced_nested_target_mismatch",
        "A nested fenced transaction requested a different company or agent than the active fence.",
      );
    }
    return fn(active.tx, active.fence);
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
      const legacyFence = await resolveLegacyFence(tx, target);
      return fenceContext.run({ tx, fence: legacyFence, fenceTransactions: true }, () =>
        fn(tx, legacyFence));
    });
  }
  const resolved = await resolveFenceTarget(db, target);
  return pool.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    await setFenceTimeouts(tx, options);
    const fence = await lockAgentSessionFence(tx, resolved.companyId, resolved.agentId);
    return fenceContext.run({ tx, fence, pool, fenceTransactions: true }, () => fn(tx, fence));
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
