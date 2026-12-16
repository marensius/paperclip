import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  createDb,
  inspectDatabaseRole,
  inspectMigrations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveMigrationConnectionString } from "../services/database-migration-role.js";

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;

function urlWithCredentials(connectionString: string, username: string, password: string): string {
  const url = new URL(connectionString);
  url.username = username;
  url.password = password;
  return url.toString();
}

describePostgres("B4 runtime role transition and migration-owner path", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let ownerDb: ReturnType<typeof createDb>;
  let appDb: ReturnType<typeof createDb>;
  let appUrl: string;
  let ownerUrl: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-b4-role-");
    ownerUrl = database.connectionString;
    ownerDb = createDb(ownerUrl);
    const appPassword = randomUUID().replaceAll("-", "");
    await ownerDb.execute(sql.raw(`alter role paperclip_app password '${appPassword}'`));
    appUrl = urlWithCredentials(ownerUrl, "paperclip_app", appPassword);
    appDb = createDb(appUrl);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  it("proves paperclip_app is a non-superuser/non-createrole login with no role membership in the fence roles", async () => {
    const role = await inspectDatabaseRole(appUrl);
    expect(role).toMatchObject({
      roleName: "paperclip_app",
      rolsuper: false,
      rolcreaterole: false,
      rolcanlogin: true,
    });
    const rows = await ownerDb.execute<{
      fenced_member: boolean;
      owner_member: boolean;
      owns_public_relation: number;
    }>(sql`
      select
        pg_has_role('paperclip_app', 'paperclip_fenced', 'member') as fenced_member,
        pg_has_role('paperclip_app', 'paperclip_fence_owner', 'member') as owner_member,
        (select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace
          join pg_roles r on r.oid=c.relowner
          where n.nspname='public' and r.rolname='paperclip_app') as owns_public_relation
    `);
    expect(rows[0]).toMatchObject({ fenced_member: false, owner_member: false, owns_public_relation: 0 });
  });

  it("keeps DDL off the runtime role and requires DATABASE_MIGRATION_URL for non-migration runtime roles", async () => {
    await expect(appDb.execute(sql.raw(`create table public.b4_should_fail (id integer)`)))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(resolveMigrationConnectionString({ databaseUrl: appUrl }))
      .rejects.toThrow("DATABASE_MIGRATION_URL is required");
    const separated = await resolveMigrationConnectionString({
      databaseUrl: appUrl,
      databaseMigrationUrl: ownerUrl,
    });
    expect(separated?.migrationUrl).toBe(ownerUrl);
    expect(separated?.runtimeRole.roleName).toBe("paperclip_app");
    expect(separated?.runtimeRole.rolsuper).toBe(false);
    expect(separated?.migrationRole.rolsuper || separated?.migrationRole.rolcreaterole).toBe(true);
    const legacy = await resolveMigrationConnectionString({ databaseUrl: ownerUrl });
    expect(legacy?.migrationUrl).toBe(ownerUrl);
  });

  it("applies migration 0376 as the owner and grants paperclip_app only the intended runtime privileges", async () => {
    const migrations = await inspectMigrations(ownerUrl);
    expect(migrations.status).toBe("upToDate");
    expect(migrations.appliedMigrations).toContain("0376_fenced_participant_grants.sql");


    const privileges = await ownerDb.execute<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
    }>(sql`
      select
        has_table_privilege('paperclip_app', 'public.application_instances', 'SELECT') as can_select,
        has_table_privilege('paperclip_app', 'public.application_instances', 'INSERT') as can_insert,
        has_table_privilege('paperclip_app', 'public.application_instances', 'UPDATE') as can_update,
        has_table_privilege('paperclip_app', 'public.application_instances', 'DELETE') as can_delete,
        has_table_privilege('paperclip_app', 'public.heartbeat_runs', 'TRUNCATE') as can_truncate
    `);
    expect(privileges[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: true,
      can_delete: false,
      can_truncate: false,
    });

    const guard = await ownerDb.execute<{
      name_update: boolean;
      guard_update: boolean;
      epoch_update: boolean;
      guard_insert: boolean;
      cutover_select: boolean;
      fence_usage: boolean;
      issues_update: boolean;
      issues_delete: boolean;
    }>(sql`
      select
        has_column_privilege('paperclip_app', 'public.agents', 'name', 'UPDATE') as name_update,
        has_column_privilege('paperclip_app', 'public.agents', 'session_write_guard', 'UPDATE') as guard_update,
        has_column_privilege('paperclip_app', 'public.agents', 'session_reset_epoch', 'UPDATE') as epoch_update,
        has_column_privilege('paperclip_app', 'public.agents', 'session_write_guard', 'INSERT') as guard_insert,
        has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'SELECT') as cutover_select,
        has_schema_privilege('paperclip_app', 'paperclip_fence', 'USAGE') as fence_usage,
        has_table_privilege('paperclip_app', 'public.issues', 'UPDATE') as issues_update,
        has_table_privilege('paperclip_app', 'public.issues', 'DELETE') as issues_delete
    `);
    expect(guard[0]).toEqual({
      name_update: true,
      guard_update: false,
      epoch_update: false,
      guard_insert: false,
      cutover_select: false,
      fence_usage: false,
      issues_update: true,
      issues_delete: true,
    });
    const deniedRuntimeTables = await ownerDb.execute<{ table_name: string; can_select: boolean; can_delete: boolean }>(sql`
      select t.table_name,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'SELECT') as can_select,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'DELETE') as can_delete
      from (values
        ('company_secrets'),
        ('company_secret_versions'),
        ('company_secret_bindings'),
        ('user_secret_definitions'),
        ('user_secret_declarations'),
        ('secret_access_events'),
        ('agent_api_keys'),
        ('agent_identity_keys'),
        ('board_api_keys'),
        ('account'),
        ('session'),
        ('user'),
        ('verification'),
        ('adapter_auth_sessions'),
        ('mcp_oauth_tokens'),
        ('tool_oauth_states'),
        ('tool_mcp_gateway_tokens'),
        ('tool_gateway_sessions'),
        ('browser_use_sessions')
      ) as t(table_name)
    `);
    expect(deniedRuntimeTables.every((row) => row.can_select === false && row.can_delete === false)).toBe(true);
    for (const table of ["company_secrets", "company_secret_versions", "account", "session", "agent_api_keys"]) {
      await expect(appDb.execute(sql.raw(`select * from public.${table} limit 1`)))
        .rejects.toMatchObject({ cause: { code: "42501" } });
    }
    const allowedRuntimeTables = await ownerDb.execute<{ table_name: string; can_dml: boolean }>(sql`
      select t.table_name,
        (has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'SELECT')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'INSERT')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'UPDATE')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'DELETE')) as can_dml
      from (values ('companies'), ('issues'), ('issue_comments'), ('instance_settings')) as t(table_name)
    `);
    expect(allowedRuntimeTables.every((row) => row.can_dml === true)).toBe(true);

    await expect(appDb.execute(sql`select * from paperclip_fence.schema_pins limit 1`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("lets the non-superuser runtime perform normal app writes without being able to touch guard columns", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await appDb.execute(sql`
      insert into public.companies (id, name, issue_prefix)
      values (${companyId}::uuid, 'B4 fixture', ${`B${companyId.slice(0, 6).toUpperCase()}`})
    `);
    await appDb.execute(sql`
      insert into public.agents (id, company_id, name, adapter_type, status, lifecycle_state)
      values (${agentId}::uuid, ${companyId}::uuid, 'B4 agent', 'opencode_local', 'idle', 'ready')
    `);
    await expect(appDb.execute(sql`
      update public.agents set name = 'Renamed agent' where id = ${agentId}::uuid
    `)).resolves.toBeDefined();
    await expect(appDb.execute(sql`
      update public.agents set session_write_guard = 'enforced' where id = ${agentId}::uuid
    `)).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`
      insert into public.agents (id, company_id, name, adapter_type, status, session_write_guard)
      values (${randomUUID()}::uuid, ${companyId}::uuid, 'Bad', 'opencode_local', 'idle', 'enforced')
    `)).rejects.toMatchObject({ cause: { code: "42501" } });
  });
});
