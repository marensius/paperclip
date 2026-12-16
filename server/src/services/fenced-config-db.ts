import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { getActiveFencedTransaction } from "./fenced-participant-pool.js";

export type ActiveFenceContext = NonNullable<ReturnType<typeof getActiveFencedTransaction>>;

export function activeFencedTransactionFor(_db: unknown): ActiveFenceContext | null {
  const active = getActiveFencedTransaction();
  // Only pooled fenced transactions issued a capability nonce; legacy
  // superuser rollback contexts have no capability and use the app path.
  return active && active.fence.nonce ? active : null;
}

function firstRow<T>(rows: unknown): T | null {
  if (!Array.isArray(rows)) return null;
  return (rows[0] as T | undefined) ?? null;
}

function asJson(value: unknown): unknown {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export async function fencedCompanySecretMetadata(
  db: Db,
  companyId: string,
  agentId: string,
  secretId: string,
): Promise<{ id: string; companyId: string; scope: string; status: string } | null> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_company_secret_metadata(
      ${companyId}::uuid, ${agentId}::uuid, ${secretId}::uuid
    ) as metadata
  `);
  const row = firstRow<{ metadata: unknown }>(rows);
  const metadata = asJson(row?.metadata) as Record<string, unknown> | null;
  if (!metadata) return null;
  return {
    id: String(metadata.id),
    companyId: String(metadata.companyId),
    scope: String(metadata.scope),
    status: String(metadata.status),
  };
}

export async function fencedUserSecretDefinition(
  db: Db,
  companyId: string,
  agentId: string,
  input: { definitionId?: string | null; key?: string | null },
): Promise<Record<string, unknown> | null> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_user_secret_definition(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${input.definitionId ?? null}::uuid,
      ${input.key ?? null}::text
    ) as definition
  `);
  const row = firstRow<{ definition: unknown }>(rows);
  const raw = asJson(row?.definition) as Record<string, unknown> | null;
  if (!raw) return null;
  return {
    ...raw,
    deletedAt: toDate(raw.deletedAt),
    createdAt: toDate(raw.createdAt),
    updatedAt: toDate(raw.updatedAt),
  };
}

export async function fencedEnsureClaudeOAuthDefinition(
  db: Db,
  companyId: string,
  agentId: string,
  actor?: { userId?: string | null; agentId?: string | null },
): Promise<Record<string, unknown>> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_ensure_claude_oauth_definition(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${actor?.agentId ?? null}::uuid,
      ${actor?.userId ?? null}::text
    ) as definition
  `);
  const row = firstRow<{ definition: unknown }>(rows);
  const raw = asJson(row?.definition) as Record<string, unknown> | null;
  if (!raw) throw new Error("fenced_definition_unavailable");
  return {
    ...raw,
    deletedAt: toDate(raw.deletedAt),
    createdAt: toDate(raw.createdAt),
    updatedAt: toDate(raw.updatedAt),
  };
}

export async function fencedClaudeOAuthUserSecretStatus(
  db: Db,
  companyId: string,
  agentId: string,
  ownerUserId: string,
): Promise<{ secretId: string; latestVersion: number } | null> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_claude_oauth_user_secret_status(
      ${companyId}::uuid, ${agentId}::uuid, ${ownerUserId}::text
    ) as status
  `);
  const row = firstRow<{ status: unknown }>(rows);
  const raw = asJson(row?.status) as Record<string, unknown> | null;
  if (!raw) return null;
  return { secretId: String(raw.secretId), latestVersion: Number(raw.latestVersion) };
}

export async function fencedCreateManagedLocalSecret(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    name: string;
    key: string;
    material: Record<string, unknown>;
    valueSha256: string;
    fingerprintSha256: string;
    description?: string | null;
    createdByAgentId?: string | null;
    createdByUserId?: string | null;
  },
): Promise<Record<string, unknown>> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_create_managed_local_secret(
      ${input.companyId}::uuid,
      ${input.agentId}::uuid,
      ${input.name}::text,
      ${input.key}::text,
      ${JSON.stringify(input.material)}::jsonb,
      ${input.valueSha256}::text,
      ${input.fingerprintSha256}::text,
      ${input.description ?? null}::text,
      ${input.createdByAgentId ?? null}::uuid,
      ${input.createdByUserId ?? null}::text
    ) as secret
  `);
  const row = firstRow<{ secret: unknown }>(rows);
  const raw = asJson(row?.secret) as Record<string, unknown> | null;
  if (!raw) throw new Error("fenced_secret_create_unavailable");
  return raw;
}

export async function fencedReplaceAgentSecretBindings(
  db: Db,
  companyId: string,
  agentId: string,
  refs: Array<{
    secretId: string;
    configPath: string;
    versionSelector?: string | number;
    required?: boolean;
    label?: string | null;
    projectionClass?: string;
    projectionAllowlistKey?: string | null;
  }>,
  options?: { replaceAll?: boolean; pathPrefixes?: string[] },
): Promise<void> {
  await db.execute(sql`
    select paperclip_fence.fenced_replace_agent_secret_bindings(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${Boolean(options?.replaceAll)}::boolean,
      ${JSON.stringify(options?.pathPrefixes ?? [])}::jsonb,
      ${JSON.stringify(refs.map((ref) => ({
        secret_id: ref.secretId,
        config_path: ref.configPath,
        version_selector: String(ref.versionSelector ?? "latest"),
        required: ref.required ?? true,
        label: ref.label ?? null,
        projection_class: ref.projectionClass ?? "unclassified",
        projection_allowlist_key: ref.projectionAllowlistKey ?? null,
      })))}::jsonb
    )
  `);
}

export async function fencedReplaceAgentUserSecretDeclarations(
  db: Db,
  companyId: string,
  agentId: string,
  refs: Array<{
    definitionId: string;
    configPath: string;
    envKey: string;
    versionSelector?: string | number;
    required?: boolean;
    allowMissingOverride?: boolean;
    label?: string | null;
  }>,
  options?: { replaceAll?: boolean; pathPrefix?: string },
): Promise<void> {
  await db.execute(sql`
    select paperclip_fence.fenced_replace_agent_user_secret_declarations(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${Boolean(options?.replaceAll)}::boolean,
      ${options?.pathPrefix ?? null}::text,
      ${JSON.stringify(refs.map((ref) => ({
        user_secret_definition_id: ref.definitionId,
        config_path: ref.configPath,
        env_key: ref.envKey,
        version_selector: String(ref.versionSelector ?? "latest"),
        required: ref.required ?? true,
        allow_missing_override: ref.allowMissingOverride ?? false,
        label: ref.label ?? null,
      })))}::jsonb
    )
  `);
}

export async function fencedClearPrimaryAgentUserIds(
  db: Db,
  companyId: string,
  agentId: string,
): Promise<string[]> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_clear_primary_agent(${companyId}::uuid, ${agentId}::uuid) as user_ids
  `);
  const row = firstRow<{ user_ids: unknown }>(rows);
  const ids = asJson(row?.user_ids);
  return Array.isArray(ids) ? ids.map(String) : [];
}

export async function fencedRevokeAgentApiKeys(db: Db, companyId: string, agentId: string): Promise<void> {
  await db.execute(sql`
    select paperclip_fence.fenced_revoke_agent_api_keys(${companyId}::uuid, ${agentId}::uuid)
  `);
}

export async function fencedDeleteAgentApiKeys(db: Db, companyId: string, agentId: string): Promise<void> {
  await db.execute(sql`
    select paperclip_fence.fenced_delete_agent_api_keys(${companyId}::uuid, ${agentId}::uuid)
  `);
}

export async function fencedDetachAgentReports(db: Db, companyId: string, agentId: string): Promise<void> {
  await db.execute(sql`
    select paperclip_fence.fenced_detach_agent_reports(${companyId}::uuid, ${agentId}::uuid)
  `);
}

export async function fencedInstanceCensorUsernameFlag(
  db: Db,
  companyId: string,
  agentId: string,
): Promise<boolean> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_instance_censor_username_flag(${companyId}::uuid, ${agentId}::uuid) as enabled
  `);
  const row = firstRow<{ enabled: boolean }>(rows);
  return row?.enabled === true;
}

export async function fencedInstanceSettingsRead(
  db: Db,
  companyId: string,
  agentId: string,
): Promise<{ general: unknown; experimental: unknown }> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_instance_settings(
      ${companyId}::uuid, ${agentId}::uuid
    ) as settings
  `);
  const row = firstRow<{ settings: unknown }>(rows);
  const raw = asJson(row?.settings) as { general?: unknown; experimental?: unknown } | null;
  return {
    general: raw?.general ?? {},
    experimental: raw?.experimental ?? {},
  };
}

export async function fencedChatConnectionBinding(
  db: Db,
  companyId: string,
  agentId: string,
  issueId: string,
): Promise<{
  state: string;
  endpointStatus: string | null;
  connectionStatus: string | null;
  connectionEnabled: boolean | null;
} | null> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_chat_connection_binding(
      ${companyId}::uuid, ${agentId}::uuid, ${issueId}::uuid
    ) as binding
  `);
  const row = firstRow<{ binding: unknown }>(rows);
  const raw = asJson(row?.binding) as Record<string, unknown> | null;
  if (!raw) return null;
  return {
    state: String(raw.state),
    endpointStatus: raw.endpointStatus === null || raw.endpointStatus === undefined
      ? null
      : String(raw.endpointStatus),
    connectionStatus: raw.connectionStatus === null || raw.connectionStatus === undefined
      ? null
      : String(raw.connectionStatus),
    connectionEnabled: typeof raw.connectionEnabled === "boolean" ? raw.connectionEnabled : null,
  };
}

export async function fencedWorkAssessmentLineage(
  db: Db,
  companyId: string,
  agentId: string,
  issueId: string,
  assessmentId: string,
  runId: string | null,
): Promise<{ id: string; supersedesAssessmentId: string | null } | null> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_work_assessment_lineage(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${assessmentId}::uuid,
      ${issueId}::uuid,
      ${runId}::uuid
    ) as lineage
  `);
  const row = firstRow<{ lineage: unknown }>(rows);
  const raw = asJson(row?.lineage) as Record<string, unknown> | null;
  if (!raw) return null;
  return {
    id: String(raw.id),
    supersedesAssessmentId:
      raw.supersedesAssessmentId === null || raw.supersedesAssessmentId === undefined
        ? null
        : String(raw.supersedesAssessmentId),
  };
}

export async function fencedRearmConnectionIntentDelivery(
  db: Db,
  companyId: string,
  agentId: string,
  interactionId: string,
  now: Date,
): Promise<number> {
  const rows = await db.execute(sql`
    select paperclip_fence.fenced_rearm_connection_intent_delivery(
      ${companyId}::uuid,
      ${agentId}::uuid,
      ${interactionId}::uuid,
      ${now.toISOString()}::timestamptz
    ) as updated
  `);
  const row = firstRow<{ updated: number | string }>(rows);
  return Number(row?.updated ?? 0);
}
