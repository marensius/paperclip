-- MAR-1667 / MAR-1208 B5+B6: least-privilege grants for the fenced participant
-- pool and the application_instances heartbeat writer.
--
-- 0375 remains the applied schema/trigger migration and is not modified or
-- replayed here. This migration only grants privileges to existing roles.
--
-- Inventory (table -> verbs a fenced participant transaction needs):
--   application_instances (heartbeat writer, paperclip_app) -> SELECT, INSERT, UPDATE
--   fenced SELECT deny-list covers credential/token-hash tables (agent_api_keys, agent_identity_keys,
--   board_api_keys, mcp/muse/gateway token/hash tables, invite/join/device secrets, secret/plugin private tables)
--   B4 runtime paperclip_app -> least-privilege DML on public app tables/sequences/functions,
--   schema USAGE only, with all 0375 guard/private ACL restrictions re-asserted
--   heartbeat_run_events (queue/session/recovery transactions) -> SELECT, INSERT
--   issue_recovery_actions (recovery/native status transactions) -> SELECT, INSERT, UPDATE
--   issue_comments (conversation/claim transactions) -> SELECT, INSERT, UPDATE
--   issue_thread_interactions (conversation/status transactions) -> SELECT, INSERT, UPDATE
--   issue_tree_holds (conversation reset transaction) -> SELECT, UPDATE
--   native_run_finalizations (native status/replacement/release transactions) -> SELECT, INSERT, UPDATE
--   native_run_results (native status transactions) -> SELECT, INSERT, UPDATE
--   status_decisions (native status decision transaction) -> SELECT, INSERT, UPDATE
--   status_decision_effects (native status decision transaction) -> SELECT, INSERT, UPDATE
--   agent_session_goal_actions (runner goal ingestion/actions) -> SELECT, INSERT, UPDATE
--   execution_workspaces (scheduled retry transaction) -> SELECT, UPDATE
--   agent purge fenced pre-delete -> DELETE on heartbeat_run_events, activity_log,
--   issue_execution_decisions, issue_comments (protected tables already granted)
--   public tables read by participant helpers -> SELECT (credential/secret
--   and plugin private tables explicitly revoked below); write verbs listed
--   per table/column below.
--   issues (participant claim/retry/conversation transitions) -> SELECT (0375) + column UPDATE below
--   agents (timer/queue/conversation/deletion bookkeeping) -> SELECT (0375) + column UPDATE below
--   companies (accounting/run-dispatch transaction locks) -> SELECT (0375) + UPDATE(id) for lock

-- B5: application_instances heartbeat writer. The application runtime role
-- needs only SELECT/INSERT/UPDATE; no DELETE and no role escalation.
GRANT SELECT, INSERT, UPDATE ON public.application_instances TO paperclip_app;--> statement-breakpoint

-- B6: fenced participant transactions execute existing read helpers across
-- public state (issue context, authorization, budgets, wake queue). Read access
-- is therefore granted across public while credential/secret tables stay
-- private; all write privileges remain explicit per table/column below.
GRANT SELECT ON ALL TABLES IN SCHEMA public TO paperclip_fenced;--> statement-breakpoint
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'company_secrets',
    'company_secret_versions',
    'company_secret_bindings',
    'company_secret_proposals',
    'company_secret_provider_configs',
    'secret_access_events',
    'user_secret_definitions',
    'user_secret_declarations',
    'account',
    'session',
    'user',
    'verification',
    'adapter_auth_sessions',
    'agent_api_keys',
    'agent_identity_keys',
    'board_api_keys',
    'cli_auth_challenges',
    'chat_identity_links',
    'chat_github_registrations',
    'chat_teams_file_transfers',
    'chat_voice_inbound_calls',
    'chat_voice_sessions',
    'connection_grants',
    'connection_token_issuances',
    'invites',
    'join_requests',
    'mcp_file_tickets',
    'mcp_oauth_clients',
    'mcp_oauth_device_requests',
    'mcp_oauth_metadata_admissions',
    'mcp_oauth_requests',
    'mcp_oauth_tokens',
    'mcp_oauth_grants',
    'tool_oauth_states',
    'muse_agent_bindings',
    'muse_credentials',
    'tool_mcp_gateway_tokens',
    'tool_gateway_sessions',
    'tool_access_audit_events',
    'routine_webhook_test_receipts',
    'browser_use_sessions',
    'plugin_webhook_deliveries',
    'dot_agent_bindings',
    'grok_bot_dispatches',
    'plugin_config',
    'plugin_database',
    'plugin_entities',
    'plugin_jobs',
    'plugin_logs',
    'plugin_state',
    'plugin_webhooks',
    'instance_settings'
  ] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('REVOKE SELECT ON public.%I FROM paperclip_fenced', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint

-- S5 atomic agent-configuration transaction syncs secret binding metadata and
-- encrypted secret versions through the same fenced transaction. These are the
-- config-path metadata/ciphertext tables only; credential-hash/token/private
-- key tables stay denied above.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.company_secrets,
  public.company_secret_versions,
  public.company_secret_bindings,
  public.user_secret_definitions,
  public.user_secret_declarations,
  public.secret_access_events
TO paperclip_fenced;--> statement-breakpoint

-- Inventory bookkeeping tables written inside a fenced participant transaction.
GRANT INSERT ON public.heartbeat_run_events TO paperclip_fenced;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.heartbeat_run_events_id_seq TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.issue_recovery_actions TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.issue_comments TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.issue_thread_interactions TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE ON public.issue_tree_holds TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.native_run_finalizations TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.native_run_results TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.status_decisions TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.status_decision_effects TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, UPDATE ON public.agent_session_goal_actions TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE ON public.execution_workspaces TO paperclip_fenced;--> statement-breakpoint

-- S6 agent purge transaction deletes dependency rows under the agent fence.
GRANT DELETE ON
  public.heartbeat_run_events,
  public.activity_log,
  public.issue_execution_decisions,
  public.issue_comments
TO paperclip_fenced;--> statement-breakpoint

-- Column-level UPDATE grants for issue claims, retries, conversation resets,
-- and lifecycle/status transitions touched by fenced participant transactions.
GRANT UPDATE (
  execution_run_id,
  execution_agent_name_key,
  execution_locked_at,
  checkout_run_id,
  status,
  execution_state,
  conversation_boundary_comment_id,
  conversation_session_generation,
  conversation_state,
  cancelled_at,
  completed_at,
  status_version,
  unblock_descriptor,
  execution_workspace_id,
  execution_workspace_preference,
  assignee_agent_id,
  created_by_agent_id,
  updated_at
) ON public.issues TO paperclip_fenced;--> statement-breakpoint

-- Agent bookkeeping and lifecycle configuration updated inside fenced
-- transactions. The 0375 guard columns (session_write_guard,
-- session_reset_epoch) stay outside this list: only the fence/cutover
-- functions may change those.
DO $$
DECLARE
  v_col text;
BEGIN
  FOR v_col IN
    SELECT column_name::text AS column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'agents'
      AND column_name NOT IN ('session_write_guard', 'session_reset_epoch')
  LOOP
    EXECUTE format('GRANT UPDATE (%I) ON public.agents TO paperclip_fenced', v_col);
  END LOOP;
END $$;--> statement-breakpoint
GRANT INSERT ON public.agent_config_revisions TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.resource_lifecycle_events TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (revoked_at) ON public.agent_api_keys TO paperclip_fenced;--> statement-breakpoint

-- Run-dispatch accounting transactions lock the company row before run locks.
GRANT UPDATE (id) ON public.companies TO paperclip_fenced;

--> statement-breakpoint
-- B4: least-privilege runtime grants for the non-superuser paperclip_app role.
-- Grants are additive/idempotent statements applied by the reviewed migration
-- pipeline. The runtime needs USAGE (not CREATE/ownership) on public, DML on
-- application tables/sequences/functions, while every 0375 protection (guard
-- columns, cutover/reset tables, application_instances, protected-table ACLs
-- and the private paperclip_fence schema) is preserved below.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM paperclip_app;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO paperclip_app;--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO paperclip_app;--> statement-breakpoint
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO paperclip_app;--> statement-breakpoint
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, paperclip_app;--> statement-breakpoint

-- Preserve 0375 revokes: fence control/reset tables and the private schema stay
-- closed to the runtime role, and application_instances keeps no DELETE.
REVOKE ALL ON public.agent_session_fence_cutovers, public.agent_session_reset_requests,
  public.agent_session_reset_request_tombstones FROM PUBLIC, paperclip_app;--> statement-breakpoint
REVOKE ALL ON public.application_instances FROM paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.application_instances TO paperclip_app;--> statement-breakpoint
REVOKE ALL ON SCHEMA paperclip_fence FROM PUBLIC, paperclip_app;--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA paperclip_fence FROM PUBLIC, paperclip_app;--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA paperclip_fence FROM PUBLIC, paperclip_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.result_is_expired(timestamptz, timestamptz) TO paperclip_fenced;--> statement-breakpoint

-- Preserve 0375 protected-table ACLs (DML for the observe phase; the 0375
-- triggers enforce the capability boundary after enforcement; no TRUNCATE).
-- Privilege-layer queue/acl split (§4.9.2a) remains a documented follow-up
-- requiring board/security review; this migration preserves the applied 0375
-- grants rather than half-converting all existing writers.
REVOKE ALL ON public.agent_task_sessions, public.agent_runtime_state,
  public.heartbeat_runs, public.agent_wakeup_requests FROM paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_task_sessions TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_runtime_state TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_runs TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_wakeup_requests TO paperclip_app;--> statement-breakpoint

-- Preserve the 0375 guard columns on agents: app may insert/update normal
-- columns but never session_write_guard or session_reset_epoch.
REVOKE UPDATE ON public.agents FROM paperclip_app;--> statement-breakpoint
REVOKE INSERT ON public.agents FROM paperclip_app;--> statement-breakpoint
DO $$
DECLARE
  v_col text;
BEGIN
  FOR v_col IN
    SELECT column_name::text AS column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'agents'
      AND column_name NOT IN ('session_write_guard', 'session_reset_epoch')
  LOOP
    EXECUTE format('GRANT UPDATE (%I) ON public.agents TO paperclip_app', v_col);
    EXECUTE format('GRANT INSERT (%I) ON public.agents TO paperclip_app', v_col);
  END LOOP;
END $$;--> statement-breakpoint
