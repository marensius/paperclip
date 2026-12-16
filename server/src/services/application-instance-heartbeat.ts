import { randomUUID } from "node:crypto";
import os from "node:os";
import { sql } from "drizzle-orm";
import { applicationInstances, type Db } from "@paperclipai/db";
import { readBuildCommit, parseBuildCommit } from "../build-commit.js";
import { logger } from "../middleware/logger.js";
import { FENCED_PARTICIPANT_SUPPORT, getSharedFencedParticipantPool } from "./fenced-participant-pool.js";

export const APPLICATION_INSTANCE_HEARTBEAT_INTERVAL_MS = 10_000;
export const APPLICATION_INSTANCE_HEARTBEAT_MAX_INTERVAL_MS = 20_000;

export type ApplicationInstanceHeartbeatOptions = {
  instanceId?: string;
  buildCommit?: string | null;
  intervalMs?: number;
  startedAt?: Date;
  now?: () => Date;
  fenceSupport?: boolean;
  onError?: (error: unknown) => void;
};

export type ApplicationInstanceHeartbeatHandle = {
  instanceId: string;
  buildCommit: string;
  intervalMs: number;
  ready: Promise<void>;
  tick(): Promise<boolean>;
  stop(): Promise<void>;
};

export function resolveApplicationInstanceId(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PAPERCLIP_INSTANCE_ID?.trim();
  if (configured) return configured;
  const hostname = env.HOSTNAME?.trim();
  if (hostname) return hostname;
  const osHostname = os.hostname().trim();
  if (osHostname) return `${osHostname}:${process.pid}`;
  return `paperclip-${randomUUID()}`;
}

export function buildApplicationInstanceHeartbeatValues(input: {
  instanceId: string;
  buildCommit: string;
  startedAt: Date;
  lastSeenAt: Date;
  fenceSupport: boolean;
}) {
  return {
    instanceId: input.instanceId,
    buildCommit: input.buildCommit,
    startedAt: input.startedAt,
    lastSeenAt: input.lastSeenAt,
    fenceSupport: input.fenceSupport,
  };
}

/**
 * Production writer for public.application_instances. Old builds do not have
 * this writer at all; this build reports fence_support=true only because
 * FENCED_PARTICIPANT_SUPPORT is compiled in with the fenced participant pool.
 */
export async function writeApplicationInstanceHeartbeat(
  db: Db,
  input: {
    instanceId: string;
    buildCommit: string | null;
    startedAt: Date;
    now?: () => Date;
    fenceSupport?: boolean;
  },
): Promise<boolean> {
  const buildCommit = parseBuildCommit(input.buildCommit);
  if (!buildCommit) {
    throw new Error("application_instance_heartbeat_missing_build_commit");
  }
  const now = input.now?.() ?? new Date();
  const values = buildApplicationInstanceHeartbeatValues({
    instanceId: input.instanceId,
    buildCommit,
    startedAt: input.startedAt,
    lastSeenAt: now,
    fenceSupport: (input.fenceSupport ?? true) === true
      && FENCED_PARTICIPANT_SUPPORT === true
      && getSharedFencedParticipantPool() !== null,
  });
  await db
    .insert(applicationInstances)
    .values(values)
    .onConflictDoUpdate({
      target: applicationInstances.instanceId,
      set: {
        buildCommit: sql`excluded.build_commit`,
        startedAt: sql`excluded.started_at`,
        lastSeenAt: sql`excluded.last_seen_at`,
        fenceSupport: sql`excluded.fence_support`,
      },
    });
  return true;
}

export function startApplicationInstanceHeartbeat(
  db: Db,
  options: ApplicationInstanceHeartbeatOptions = {},
): ApplicationInstanceHeartbeatHandle {
  const intervalMs = options.intervalMs ?? APPLICATION_INSTANCE_HEARTBEAT_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > APPLICATION_INSTANCE_HEARTBEAT_MAX_INTERVAL_MS) {
    throw new Error(
      `application_instance_heartbeat_interval_invalid: interval must be >0 and <=${APPLICATION_INSTANCE_HEARTBEAT_MAX_INTERVAL_MS}ms`,
    );
  }
  const instanceId = options.instanceId?.trim() || resolveApplicationInstanceId();
  const buildCommit = options.buildCommit === undefined
    ? readBuildCommit()
    : parseBuildCommit(options.buildCommit);
  if (!buildCommit) {
    throw new Error("application_instance_heartbeat_missing_build_commit");
  }
  const startedAt = options.startedAt ?? new Date();
  const now = options.now ?? (() => new Date());
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<boolean> | null = null;

  const tick = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    if (inFlight) return inFlight;
    inFlight = writeApplicationInstanceHeartbeat(db, {
      instanceId,
      buildCommit,
      startedAt,
      now,
      fenceSupport: options.fenceSupport,
    })
      .then(() => true)
      .catch((error: unknown) => {
        try {
          options.onError?.(error);
          logger.warn({ err: error, instanceId, buildCommit }, "application instance heartbeat failed");
        } catch {
          // Logging must not break the heartbeat loop.
        }
        return false;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const ready = tick().then(() => undefined);
  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return {
    instanceId,
    buildCommit,
    intervalMs,
    ready,
    tick,
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (inFlight) await inFlight;
    },
  };
}
