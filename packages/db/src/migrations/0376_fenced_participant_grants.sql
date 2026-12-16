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

-- B6: explicit least-privilege read grants for the tables read by fenced
-- participant transactions and their shared read helpers. No blanket
-- schema-wide SELECT is granted. Credential, secret, auth, plugin-private,
-- control-plane and third-party integration tables stay unreadable.
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'accounting_runtime_baselines',
    'activity_log',
    'agent_commentary',
    'agent_config_revisions',
    'agent_instruction_heads',
    'agent_instruction_revisions',
    'agent_instruction_working_copies',
    'agent_memberships',
    'agent_runtime_state',
    'agent_session_fence_cutovers',
    'agent_session_goal_actions',
    'agent_session_reset_request_tombstones',
    'agent_session_reset_requests',
    'agent_task_sessions',
    'agent_wakeup_requests',
    'agents',
    'application_instances',
    'approval_comments',
    'approvals',
    'assets',
    'billing_invoice_lines',
    'billing_invoices',
    'budget_incidents',
    'budget_policies',
    'budget_reservations',
    'browser_use_runs',
    'case_access_sources',
    'chat_actions',
    'chat_agent_routes',
    'chat_completion_deliveries',
    'chat_conversations',
    'chat_deliveries',
    'chat_endpoint_leases',
    'chat_endpoint_resources',
    'chat_endpoints',
    'chat_message_links',
    'chat_publications',
    'chat_sdk_state',
    'chat_task_handoffs',
    'case_attachments',
    'case_documents',
    'case_events',
    'case_handoffs',
    'case_issue_links',
    'case_labels',
    'cases',
    'companies',
    'company_decision_models',
    'company_fast_responses',
    'company_logos',
    'company_memberships',
    'company_observability',
    'company_prompt_injection_prevention',
    'completion_contracts',
    'cost_adjustments',
    'cost_events',
    'decision_effect_executions',
    'decision_invocations',
    'decision_queue_items',
    'decision_queues',
    'decision_target_issues',
    'decisions',
    'document_annotation_anchor_snapshots',
    'document_annotation_comments',
    'document_annotation_threads',
    'document_memberships',
    'document_revisions',
    'documents',
    'dot_runner_assignments',
    'dot_runner_operations',
    'environment_leases',
    'environments',
    'execution_workspace_repositories',
    'execution_workspace_repository_access',
    'execution_workspace_repository_roots',
    'execution_workspace_restore_points',
    'execution_workspace_runtime_leases',
    'execution_workspaces',
    'external_agent_holds',
    'external_object_mentions',
    'external_objects',
    'finance_events',
    'folders',
    'goals',
    'heartbeat_run_events',
    'heartbeat_run_watchdog_decisions',
    'heartbeat_runs',
    'issue_access_grants',
    'issue_approvals',
    'issue_attachments',
    'issue_comments',
    'issue_create_idempotency_keys',
    'issue_documents',
    'issue_execution_decisions',
    'issue_inbox_archives',
    'issue_labels',
    'issue_plan_decompositions',
    'issue_question_response_deliveries',
    'issue_read_states',
    'issue_recovery_actions',
    'issue_reference_mentions',
    'issue_relations',
    'issue_thread_interactions',
    'issue_tree_hold_members',
    'issue_tree_holds',
    'issue_watchdogs',
    'issue_work_products',
    'issues',
    'labels',
    'managed_agent_profiles',
    'muse_runner_assignments',
    'muse_runner_operations',
    'native_run_finalizations',
    'native_run_results',
    'principal_permission_grants',
    'project_access_members',
    'project_goals',
    'project_memberships',
    'project_workspaces',
    'projects',
    'prompt_injection_invocations',
    'provider_billing_snapshots',
    'remote_agent_profiles',
    'resource_lifecycle_events',
    'routine_documents',
    'routine_revisions',
    'routine_runs',
    'routine_triggers',
    'routines',
    'run_identity_contexts',
    'run_usage_receipts',
    'runner_api_response_reservations',
    'status_card_updates',
    'status_cards',
    'status_decision_effects',
    'status_decisions',
    'summary_slots',
    'user_company_preferences',
    'user_inbox_agent_policies',
    'workspace_operations',
    'workspace_runtime_services'
  ] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON public.%I TO paperclip_fenced', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint

-- Defense in depth: ensure sensitive/private tables remain unreadable even if a
-- previous broad read grant existed. None of these tables are read by fenced
-- participant transactions.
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
    'chat_endpoint_leases',
    'chat_teams_file_transfers',
    'chat_voice_inbound_calls',
    'chat_voice_sessions',
    'connection_grants',
    'connection_grant_delegations',
    'connection_grant_members',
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
      EXECUTE format('REVOKE ALL ON public.%I FROM paperclip_fenced', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint

-- Budget exposure joins browser sessions by company/agent/issue identity only;
-- grant those columns without exposing session tokens or provider credentials.
GRANT SELECT (id, company_id, issue_id, agent_id) ON public.browser_use_sessions TO paperclip_fenced;--> statement-breakpoint

-- S5 configuration bookkeeping tables. Secret metadata/configuration writes
-- are performed only through the capability-validated SECURITY DEFINER
-- functions below; paperclip_fenced keeps no direct table DML or SELECT on
-- company_secret_* / user_secret_* / secret_access_events.
GRANT INSERT, UPDATE ON public.budget_policies, public.budget_incidents TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.activity_log, public.agent_config_revisions TO paperclip_fenced;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.resource_lifecycle_events_id_seq TO paperclip_fenced;--> statement-breakpoint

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
  public.issue_comments,
  public.principal_permission_grants,
  public.agents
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
  goal_id,
  started_at,
  cancelled_at,
  completed_at,
  status_version,
  last_status_decision_id,
  unblock_descriptor,
  execution_workspace_id,
  execution_workspace_preference,
  assignee_agent_id,
  created_by_agent_id,
  updated_at
) ON public.issues TO paperclip_fenced;--> statement-breakpoint

-- Explicit minimum column allowlist for fenced agent writes. The 0375 guard
-- columns (session_write_guard, session_reset_epoch) stay outside the list
-- (session_reset_epoch is granted separately by 0375 for guarded reset), and
-- identity, company, spending, created timestamps and creation actor stay
-- unwritable by the fenced role.
GRANT UPDATE (
  name,
  role,
  title,
  icon,
  appearance,
  reports_to,
  capabilities,
  adapter_type,
  adapter_config,
  runtime_config,
  default_environment_id,
  budget_monthly_cents,
  status,
  lifecycle_state,
  lifecycle_required_plugin_ids,
  lifecycle_holds,
  lifecycle_version,
  lifecycle_error,
  lifecycle_operation,
  pause_reason,
  paused_at,
  permissions,
  last_heartbeat_at,
  metadata,
  updated_at
) ON public.agents TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.resource_lifecycle_events TO paperclip_fenced;--> statement-breakpoint

-- The agent-delete inbox cleanup trigger updates the user inbox policy
-- allowlists. Keep it SECURITY DEFINER with a fixed search_path so the fenced
-- role does not receive direct UPDATE privilege on user_inbox_agent_policies.
ALTER FUNCTION public.remove_deleted_agent_from_inbox_policy_allowlists()
  SECURITY DEFINER SET search_path = public, pg_catalog;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.remove_deleted_agent_from_inbox_policy_allowlists() FROM PUBLIC;--> statement-breakpoint

-- Run-dispatch accounting transactions lock the company row before run locks.
GRANT UPDATE (id) ON public.companies TO paperclip_fenced;

--> statement-breakpoint
-- Constrained DB operations for the fenced role. Each function validates the
-- active agent fence capability (company + agent + backend + xact + GUC nonce)
-- for the target agent, and performs only the scoped operation. The fenced
-- role receives no direct privilege on secret metadata/ciphertext/audit tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.company_secrets,
  public.company_secret_versions,
  public.company_secret_bindings,
  public.user_secret_definitions,
  public.user_secret_declarations
TO paperclip_fence_owner;--> statement-breakpoint
GRANT SELECT, UPDATE, DELETE ON public.agent_api_keys TO paperclip_fence_owner;--> statement-breakpoint
GRANT SELECT, INSERT ON public.resource_lifecycle_events TO paperclip_fence_owner;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.resource_lifecycle_events_id_seq TO paperclip_fence_owner;--> statement-breakpoint
GRANT SELECT, UPDATE ON public.user_company_preferences TO paperclip_fence_owner;--> statement-breakpoint
GRANT SELECT ON public.instance_settings, public.tool_connections, public.connection_grants,
  public.chat_conversations, public.chat_endpoints, public.work_assessments,
  public.issues, public.heartbeat_runs, public.issue_thread_interactions TO paperclip_fence_owner;--> statement-breakpoint
GRANT SELECT, UPDATE ON public.connection_intent_deliveries TO paperclip_fence_owner;--> statement-breakpoint
GRANT UPDATE (reports_to) ON public.agents TO paperclip_fence_owner;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.require_active_agent_fence(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agents a
    WHERE a.id = p_agent_id AND a.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.direct_capability_ok(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
BEGIN
  IF session_user <> 'paperclip_fenced' THEN RETURN false; END IF;
  RETURN paperclip_fence.capability_is_valid(p_company_id, p_agent_id);
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.guard_fenced_agent_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = paperclip_fence, pg_catalog
AS $$
BEGIN
  IF session_user <> 'paperclip_fenced' OR current_user <> 'paperclip_fenced' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF NOT paperclip_fence.direct_capability_ok(OLD.company_id, OLD.id) THEN
      RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
    END IF;
    IF NOT paperclip_fence.direct_capability_ok(OLD.company_id, OLD.id) THEN
      RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER guard_fenced_agent_write
BEFORE UPDATE OR DELETE ON public.agents
FOR EACH ROW EXECUTE FUNCTION paperclip_fence.guard_fenced_agent_write();--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_company_secret_metadata(
  p_company_id uuid,
  p_agent_id uuid,
  p_secret_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object(
    'id', s.id, 'companyId', s.company_id, 'scope', s.scope, 'status', s.status
  ) INTO v_result
  FROM public.company_secrets s
  WHERE s.id = p_secret_id AND s.company_id = p_company_id
  LIMIT 1;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_user_secret_definition(
  p_company_id uuid,
  p_agent_id uuid,
  p_definition_id uuid,
  p_key text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object(
    'id', d.id,
    'companyId', d.company_id,
    'key', d.key,
    'name', d.name,
    'description', d.description,
    'status', d.status,
    'provider', d.provider,
    'managedMode', d.managed_mode,
    'providerConfigId', d.provider_config_id,
    'providerMetadata', d.provider_metadata,
    'usageGuidance', d.usage_guidance,
    'createdByAgentId', d.created_by_agent_id,
    'createdByUserId', d.created_by_user_id,
    'updatedByAgentId', d.updated_by_agent_id,
    'updatedByUserId', d.updated_by_user_id,
    'deletedAt', d.deleted_at,
    'createdAt', d.created_at,
    'updatedAt', d.updated_at
  ) INTO v_result
  FROM public.user_secret_definitions d
  WHERE d.company_id = p_company_id
    AND (
      (p_definition_id IS NOT NULL AND d.id = p_definition_id)
      OR (p_definition_id IS NULL AND d.key = p_key AND d.status <> 'deleted')
    )
  ORDER BY d.created_at
  LIMIT 1;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_ensure_claude_oauth_definition(
  p_company_id uuid,
  p_agent_id uuid,
  p_created_by_agent_id uuid,
  p_created_by_user_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT paperclip_fence.fenced_user_secret_definition(
    p_company_id, p_agent_id, NULL, 'CLAUDE_CODE_OAUTH_TOKEN'
  ) INTO v_result;
  IF v_result IS NOT NULL THEN RETURN v_result; END IF;
  INSERT INTO public.user_secret_definitions (
    company_id, key, name, description, status, provider, provider_config_id,
    managed_mode, provider_metadata, usage_guidance,
    created_by_agent_id, created_by_user_id, updated_by_agent_id, updated_by_user_id
  ) VALUES (
    p_company_id, 'CLAUDE_CODE_OAUTH_TOKEN', 'Claude Code OAuth token', NULL,
    'active', 'local_encrypted', NULL, 'paperclip_managed', NULL, NULL,
    p_created_by_agent_id, p_created_by_user_id, p_created_by_agent_id, p_created_by_user_id
  ) ON CONFLICT DO NOTHING;
  SELECT paperclip_fence.fenced_user_secret_definition(
    p_company_id, p_agent_id, NULL, 'CLAUDE_CODE_OAUTH_TOKEN'
  ) INTO v_result;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_claude_oauth_user_secret_status(
  p_company_id uuid,
  p_agent_id uuid,
  p_owner_user_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object('secretId', s.id, 'latestVersion', s.latest_version)
  INTO v_result
  FROM public.user_secret_definitions d
  JOIN public.company_secrets s
    ON s.company_id = d.company_id
   AND s.user_secret_definition_id = d.id
   AND s.scope = 'user'
   AND s.owner_user_id = p_owner_user_id
   AND s.status <> 'deleted'
  WHERE d.company_id = p_company_id
    AND d.key = 'CLAUDE_CODE_OAUTH_TOKEN'
    AND d.status <> 'deleted'
    AND d.name = 'Claude Code OAuth token'
    AND d.provider = 'local_encrypted'
    AND d.managed_mode = 'paperclip_managed'
    AND d.status = 'active'
  LIMIT 1;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_create_managed_local_secret(
  p_company_id uuid,
  p_agent_id uuid,
  p_name text,
  p_key text,
  p_material jsonb,
  p_value_sha256 text,
  p_fingerprint_sha256 text,
  p_description text,
  p_created_by_agent_id uuid,
  p_created_by_user_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_secret_id uuid;
  v_row public.company_secrets%ROWTYPE;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  IF EXISTS (
    SELECT 1 FROM public.company_secrets s
    WHERE s.company_id = p_company_id AND s.scope = 'company' AND s.name = p_name AND s.status <> 'deleted'
  ) THEN
    RAISE EXCEPTION 'secret_name_exists' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.company_secrets s
    WHERE s.company_id = p_company_id AND s.scope = 'company' AND s.key = p_key AND s.status <> 'deleted'
  ) THEN
    RAISE EXCEPTION 'secret_key_exists' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.company_secrets (
    company_id, scope, key, name, provider, provider_config_id, status,
    managed_mode, external_ref, provider_metadata, latest_version, description,
    created_by_agent_id, created_by_user_id
  ) VALUES (
    p_company_id, 'company', p_key, p_name, 'local_encrypted', NULL, 'archived',
    'paperclip_managed', NULL, NULL, 0, p_description,
    p_created_by_agent_id, p_created_by_user_id
  ) RETURNING id INTO v_secret_id;
  INSERT INTO public.company_secret_versions (
    secret_id, version, material, value_sha256, fingerprint_sha256,
    provider_version_ref, status, created_by_agent_id, created_by_user_id
  ) VALUES (
    v_secret_id, 1, p_material, p_value_sha256, p_fingerprint_sha256,
    NULL, 'current', p_created_by_agent_id, p_created_by_user_id
  );
  UPDATE public.company_secrets
  SET status = 'active', latest_version = 1, last_rotated_at = now(), updated_at = now()
  WHERE id = v_secret_id
  RETURNING * INTO v_row;
  RETURN jsonb_build_object(
    'id', v_row.id, 'companyId', v_row.company_id, 'scope', v_row.scope,
    'key', v_row.key, 'name', v_row.name, 'provider', v_row.provider,
    'status', v_row.status, 'managedMode', v_row.managed_mode,
    'latestVersion', v_row.latest_version, 'description', v_row.description,
    'providerMetadata', v_row.provider_metadata
  );
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_replace_agent_secret_bindings(
  p_company_id uuid,
  p_agent_id uuid,
  p_replace_all boolean,
  p_path_prefixes jsonb,
  p_bindings jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_bindings jsonb := COALESCE(p_bindings, '[]'::jsonb);
  v_prefix text;
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  IF jsonb_typeof(v_bindings) <> 'array' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_bindings) AS b(secret_id uuid, config_path text)
    WHERE b.secret_id IS NULL
       OR b.config_path IS NULL OR b.config_path = ''
       OR NOT EXISTS (
         SELECT 1 FROM public.company_secrets s
         WHERE s.id = b.secret_id
           AND s.company_id = p_company_id
           AND s.scope = 'company'
           AND s.status <> 'deleted'
       )
  ) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF COALESCE(p_replace_all, false) THEN
    DELETE FROM public.company_secret_bindings
    WHERE company_id = p_company_id AND target_type = 'agent' AND target_id = p_agent_id::text;
  ELSIF p_path_prefixes IS NOT NULL AND jsonb_typeof(p_path_prefixes) = 'array' AND jsonb_array_length(p_path_prefixes) > 0 THEN
    FOR v_prefix IN SELECT jsonb_array_elements_text(p_path_prefixes) LOOP
      DELETE FROM public.company_secret_bindings
      WHERE company_id = p_company_id AND target_type = 'agent' AND target_id = p_agent_id::text
        AND (config_path = v_prefix OR config_path LIKE v_prefix || '.%');
    END LOOP;
  ELSE
    DELETE FROM public.company_secret_bindings
    WHERE company_id = p_company_id AND target_type = 'agent' AND target_id = p_agent_id::text;
  END IF;
  INSERT INTO public.company_secret_bindings (
    company_id, secret_id, target_type, target_id, config_path,
    version_selector, required, label, projection_class, projection_allowlist_key
  )
  SELECT
    p_company_id, b.secret_id, 'agent', p_agent_id::text, b.config_path,
    COALESCE(b.version_selector, 'latest'), COALESCE(b.required, true),
    b.label, COALESCE(b.projection_class, 'unclassified'), b.projection_allowlist_key
  FROM jsonb_to_recordset(v_bindings) AS b(
    secret_id uuid, config_path text, version_selector text, required boolean,
    label text, projection_class text, projection_allowlist_key text
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_replace_agent_user_secret_declarations(
  p_company_id uuid,
  p_agent_id uuid,
  p_replace_all boolean,
  p_path_prefix text,
  p_declarations jsonb
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_declarations jsonb := COALESCE(p_declarations, '[]'::jsonb);
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  IF jsonb_typeof(v_declarations) <> 'array' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(v_declarations) AS d(user_secret_definition_id uuid, config_path text)
    WHERE d.user_secret_definition_id IS NULL
       OR d.config_path IS NULL OR d.config_path = ''
       OR NOT EXISTS (
         SELECT 1 FROM public.user_secret_definitions def
         WHERE def.id = d.user_secret_definition_id
           AND def.company_id = p_company_id
           AND def.status <> 'deleted'
       )
  ) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF COALESCE(p_replace_all, false) THEN
    DELETE FROM public.user_secret_declarations
    WHERE company_id = p_company_id AND target_type = 'agent' AND target_id = p_agent_id::text;
  ELSIF p_path_prefix IS NOT NULL AND p_path_prefix <> '' THEN
    DELETE FROM public.user_secret_declarations
    WHERE company_id = p_company_id AND target_type = 'agent' AND target_id = p_agent_id::text
      AND config_path LIKE p_path_prefix || '.%';
  END IF;
  INSERT INTO public.user_secret_declarations (
    company_id, user_secret_definition_id, target_type, target_id,
    config_path, env_key, version_selector, required, allow_missing_override, label
  )
  SELECT
    p_company_id, d.user_secret_definition_id, 'agent', p_agent_id::text,
    d.config_path, d.env_key, COALESCE(d.version_selector, 'latest'),
    COALESCE(d.required, true), COALESCE(d.allow_missing_override, false), d.label
  FROM jsonb_to_recordset(v_declarations) AS d(
    user_secret_definition_id uuid, config_path text, env_key text,
    version_selector text, required boolean, allow_missing_override boolean, label text
  );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_instance_censor_username_flag(
  p_company_id uuid,
  p_agent_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_enabled boolean := false;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT COALESCE((s.general->>'censorUsernameInLogs')::boolean, false)
  INTO v_enabled
  FROM public.instance_settings s
  WHERE s.singleton_key = 'default'
  LIMIT 1;
  RETURN COALESCE(v_enabled, false);
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_clear_primary_agent(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_user_ids jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  WITH updated AS (
    UPDATE public.user_company_preferences
    SET primary_agent_id = NULL, updated_at = now()
    WHERE company_id = p_company_id AND primary_agent_id = p_agent_id
    RETURNING user_id
  )
  SELECT COALESCE(jsonb_agg(user_id ORDER BY user_id), '[]'::jsonb) INTO v_user_ids FROM updated;
  RETURN v_user_ids;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_revoke_agent_api_keys(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  UPDATE public.agent_api_keys
  SET revoked_at = now()
  WHERE company_id = p_company_id AND agent_id = p_agent_id AND revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_delete_agent_api_keys(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  DELETE FROM public.agent_api_keys
  WHERE company_id = p_company_id AND agent_id = p_agent_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_detach_agent_reports(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  UPDATE public.agents
  SET reports_to = NULL
  WHERE company_id = p_company_id AND reports_to = p_agent_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_instance_settings(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object(
    'general', COALESCE(s.general, '{}'::jsonb),
    'experimental', COALESCE(s.experimental, '{}'::jsonb)
  ) INTO v_result
  FROM public.instance_settings s
  WHERE s.singleton_key = 'default'
  LIMIT 1;
  RETURN COALESCE(v_result, jsonb_build_object('general', '{}'::jsonb, 'experimental', '{}'::jsonb));
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_chat_connection_binding(
  p_company_id uuid,
  p_agent_id uuid,
  p_issue_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object(
    'state', c.state,
    'endpointStatus', e.status,
    'connectionStatus', tc.status,
    'connectionEnabled', tc.enabled
  ) INTO v_result
  FROM public.chat_conversations c
  JOIN public.issues i
    ON i.company_id = c.company_id AND i.id = c.issue_id
  LEFT JOIN public.chat_endpoints e
    ON e.company_id = p_company_id AND e.id = c.endpoint_id
  LEFT JOIN public.tool_connections tc
    ON tc.company_id = p_company_id AND tc.id = e.connection_id
  WHERE c.company_id = p_company_id AND c.issue_id = p_issue_id
    AND (
      i.assignee_agent_id = p_agent_id
      OR i.conversation_agent_id = p_agent_id
      OR EXISTS (
        SELECT 1 FROM public.heartbeat_runs h
        WHERE h.company_id = p_company_id
          AND h.issue_id = p_issue_id
          AND h.agent_id = p_agent_id
          AND h.id IN (i.execution_run_id, i.checkout_run_id)
      )
    )
  LIMIT 1;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_work_assessment_lineage(
  p_company_id uuid,
  p_agent_id uuid,
  p_assessment_id uuid,
  p_issue_id uuid,
  p_run_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  SELECT jsonb_build_object(
    'id', w.id,
    'supersedesAssessmentId', w.supersedes_assessment_id
  ) INTO v_result
  FROM public.work_assessments w
  JOIN public.heartbeat_runs h
    ON h.company_id = w.company_id
   AND h.issue_id = w.issue_id
   AND h.id = w.run_id
  WHERE w.id = p_assessment_id
    AND w.company_id = p_company_id
    AND w.issue_id = p_issue_id
    AND p_run_id IS NOT NULL
    AND w.run_id = p_run_id
    AND h.agent_id = p_agent_id
  LIMIT 1;
  RETURN v_result;
END $$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_fence.fenced_rearm_connection_intent_delivery(
  p_company_id uuid,
  p_agent_id uuid,
  p_interaction_id uuid,
  p_now timestamptz
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM paperclip_fence.require_active_agent_fence(p_company_id, p_agent_id);
  UPDATE public.connection_intent_deliveries d
  SET delivered_at = NULL, next_attempt_at = p_now
  WHERE d.company_id = p_company_id
    AND d.interaction_id = p_interaction_id
    AND EXISTS (
      SELECT 1
      FROM public.issue_thread_interactions it
      JOIN public.issues i
        ON i.company_id = it.company_id AND i.id = it.issue_id
      WHERE it.id = d.interaction_id
        AND it.company_id = p_company_id
        AND it.kind = 'connection_intent'
        AND (
          i.assignee_agent_id = p_agent_id
          OR i.conversation_agent_id = p_agent_id
          OR EXISTS (
            SELECT 1 FROM public.heartbeat_runs h
            WHERE h.company_id = p_company_id
              AND h.issue_id = i.id
              AND h.agent_id = p_agent_id
              AND h.id IN (i.execution_run_id, i.checkout_run_id)
          )
        )
    );
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;--> statement-breakpoint

ALTER FUNCTION paperclip_fence.require_active_agent_fence(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.direct_capability_ok(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.guard_fenced_agent_write() OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_company_secret_metadata(uuid, uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_user_secret_definition(uuid, uuid, uuid, text) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_ensure_claude_oauth_definition(uuid, uuid, uuid, text) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_claude_oauth_user_secret_status(uuid, uuid, text) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_create_managed_local_secret(uuid, uuid, text, text, jsonb, text, text, text, uuid, text) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_replace_agent_secret_bindings(uuid, uuid, boolean, jsonb, jsonb) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_replace_agent_user_secret_declarations(uuid, uuid, boolean, text, jsonb) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_instance_censor_username_flag(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_clear_primary_agent(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_revoke_agent_api_keys(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_delete_agent_api_keys(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_detach_agent_reports(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_instance_settings(uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_chat_connection_binding(uuid, uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_work_assessment_lineage(uuid, uuid, uuid, uuid, uuid) OWNER TO paperclip_fence_owner;--> statement-breakpoint
ALTER FUNCTION paperclip_fence.fenced_rearm_connection_intent_delivery(uuid, uuid, uuid, timestamptz) OWNER TO paperclip_fence_owner;--> statement-breakpoint

DO $$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'paperclip_fence.require_active_agent_fence(uuid,uuid)',
    'paperclip_fence.direct_capability_ok(uuid,uuid)',
    'paperclip_fence.guard_fenced_agent_write()',
    'paperclip_fence.fenced_company_secret_metadata(uuid,uuid,uuid)',
    'paperclip_fence.fenced_user_secret_definition(uuid,uuid,uuid,text)',
    'paperclip_fence.fenced_ensure_claude_oauth_definition(uuid,uuid,uuid,text)',
    'paperclip_fence.fenced_claude_oauth_user_secret_status(uuid,uuid,text)',
    'paperclip_fence.fenced_create_managed_local_secret(uuid,uuid,text,text,jsonb,text,text,text,uuid,text)',
    'paperclip_fence.fenced_replace_agent_secret_bindings(uuid,uuid,boolean,jsonb,jsonb)',
    'paperclip_fence.fenced_replace_agent_user_secret_declarations(uuid,uuid,boolean,text,jsonb)',
    'paperclip_fence.fenced_instance_censor_username_flag(uuid,uuid)',
    'paperclip_fence.fenced_clear_primary_agent(uuid,uuid)',
    'paperclip_fence.fenced_revoke_agent_api_keys(uuid,uuid)',
    'paperclip_fence.fenced_delete_agent_api_keys(uuid,uuid)',
    'paperclip_fence.fenced_detach_agent_reports(uuid,uuid)',
    'paperclip_fence.fenced_instance_settings(uuid,uuid)',
    'paperclip_fence.fenced_chat_connection_binding(uuid,uuid,uuid)',
    'paperclip_fence.fenced_work_assessment_lineage(uuid,uuid,uuid,uuid,uuid)',
    'paperclip_fence.fenced_rearm_connection_intent_delivery(uuid,uuid,uuid,timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM paperclip_app', v_fn);
  END LOOP;
END $$;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.require_active_agent_fence(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.direct_capability_ok(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_company_secret_metadata(uuid, uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_user_secret_definition(uuid, uuid, uuid, text) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_ensure_claude_oauth_definition(uuid, uuid, uuid, text) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_claude_oauth_user_secret_status(uuid, uuid, text) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_create_managed_local_secret(uuid, uuid, text, text, jsonb, text, text, text, uuid, text) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_replace_agent_secret_bindings(uuid, uuid, boolean, jsonb, jsonb) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_replace_agent_user_secret_declarations(uuid, uuid, boolean, text, jsonb) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_instance_censor_username_flag(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_clear_primary_agent(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_revoke_agent_api_keys(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_delete_agent_api_keys(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_detach_agent_reports(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_instance_settings(uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_chat_connection_binding(uuid, uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_work_assessment_lineage(uuid, uuid, uuid, uuid, uuid) TO paperclip_fenced;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.fenced_rearm_connection_intent_delivery(uuid, uuid, uuid, timestamptz) TO paperclip_fenced;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION paperclip_fence.fenced_replace_agent_secret_bindings(uuid, uuid, boolean, jsonb, jsonb) FROM paperclip_app;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION paperclip_fence.fenced_replace_agent_user_secret_declarations(uuid, uuid, boolean, text, jsonb) FROM paperclip_app;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION paperclip_fence.fenced_create_managed_local_secret(uuid, uuid, text, text, jsonb, text, text, text, uuid, text) FROM paperclip_app;--> statement-breakpoint

-- B4: least-privilege runtime grants for the non-superuser paperclip_app role.
-- Grants are explicit and additive for reviewed application tables only. The
-- runtime receives USAGE (not CREATE/ownership) on public, DML on the named
-- application tables/sequences/functions, while secret material, credentials,
-- authentication/token stores, plugin-private state, 0375 cutover/reset tables,
-- `application_instances` (SELECT/INSERT/UPDATE only), and protected-table ACLs
-- keep their reviewed boundaries.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM paperclip_app;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO paperclip_app;--> statement-breakpoint
-- Remove any stale broad table privilege before the explicit allowlist below.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM paperclip_app;--> statement-breakpoint
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'accounting_runtime_baselines', 'activity_log', 'agent_commentary', 'agent_config_revisions', 'agent_instruction_heads', 'agent_instruction_revisions',
    'agent_instruction_working_copies', 'agent_memberships', 'agent_session_goal_actions', 'agents', 'ai_connection_defaults', 'ai_connection_pools',
    'ai_connection_router_cursors', 'ai_connection_task_pins', 'ai_provider_defaults', 'ai_subscription_connections', 'ai_subscription_prices', 'ai_subscriptions',
    'announcement_dismissals', 'announcement_publications', 'approval_comments', 'approvals', 'assets', 'billing_invoice_lines',
    'billing_invoices', 'browser_use_browsers', 'browser_use_runs', 'browser_use_settings', 'budget_incidents', 'budget_policies',
    'budget_reservations', 'built_in_managed_resources', 'case_access_sources', 'case_attachments', 'case_documents', 'case_events',
    'case_handoffs', 'case_issue_links', 'case_labels', 'cases', 'chat_actions', 'chat_agent_routes',
    'chat_completion_deliveries', 'chat_conversations', 'chat_deliveries', 'chat_discord_command_owners', 'chat_endpoint_resources', 'chat_endpoints',
    'chat_external_principals', 'chat_github_configurations', 'chat_github_reviews', 'chat_message_links', 'chat_publications', 'chat_sdk_state',
    'chat_slack_manager_grants', 'chat_slack_registrations', 'chat_task_handoffs', 'chat_voice_callbacks', 'chat_voice_phone_lines', 'chat_voice_replies',
    'chat_voice_reports', 'chat_voice_tool_calls', 'companies', 'company_decision_models', 'company_fast_responses', 'company_logos',
    'company_memberships', 'company_observability', 'company_onboarding_seeds', 'company_prompt_injection_prevention', 'company_skill_comments', 'company_skill_import_budgets',
    'company_skill_policies', 'company_skill_repository_snapshots', 'company_skill_source_entries', 'company_skill_sources', 'company_skill_stars', 'company_skill_test_inputs',
    'company_skill_test_run_templates', 'company_skill_test_runs', 'company_skill_versions', 'company_skills', 'company_transfer_runs', 'company_user_sidebar_preferences',
    'completion_contracts', 'connection_event_deliveries', 'connection_intent_deliveries', 'cost_adjustments', 'cost_events', 'decision_archive_notification_outbox',
    'decision_bundles', 'decision_effect_executions', 'decision_invocations', 'decision_queue_items', 'decision_queues', 'decision_retention',
    'decision_target_issues', 'decision_training_examples', 'decision_triage', 'decision_triage_events', 'decisions', 'document_annotation_anchor_snapshots',
    'document_annotation_comments', 'document_annotation_threads', 'document_memberships', 'document_revisions', 'documents', 'dot_mailbox_items',
    'dot_runner_assignments', 'dot_runner_operations', 'email_endpoints', 'email_messages', 'email_sends', 'environment_custom_image_setup_sessions',
    'environment_custom_image_templates', 'environment_leases', 'environments', 'execution_workspace_repositories', 'execution_workspace_repository_access', 'execution_workspace_repository_roots',
    'execution_workspace_restore_points', 'execution_workspace_runtime_leases', 'execution_workspaces', 'external_agent_holds', 'external_object_mentions', 'fast_response_requests',
    'feedback_exports', 'feedback_votes', 'finance_events', 'folders', 'goals', 'grok_bot_routines',
    'heartbeat_run_events', 'heartbeat_run_watchdog_decisions', 'inbox_dismissals', 'instance_settings', 'instance_user_roles', 'issue_access_grants',
    'issue_approvals', 'issue_attachments', 'issue_comments', 'issue_create_idempotency_keys', 'issue_documents', 'issue_execution_decisions',
    'issue_inbox_archives', 'issue_labels', 'issue_plan_decompositions', 'issue_question_response_deliveries', 'issue_read_states', 'issue_recovery_actions',
    'issue_reference_mentions', 'issue_relations', 'issue_thread_interactions', 'issue_tree_hold_members', 'issue_tree_holds', 'issue_watchdogs',
    'issue_work_products', 'issues', 'labels', 'managed_agent_profiles', 'mcp_attachment_uploads', 'mcp_event_admissions',
    'mcp_event_deliveries', 'mcp_event_subscriptions', 'mcp_mutation_receipts', 'muse_idle_receipts', 'muse_input_deliveries', 'muse_mailbox_items',
    'muse_receiver_contact_buckets', 'muse_runner_assignments', 'muse_runner_operations', 'native_run_finalizations', 'native_run_results', 'pipeline_automation_executions',
    'pipeline_case_blockers', 'pipeline_case_documents', 'pipeline_case_events', 'pipeline_case_issue_links', 'pipeline_cases', 'pipeline_documents',
    'pipeline_stages', 'pipeline_transitions', 'pipelines', 'plugin_company_settings', 'plugin_database_namespaces', 'plugin_job_runs',
    'plugin_lifecycle_acknowledgments', 'plugin_managed_resources', 'plugin_migrations', 'plugins', 'principal_permission_grants', 'project_access_members',
    'project_goals', 'project_memberships', 'project_skill_sources', 'project_workspaces', 'projects', 'prompt_injection_invocations',
    'provider_billing_snapshots', 'provider_trace_records', 'remote_agent_profiles', 'resource_lifecycle_events', 'routine_documents', 'routine_revisions',
    'routine_runs', 'routine_triggers', 'routines', 'run_identity_contexts', 'run_usage_receipts', 'runner_api_response_reservations',
    'smoke_run_steps', 'smoke_runs', 'status_card_updates', 'status_cards', 'status_decision_effects', 'status_decisions',
    'summary_slots', 'tool_action_deliveries', 'tool_action_requests', 'tool_applications', 'tool_call_events', 'tool_catalog_entries',
    'tool_connection_app_snapshots', 'tool_connection_app_syncs', 'tool_connection_installs', 'tool_connections', 'tool_gateway_rate_limit_counters', 'tool_invocations',
    'tool_mcp_gateways', 'tool_policies', 'tool_profile_bindings', 'tool_profile_entries', 'tool_profiles', 'tool_rate_limit_counters',
    'tool_runtime_metric_counters', 'tool_runtime_slots', 'tool_stdio_command_templates', 'user_company_preferences', 'user_inbox_agent_policies', 'user_sidebar_preferences',
    'work_assessments', 'workflows', 'workspace_operations', 'workspace_runtime_services'
  ] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO paperclip_app', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- Explicit reviewed sequence and function allowlists for paperclip_app.
-- The runtime role receives no blanket sequence or function grant; PUBLIC
-- defaults are revoked for public functions so previously restricted helpers
-- cannot be re-enabled by a schema-wide grant.
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, paperclip_app;--> statement-breakpoint
-- Revoke PUBLIC/app EXECUTE from application-owned public functions while
-- leaving extension-owned functions (for example fuzzystrmatch/levenshtein_less_equal
-- and pg_trgm runtime helpers) on their extension defaults; those are used by
-- normal runtime search queries.
DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass
          AND d.objid = p.oid
          AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, paperclip_app', v_fn);
  END LOOP;
END $$;--> statement-breakpoint
DO $$
DECLARE
  v_sequence text;
BEGIN
  FOREACH v_sequence IN ARRAY ARRAY[
    'public.chat_telegram_draft_ids',
    'public.dot_mailbox_items_id_seq',
    'public.heartbeat_run_events_id_seq',
    'public.muse_mailbox_items_id_seq',
    'public.resource_lifecycle_events_id_seq'
  ] LOOP
    IF to_regclass(v_sequence) IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO paperclip_app', v_sequence);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- Direct application entry points (also granted by 0375) and helper functions
-- invoked by table triggers on behalf of the application, fenced, and fence
-- owner roles. Trigger functions themselves still fire without an EXECUTE
-- grant; the reopened inbox-policy cleanup trigger function is not granted.
DO $$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.finalize_run_status(uuid,uuid,uuid,text,text)',
    'public.finalize_wakeup_request(uuid,uuid,uuid,text,text)'
  ] LOOP
    IF to_regprocedure(v_fn) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO paperclip_app', v_fn);
    END IF;
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.paperclip_record_agent_runtime(uuid,uuid)',
    'public.paperclip_invalidate_company_agent_runtimes(uuid)',
    'public.paperclip_invalidate_skill_source_runtimes(uuid,uuid[])',
    'public.paperclip_agent_selects_runtime_skill(jsonb,text,text,text)',
    'public.paperclip_invalidate_connector_agent(uuid,uuid)',
    'public.paperclip_invalidate_connector_company(uuid)',
    'public.paperclip_connector_policy_targets(uuid,jsonb)',
    'public.paperclip_connector_uses_secret(uuid,uuid)'
  ] LOOP
    IF to_regprocedure(v_fn) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO paperclip_app, paperclip_fenced, paperclip_fence_owner', v_fn);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM PUBLIC, paperclip_app;--> statement-breakpoint

-- Defense in depth: these runtime-owned authentication, secret, integration,
-- plugin and lease tables are never PUBLIC-readable. They are explicitly
-- granted to paperclip_app below (the server runtime still queries them in its
-- normal non-fenced paths), while paperclip_fenced remains denied by the
-- fenced role boundary above.
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'account', 'adapter_auth_sessions', 'agent_api_keys', 'agent_identity_keys', 'board_api_keys',
    'browser_use_sessions', 'chat_endpoint_leases', 'chat_github_registrations', 'chat_identity_links', 'chat_teams_file_transfers',
    'chat_voice_inbound_calls', 'chat_voice_sessions', 'cli_auth_challenges', 'company_secret_bindings', 'company_secret_proposals',
    'company_secret_provider_configs', 'company_secret_versions', 'company_secrets', 'connection_grant_delegations', 'connection_grant_members',
    'connection_grants', 'connection_token_issuances', 'dot_agent_bindings', 'external_objects', 'grok_bot_dispatches',
    'invites', 'join_requests', 'mcp_file_tickets', 'mcp_oauth_clients', 'mcp_oauth_device_requests',
    'mcp_oauth_grants', 'mcp_oauth_metadata_admissions', 'mcp_oauth_requests', 'mcp_oauth_tokens', 'muse_agent_bindings',
    'muse_credentials', 'plugin_config', 'plugin_entities', 'plugin_jobs', 'plugin_logs',
    'plugin_state', 'plugin_webhook_deliveries', 'routine_webhook_test_receipts', 'secret_access_events', 'session',
    'tool_access_audit_events', 'tool_gateway_sessions', 'tool_mcp_gateway_tokens', 'tool_oauth_states', 'user',
    'user_secret_declarations', 'user_secret_definitions', 'verification'
  ] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint

-- B4 runtime subsystem grants. These tables are owned by application features
-- that the normal (non-fenced) paperclip_app server serves directly: Better
-- Auth login/session resolution, company/user secret management, plugin
-- state/jobs/config/logs/webhooks, connection/MCP/OAuth credential flows, and
-- chat endpoint leases. Each table is listed explicitly with the minimum verbs
-- its runtime paths use; paperclip_app still has no DDL/ownership/TRUNCATE and
-- paperclip_fenced has no grant on these tables.
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'account', 'adapter_auth_sessions', 'agent_api_keys', 'agent_identity_keys', 'board_api_keys',
    'browser_use_sessions', 'chat_endpoint_leases', 'chat_github_registrations', 'chat_identity_links', 'chat_teams_file_transfers',
    'chat_voice_inbound_calls', 'chat_voice_sessions', 'cli_auth_challenges', 'company_secret_bindings', 'company_secret_proposals',
    'company_secret_provider_configs', 'company_secret_versions', 'company_secrets', 'connection_grant_delegations', 'connection_grant_members',
    'connection_grants', 'connection_token_issuances', 'dot_agent_bindings', 'external_objects', 'grok_bot_dispatches',
    'invites', 'join_requests', 'mcp_file_tickets', 'mcp_oauth_clients', 'mcp_oauth_device_requests',
    'mcp_oauth_grants', 'mcp_oauth_metadata_admissions', 'mcp_oauth_requests', 'mcp_oauth_tokens', 'muse_agent_bindings',
    'muse_credentials', 'plugin_config', 'plugin_entities', 'plugin_jobs', 'plugin_state',
    'plugin_webhook_deliveries', 'session', 'tool_access_audit_events', 'tool_gateway_sessions', 'tool_mcp_gateway_tokens',
    'tool_oauth_states', 'user', 'user_secret_declarations', 'user_secret_definitions', 'verification'
  ] LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO paperclip_app', v_table);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.plugin_logs TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT ON public.secret_access_events TO paperclip_app;--> statement-breakpoint
GRANT SELECT, INSERT ON public.routine_webhook_test_receipts TO paperclip_app;--> statement-breakpoint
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

-- Preserve the 0375 guard columns on agents: app may update normal columns
-- but never session_write_guard or session_reset_epoch. INSERT stays allowed
-- because Drizzle includes default-valued columns (including the guard
-- columns) explicitly in INSERT statements, and 0375's guard boundary is the
-- UPDATE denial plus the row trigger.
REVOKE UPDATE ON public.agents FROM paperclip_app;--> statement-breakpoint
GRANT INSERT ON public.agents TO paperclip_app;--> statement-breakpoint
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
  END LOOP;
END $$;--> statement-breakpoint
