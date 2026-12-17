import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  authAccounts,
  chatEndpoints,
  companies,
  createDb,
  environments,
  inspectDatabaseRole,
  inspectMigrations,
  pluginConfig,
  pluginJobs,
  plugins,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveMigrationConnectionString } from "../services/database-migration-role.js";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import type { Config } from "../config.js";
import { secretService } from "../services/secrets.js";
import { createDbAdapterAuthSessionStore } from "../services/device-login-service.js";
import { pluginStateStore } from "../services/plugin-state-store.js";
import { pluginJobStore } from "../services/plugin-job-store.js";
import { withSlackBoardLease } from "../services/slack-board-lease.js";
import { parseTaskSearch, taskSearchCtes } from "../services/task-search.js";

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
      guard_insert: true,
      cutover_select: false,
      fence_usage: false,
      issues_update: true,
      issues_delete: true,
    });
    const runtimeTables = await ownerDb.execute<{
      table_name: string;
      app_can_dml: boolean;
      app_can_truncate: boolean;
      fenced_can_select: boolean;
      public_can_select: boolean;
    }>(sql`
      select t.table_name,
        (has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'SELECT')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'INSERT')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'UPDATE')
          and has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'DELETE')) as app_can_dml,
        has_table_privilege('paperclip_app', format('public.%I', t.table_name), 'TRUNCATE') as app_can_truncate,
        has_table_privilege('paperclip_fenced', format('public.%I', t.table_name), 'SELECT') as fenced_can_select,
        has_table_privilege('public', format('public.%I', t.table_name), 'SELECT') as public_can_select
      from (values
        ('company_secrets'),
        ('company_secret_versions'),
        ('company_secret_bindings'),
        ('company_secret_proposals'),
        ('company_secret_provider_configs'),
        ('user_secret_definitions'),
        ('user_secret_declarations'),
        ('agent_api_keys'),
        ('agent_identity_keys'),
        ('board_api_keys'),
        ('account'),
        ('session'),
        ('user'),
        ('verification'),
        ('adapter_auth_sessions'),
        ('invites'),
        ('join_requests'),
        ('chat_endpoint_leases'),
        ('plugin_state'),
        ('plugin_jobs'),
        ('plugin_config'),
        ('plugin_entities'),
        ('plugin_webhook_deliveries'),
        ('connection_grants'),
        ('mcp_oauth_tokens'),
        ('tool_oauth_states'),
        ('tool_mcp_gateway_tokens'),
        ('tool_gateway_sessions'),
        ('browser_use_sessions')
      ) as t(table_name)
    `);
    expect(runtimeTables.filter((row) => !(row.app_can_dml && !row.app_can_truncate && !row.fenced_can_select && !row.public_can_select))).toEqual([]);
    const narrow = await ownerDb.execute<{
      events_update: boolean;
      events_delete: boolean;
      logs_update: boolean;
      logs_delete: boolean;
    }>(sql`
      select
        has_table_privilege('paperclip_app', 'public.secret_access_events', 'UPDATE') as events_update,
        has_table_privilege('paperclip_app', 'public.secret_access_events', 'DELETE') as events_delete,
        has_table_privilege('paperclip_app', 'public.plugin_logs', 'UPDATE') as logs_update,
        has_table_privilege('paperclip_app', 'public.plugin_logs', 'DELETE') as logs_delete
    `);
    expect(narrow[0]).toEqual({
      events_update: false,
      events_delete: false,
      logs_update: false,
      logs_delete: true,
    });
    await expect(appDb.execute(sql`select * from public.company_secrets limit 1`)).resolves.toBeDefined();
    await expect(appDb.execute(sql`select * from public.account limit 1`)).resolves.toBeDefined();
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

    const functionAndSequence = await ownerDb.execute<{
      finalize_execute: boolean;
      trigger_helper_execute: boolean;
      revoked_cleanup_execute: boolean;
      non_required_trigger_execute: boolean;
      allowed_sequence_usage: boolean;
      allowed_sequence_update: boolean;
      levenshtein_execute: boolean;
      pg_trgm_similarity_execute: boolean;
    }>(sql`
      select
        has_function_privilege('paperclip_app', 'public.finalize_run_status(uuid,uuid,uuid,text,text)', 'EXECUTE') as finalize_execute,
        has_function_privilege('paperclip_app', 'public.paperclip_record_agent_runtime(uuid,uuid)', 'EXECUTE') as trigger_helper_execute,
        has_function_privilege('paperclip_app', 'public.remove_deleted_agent_from_inbox_policy_allowlists()', 'EXECUTE') as revoked_cleanup_execute,
        has_function_privilege('paperclip_app', 'public.paperclip_bump_issue_status_version()', 'EXECUTE') as non_required_trigger_execute,
        has_sequence_privilege('paperclip_app', 'public.heartbeat_run_events_id_seq', 'USAGE') as allowed_sequence_usage,
        has_sequence_privilege('paperclip_app', 'public.heartbeat_run_events_id_seq', 'UPDATE') as allowed_sequence_update,
        has_function_privilege('paperclip_app', 'public.levenshtein_less_equal(text,text,integer)', 'EXECUTE') as levenshtein_execute,
        has_function_privilege('paperclip_app', 'public.similarity(text,text)', 'EXECUTE') as pg_trgm_similarity_execute
    `);
    expect(functionAndSequence[0]).toEqual({
      finalize_execute: true,
      trigger_helper_execute: true,
      revoked_cleanup_execute: false,
      non_required_trigger_execute: false,
      allowed_sequence_usage: true,
      allowed_sequence_update: false,
      levenshtein_execute: true,
      pg_trgm_similarity_execute: true,
    });
    await expect(appDb.execute(sql`select public.remove_deleted_agent_from_inbox_policy_allowlists()`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`select public.paperclip_bump_issue_status_version()`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(appDb.execute(sql`select nextval('public.chat_telegram_draft_ids') as id`))
      .resolves.toBeDefined();
    await expect(appDb.execute(sql`select setval('public.heartbeat_run_events_id_seq', 1, false)`))
      .rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("lets paperclip_app run fuzzy task search through extension functions", async () => {
    const companyId = randomUUID();
    await appDb.execute(sql`
      insert into public.companies (id, name, issue_prefix)
      values (${companyId}::uuid, 'B4 fuzzy fixture', ${`F${companyId.slice(0, 6).toUpperCase()}`})
    `);
    await appDb.execute(sql`
      insert into public.issues (company_id, title, identifier)
      values (${companyId}::uuid, 'Paperclip fenced runtime', ${`F${companyId.slice(0, 6).toUpperCase()}-1`})
    `);
    const search = parseTaskSearch("paperclap");
    const result = await appDb.execute(sql`
      ${taskSearchCtes(companyId, search, false)}
      select id from matched
    `);
    expect(result.length).toBeGreaterThan(0);
    await expect(appDb.execute(sql`select public.levenshtein_less_equal('paperclip', 'paperclap', 2)`))
      .resolves.toBeDefined();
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
      update public.agents set session_reset_epoch = 99 where id = ${agentId}::uuid
    `)).rejects.toMatchObject({ cause: { code: "42501" } });
  });

  it("lets paperclip_app run Better Auth sign-up, sign-in, and session resolution", async () => {
    const origin = "http://127.0.0.1:42199";
    const previousSecret = process.env.BETTER_AUTH_SECRET;
    const previousRateLimit = process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    process.env.BETTER_AUTH_SECRET = "b4-better-auth-secret-for-role-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    try {
      const config = {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authBaseUrlMode: "explicit",
        authPublicBaseUrl: origin,
        authDisableSignUp: false,
        allowedHostnames: ["127.0.0.1"],
        port: 42199,
      } as unknown as Config;
      const auth = createBetterAuthInstance(appDb, config, [origin]);
      const app = express();
      app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
      const email = `b4-${randomUUID()}@example.com`;
      const password = "correct-horse-battery-staple";
      const signUp = await request(app)
        .post("/api/auth/sign-up/email")
        .set("origin", origin)
        .send({ email, password, name: "B4 Runtime User" });
      expect(signUp.status).toBe(200);
      const signIn = await request(app)
        .post("/api/auth/sign-in/email")
        .set("origin", origin)
        .send({ email, password });
      expect(signIn.status).toBe(200);
      const rawCookies = signIn.headers["set-cookie"];
      const cookies = (Array.isArray(rawCookies) ? rawCookies : rawCookies ? [rawCookies] : [])
        .filter((cookie) => cookie.includes("session_token"));
      expect(cookies.length).toBeGreaterThan(0);
      const session = await request(app)
        .get("/api/auth/get-session")
        .set("cookie", cookies.map((cookie) => cookie.split(";")[0]).join("; "));
      expect(session.status).toBe(200);
      expect(session.body?.user?.email).toBe(email);
      const accounts = await appDb.select().from(authAccounts).where(eq(authAccounts.userId, session.body.user.id));
      expect(accounts).toHaveLength(1);
    } finally {
      if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
      else process.env.BETTER_AUTH_SECRET = previousSecret;
      if (previousRateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
      else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = previousRateLimit;
    }
  });

  it("lets paperclip_app create and resolve secrets, manage adapter login sessions, plugin state/jobs, and chat leases", async () => {
    const companyId = randomUUID();
    await appDb.insert(companies).values({
      id: companyId,
      name: "B4 runtime subsystems",
      issuePrefix: `R${companyId.slice(0, 7).toUpperCase()}`,
    });

    const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    const tmpDir = path.join(os.tmpdir(), `paperclip-b4-secrets-${randomUUID()}`);
    mkdirSync(tmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(tmpDir, "master.key");
    try {
      const secrets = secretService(appDb);
      const secret = await secrets.create(companyId, {
        name: `b4/${randomUUID()}`,
        key: `B4_${randomUUID().slice(0, 8)}`,
        provider: "local_encrypted",
        value: "b4-runtime-secret",
      });
      expect(await secrets.resolveSecretValue(companyId, secret.id, "latest", {
        accessContext: { consumerType: "system", consumerId: "b4-role-test" },
      })).toBe("b4-runtime-secret");
      const history = await appDb.execute<{ id: string }>(sql`
        select id from public.secret_access_events where secret_id = ${secret.id}::uuid limit 1
      `);
      expect(history.length).toBeGreaterThan(0);
    } finally {
      if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
      else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
      rmSync(tmpDir, { recursive: true, force: true });
    }

    const [environment] = await appDb.insert(environments).values({ name: `b4-env-${randomUUID()}`, driver: "sandbox" }).returning();
    const loginStore = createDbAdapterAuthSessionStore(appDb);
    const sessionId = randomUUID();
    const publicSessionId = `b4-public-${randomUUID()}`;
    const now = new Date();
    await loginStore.insert({
      id: sessionId,
      publicSessionId,
      companyId,
      environmentId: environment!.id,
      adapterType: "codex_local",
      startedByUserId: "b4-user",
      expiresAt: new Date(now.getTime() + 60_000),
      at: now,
    });
    expect(await loginStore.get(sessionId)).toMatchObject({ id: sessionId, status: "starting" });
    await loginStore.recordLeaseAcquired({ sessionId, providerLeaseId: "b4-lease", at: now });
    await loginStore.setStatus({ sessionId, status: "waiting_for_user", at: new Date() });
    expect(await loginStore.getByPublicId(publicSessionId, companyId, "codex_local")).toMatchObject({
      id: sessionId,
      status: "waiting_for_user",
      providerLeaseId: "b4-lease",
    });

    const [plugin] = await appDb.insert(plugins).values({
      pluginKey: `b4-plugin-${randomUUID()}`,
      packageName: "@paperclipai/b4-test-plugin",
      version: "1.0.0",
      manifestJson: { id: "b4-test-plugin", name: "B4 Test", version: "1.0.0", apiVersion: 1 } as never,
    }).returning();
    const stateStore = pluginStateStore(appDb);
    await stateStore.set(plugin!.id, { scopeKind: "instance", stateKey: "cursor", value: { page: 1 } });
    expect(await stateStore.get(plugin!.id, "instance", "cursor")).toEqual({ page: 1 });
    expect(await stateStore.list(plugin!.id)).toHaveLength(1);
    await stateStore.delete(plugin!.id, "instance", "cursor");
    expect(await stateStore.get(plugin!.id, "instance", "cursor")).toBeNull();
    const jobStore = pluginJobStore(appDb);
    await jobStore.syncJobDeclarations(plugin!.id, [{ jobKey: "sync", schedule: "*/5 * * * *" }]);
    const jobs = await jobStore.listJobs(plugin!.id);
    expect(jobs).toHaveLength(1);
    const run = await jobStore.createRun({ jobId: jobs[0]!.id, pluginId: plugin!.id, trigger: "manual" });
    await jobStore.markRunning(run.id);
    await jobStore.completeRun(run.id, { status: "succeeded", durationMs: 1 });
    expect(await jobStore.getRunById(run.id)).toMatchObject({ status: "succeeded" });
    await appDb.insert(pluginConfig).values({
      pluginId: plugin!.id,
      companyId,
      configJson: {},
    });
    const [job] = await appDb.select().from(pluginJobs).where(eq(pluginJobs.id, jobs[0]!.id));
    expect(job?.status).toBe("active");

    const agentId = randomUUID();
    await appDb.insert(agents).values({
      id: agentId,
      companyId,
      name: "B4 chat agent",
      adapterType: "opencode_local",
      status: "idle",
      lifecycleState: "ready",
    });
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await appDb.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:slack:${connectionId}`,
      name: "B4 Slack",
      type: "chat",
      status: "active",
    });
    await appDb.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      uid: connectionId,
      name: "B4 Slack",
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
    });
    const [endpoint] = await appDb.insert(chatEndpoints).values({
      companyId,
      connectionId,
      provider: "slack",
      publicId: `b4-chat-${randomUUID()}`,
      assignedAgentId: agentId,
      status: "active",
    }).returning();
    const leased = await withSlackBoardLease(
      appDb,
      { companyId, endpointId: endpoint!.id, actionId: `b4-${randomUUID()}` },
      (async () => new Response("ok", { status: 200 })) as typeof fetch,
      async (lease) => {
        const response = await lease.fetch("https://example.invalid/b4");
        await response.text();
        return lease.commit(async (tx) => {
          await tx.execute(sql`select 1`);
          return "committed";
        });
      },
    );
    expect(leased).toBe("committed");
  });
});
