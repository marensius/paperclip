-- MAR-1208 / MAR-1729: plan rev. 13 §4.9.2a privilege-layer queue-ACL split.
--
-- Forward-only remediation for the C3/C4 ACL gap identified in MAR-1728.
-- 0375/0376/0377 remain applied and are neither modified nor replayed here;
-- the enforced guard, cutover state, TRUNCATE bans, and triggers stay intact.
--
-- paperclip_app keeps SELECT and column-level UPDATE only on the pinned benign
-- columns of the two protected queue tables. Table-level INSERT, UPDATE, and
-- DELETE are removed, so admission-column writes and all queue inserts/deletes
-- fail at the privilege layer with 42501 before the trigger runs. The approved
-- terminal finalizers remain executable. paperclip_fenced keeps its protected
-- table DML grants.
--
-- The catalog integrity assertion is extended to verify this ACL split against
-- paperclip_fence.queue_transition_policy; its schema pin is refreshed in the
-- same transaction so assert_fence_integrity and C4 record checks enforce it.

REVOKE ALL ON public.heartbeat_runs, public.agent_wakeup_requests
  FROM PUBLIC, paperclip_app;--> statement-breakpoint
REVOKE TRUNCATE ON public.heartbeat_runs, public.agent_wakeup_requests
  FROM PUBLIC, paperclip_app, paperclip_fenced;--> statement-breakpoint
GRANT SELECT ON public.heartbeat_runs, public.agent_wakeup_requests TO paperclip_app;--> statement-breakpoint
GRANT UPDATE (
  finished_at, error, external_run_id, context_snapshot, created_at, updated_at, exit_code, signal,
  usage_json, result_json, session_id_before, session_id_after, log_store, log_ref, log_bytes,
  log_sha256, log_compressed, stdout_excerpt, stderr_excerpt, error_code, process_pid,
  process_group_id, process_started_at, last_output_at, last_output_seq, last_output_stream,
  last_output_bytes, issue_comment_satisfied_by_comment_id, liveness_state, liveness_reason,
  last_useful_action_at, runtime_mode_resolver_version, runtime_mode_reason,
  runtime_mode_resolved_at, runner_profile_json, native_session_id, native_issue_id, driver_kind,
  driver_version, completion_contract_id, completion_contract_sha256, next_event_seq, native_phase,
  native_phase_updated_at, cost_accounting_pending, cost_accounted_at,
  accounting_projection_version, accounting_last_attempt_at, accounting_last_error,
  accounting_attempt_count, execution_status_delivery_id, controller_boot_id, execution_stage
) ON public.heartbeat_runs TO paperclip_app;--> statement-breakpoint
GRANT UPDATE (
  finished_at, error, created_at, updated_at
) ON public.agent_wakeup_requests TO paperclip_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.finalize_run_status(uuid, uuid, uuid, text, text) TO paperclip_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.finalize_wakeup_request(uuid, uuid, uuid, text, text) TO paperclip_app;--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.assert_fence_catalog_integrity()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_owner text;
  v_rolcanlogin boolean;
  v_rolsuper boolean;
  v_pin text;
  v_fn text;
  v_oid oid;
  v_table text;
  v_actual text[];
  v_admission text[];
  v_benign text[];
  v_col text;
  v_cnt integer;
  v_role text;
  v_trig record;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF pg_has_role('paperclip_app', 'paperclip_fenced', 'member')
     OR pg_has_role('paperclip_app', 'paperclip_fence_owner', 'member')
     OR pg_has_role('paperclip_fenced', 'paperclip_app', 'member') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;

  SELECT rolcanlogin, rolsuper INTO v_rolcanlogin, v_rolsuper
  FROM pg_roles WHERE rolname = 'paperclip_fence_owner';
  IF NOT FOUND OR v_rolcanlogin OR v_rolsuper THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT rolcanlogin, rolsuper INTO v_rolcanlogin, v_rolsuper
  FROM pg_roles WHERE rolname = 'paperclip_fenced';
  IF NOT FOUND OR NOT v_rolcanlogin OR v_rolsuper THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT rolcanlogin, rolsuper INTO v_rolcanlogin, v_rolsuper
  FROM pg_roles WHERE rolname = 'paperclip_app';
  IF NOT FOUND OR NOT v_rolcanlogin OR v_rolsuper THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;

  SELECT pg_get_userbyid(nspowner) INTO v_owner
  FROM pg_namespace WHERE nspname = 'paperclip_fence';
  IF v_owner IS DISTINCT FROM 'paperclip_fence_owner' THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;

  SELECT value INTO v_pin FROM paperclip_fence.schema_pins WHERE key = 'policy_version';
  IF v_pin IS DISTINCT FROM 'v1' THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT value INTO v_pin FROM paperclip_fence.schema_pins WHERE key = 'queue_policy_digest';
  IF v_pin IS NULL OR paperclip_fence.queue_policy_digest() IS DISTINCT FROM v_pin THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT value INTO v_pin FROM paperclip_fence.schema_pins WHERE key = 'protected_fk_digest';
  IF v_pin IS NULL OR paperclip_fence.protected_fk_digest() IS DISTINCT FROM v_pin THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT value INTO v_pin FROM paperclip_fence.schema_pins WHERE key = 'writer_inventory_digest';
  IF v_pin IS DISTINCT FROM 's1-writer-inventory-v1' THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF (SELECT array_agg(probe_key || ':' || probe_version ORDER BY probe_key)
      FROM paperclip_fence.cutover_probe_policy)
     IS DISTINCT FROM ARRAY[
       'finalizer_invalid:v2',
       'finalizer_valid:v2',
       'fk_referential_action:v2',
       'old_writer_queue:v2',
       'old_writer_runtime:v2',
       'old_writer_sessions:v2',
       'pool_pinning:v2',
       'positive_rollback:v2',
       'privilege_denial:v2',
       'privilege_escalation:v2',
       'trigger_transition_matrix:v2'
     ] THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;

  FOREACH v_table IN ARRAY ARRAY['heartbeat_runs', 'agent_wakeup_requests'] LOOP
    SELECT admission_columns, benign_columns INTO v_admission, v_benign
    FROM paperclip_fence.queue_transition_policy
    WHERE table_name = v_table;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    SELECT array_agg(column_name::text ORDER BY ordinal_position) INTO v_actual
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = v_table;
    IF v_actual IS NULL
       OR cardinality(v_admission) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_admission)))
       OR cardinality(v_benign) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_benign)))
       OR EXISTS (SELECT unnest(v_admission) INTERSECT SELECT unnest(v_benign))
       OR EXISTS (SELECT unnest(v_actual) EXCEPT SELECT unnest(v_admission || v_benign))
       OR EXISTS (SELECT unnest(v_admission || v_benign) EXCEPT SELECT unnest(v_actual)) THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM paperclip_fence.queue_transition_status_policy WHERE table_name = v_table
    ) THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    IF NOT has_table_privilege('paperclip_app', format('public.%I', v_table), 'SELECT')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'INSERT')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'UPDATE')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'DELETE')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'TRUNCATE') THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    FOREACH v_col IN ARRAY v_admission LOOP
      IF has_column_privilege('paperclip_app', format('public.%I', v_table), v_col, 'UPDATE') THEN
        RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
      END IF;
    END LOOP;
    FOREACH v_col IN ARRAY v_benign LOOP
      IF NOT has_column_privilege('paperclip_app', format('public.%I', v_table), v_col, 'UPDATE') THEN
        RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
      END IF;
    END LOOP;
  END LOOP;

  FOREACH v_table IN ARRAY ARRAY[
    'agent_task_sessions', 'agent_runtime_state', 'heartbeat_runs', 'agent_wakeup_requests'
  ] LOOP
    SELECT pg_get_userbyid(c.relowner) INTO v_owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_table;
    IF v_owner IS DISTINCT FROM 'paperclip_fence_owner' THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['cutover_probe_policy', 'cutover_probe_results'] LOOP
    SELECT pg_get_userbyid(c.relowner) INTO v_owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'paperclip_fence' AND c.relname = v_table;
    IF v_owner IS DISTINCT FROM 'paperclip_fence_owner' THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;

  FOR v_trig IN
    SELECT * FROM (VALUES
      ('heartbeat_runs', 'assert_agent_session_fence', 'paperclip_fence.assert_agent_session_fence()', 31),
      ('heartbeat_runs', 'reject_protected_truncate', 'paperclip_fence.reject_protected_truncate()', 34),
      ('agent_wakeup_requests', 'assert_agent_session_fence', 'paperclip_fence.assert_agent_session_fence()', 31),
      ('agent_wakeup_requests', 'reject_protected_truncate', 'paperclip_fence.reject_protected_truncate()', 34),
      ('agent_task_sessions', 'assert_agent_session_fence', 'paperclip_fence.assert_agent_session_fence()', 31),
      ('agent_task_sessions', 'reject_protected_truncate', 'paperclip_fence.reject_protected_truncate()', 34),
      ('agent_runtime_state', 'assert_agent_session_fence', 'paperclip_fence.assert_agent_session_fence()', 31),
      ('agent_runtime_state', 'reject_protected_truncate', 'paperclip_fence.reject_protected_truncate()', 34)
    ) AS expected(table_name, trigger_name, function_name, expected_type)
  LOOP
    SELECT count(*) INTO v_cnt
    FROM pg_trigger t
    WHERE t.tgrelid = format('public.%I', v_trig.table_name)::regclass
      AND t.tgname = v_trig.trigger_name
      AND NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND t.tgtype = v_trig.expected_type
      AND t.tgfoid = v_trig.function_name::regprocedure;
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY[
    'paperclip_fence.issue_capability(uuid,uuid)',
    'paperclip_fence.capability_is_valid(uuid,uuid)',
    'paperclip_fence.queue_transition_is_safe(text,jsonb,jsonb)',
    'paperclip_fence.assert_agent_session_fence()',
    'paperclip_fence.reject_protected_truncate()',
    'paperclip_fence.assert_fence_catalog_integrity()',
    'paperclip_fence.assert_fence_integrity(uuid,uuid)',
    'paperclip_fence.queue_policy_digest()',
    'paperclip_fence.protected_fk_digest()',
    'paperclip_fence.result_is_expired(timestamptz,timestamptz)',
    'paperclip_fence.expire_session_reset_results(timestamptz)',
    'paperclip_fence.begin_cutover(uuid,uuid,text,text,text,text)',
    'paperclip_fence.sample_cutover_drain(uuid,uuid,uuid[])',
    'paperclip_fence.enforce_cutover(uuid,uuid,text,text,text,text)',
    'paperclip_fence.record_cutover_negative_check(uuid,uuid)',
    'public.finalize_run_status(uuid,uuid,uuid,text,text)',
    'public.finalize_wakeup_request(uuid,uuid,uuid,text,text)'
  ] LOOP
    v_oid := to_regprocedure(v_fn);
    IF v_oid IS NULL THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    SELECT pg_get_userbyid(p.proowner) INTO v_owner FROM pg_proc p WHERE p.oid = v_oid;
    IF v_owner IS DISTINCT FROM 'paperclip_fence_owner' THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    SELECT value INTO v_pin FROM paperclip_fence.schema_pins WHERE key = 'fn:' || v_fn;
    IF v_pin IS NULL OR v_pin IS DISTINCT FROM md5(pg_get_functiondef(v_oid)) THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;

  FOREACH v_table IN ARRAY ARRAY[
    'agent_task_sessions', 'agent_runtime_state', 'heartbeat_runs', 'agent_wakeup_requests'
  ] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_class c, aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
      WHERE c.oid = format('public.%I', v_table)::regclass
        AND a.grantee = 0
        AND a.privilege_type = 'TRUNCATE'
    ) THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
    FOR v_role IN
      SELECT rolname FROM pg_roles
      WHERE rolname <> 'paperclip_fence_owner' AND NOT rolsuper
    LOOP
      IF has_table_privilege(v_role, format('public.%I', v_table), 'TRUNCATE') THEN
        RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
      END IF;
    END LOOP;
    IF has_table_privilege('paperclip_fenced', format('public.%I', v_table), 'TRUNCATE') THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;

  IF has_schema_privilege('paperclip_app', 'paperclip_fence', 'USAGE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_function_privilege('paperclip_app', 'paperclip_fence.issue_capability(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.assert_fence_integrity(uuid,uuid)', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.assert_fence_catalog_integrity()', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.expire_session_reset_results(timestamptz)', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.begin_cutover(uuid,uuid,text,text,text,text)', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.sample_cutover_drain(uuid,uuid,uuid[])', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.enforce_cutover(uuid,uuid,text,text,text,text)', 'EXECUTE')
     OR has_function_privilege('paperclip_app', 'paperclip_fence.record_cutover_negative_check(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF NOT has_function_privilege('paperclip_app', 'public.finalize_run_status(uuid,uuid,uuid,text,text)', 'EXECUTE')
     OR NOT has_function_privilege('paperclip_app', 'public.finalize_wakeup_request(uuid,uuid,uuid,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_column_privilege('paperclip_app', 'public.agents', 'session_write_guard', 'UPDATE')
     OR has_column_privilege('paperclip_app', 'public.agents', 'session_reset_epoch', 'UPDATE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'SELECT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'SELECT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'SELECT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'DELETE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'SELECT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'INSERT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'DELETE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.schema_pins', 'SELECT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'SELECT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'INSERT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'DELETE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'SELECT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'INSERT')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'UPDATE')
     OR has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'DELETE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF NOT has_schema_privilege('paperclip_fenced', 'paperclip_fence', 'USAGE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.heartbeat_runs', 'INSERT')
     OR NOT has_table_privilege('paperclip_fenced', 'public.heartbeat_runs', 'UPDATE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.heartbeat_runs', 'DELETE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_wakeup_requests', 'INSERT')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_wakeup_requests', 'UPDATE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_wakeup_requests', 'DELETE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_task_sessions', 'INSERT')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_task_sessions', 'UPDATE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_task_sessions', 'DELETE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_runtime_state', 'INSERT')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_runtime_state', 'UPDATE')
     OR NOT has_table_privilege('paperclip_fenced', 'public.agent_runtime_state', 'DELETE')
     OR NOT has_function_privilege('paperclip_fenced', 'paperclip_fence.issue_capability(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_table_privilege('paperclip_fenced', 'public.agent_session_fence_cutovers', 'INSERT')
     OR has_table_privilege('paperclip_fenced', 'public.agent_session_fence_cutovers', 'UPDATE')
     OR has_table_privilege('paperclip_fenced', 'public.agent_session_fence_cutovers', 'DELETE')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_policy', 'SELECT')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_policy', 'INSERT')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_policy', 'UPDATE')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_policy', 'DELETE')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_results', 'SELECT')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_results', 'INSERT')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_results', 'UPDATE')
     OR has_table_privilege('paperclip_fenced', 'paperclip_fence.cutover_probe_results', 'DELETE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;

  FOREACH v_fn IN ARRAY ARRAY[
    'paperclip_fence.issue_capability(uuid,uuid)',
    'paperclip_fence.assert_fence_catalog_integrity()',
    'paperclip_fence.assert_fence_integrity(uuid,uuid)',
    'paperclip_fence.enforce_cutover(uuid,uuid,text,text,text,text)',
    'paperclip_fence.begin_cutover(uuid,uuid,text,text,text,text)',
    'paperclip_fence.sample_cutover_drain(uuid,uuid,uuid[])',
    'paperclip_fence.record_cutover_negative_check(uuid,uuid)',
    'paperclip_fence.assert_agent_session_fence()',
    'paperclip_fence.reject_protected_truncate()'
  ] LOOP
    v_oid := to_regprocedure(v_fn);
    IF EXISTS (
      SELECT 1
      FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) THEN
      RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.assert_fence_catalog_integrity() OWNER TO paperclip_fence_owner;--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.assert_fence_catalog_integrity() FROM PUBLIC, paperclip_app;--> statement-breakpoint
UPDATE paperclip_fence.schema_pins
SET value = md5(pg_get_functiondef('paperclip_fence.assert_fence_catalog_integrity()'::regprocedure))
WHERE key = 'fn:paperclip_fence.assert_fence_catalog_integrity()';--> statement-breakpoint
DO $$
DECLARE
  v_table text;
  v_col text;
  v_admission text[];
  v_benign text[];
BEGIN
  FOREACH v_table IN ARRAY ARRAY['heartbeat_runs', 'agent_wakeup_requests'] LOOP
    SELECT admission_columns, benign_columns INTO v_admission, v_benign
    FROM paperclip_fence.queue_transition_policy
    WHERE table_name = v_table;
    IF NOT FOUND
       OR NOT has_table_privilege('paperclip_app', format('public.%I', v_table), 'SELECT')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'INSERT')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'UPDATE')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'DELETE')
       OR has_table_privilege('paperclip_app', format('public.%I', v_table), 'TRUNCATE') THEN
      RAISE EXCEPTION 'queue_acl_split_failed: table privileges for %', v_table;
    END IF;
    FOREACH v_col IN ARRAY v_admission LOOP
      IF has_column_privilege('paperclip_app', format('public.%I', v_table), v_col, 'UPDATE') THEN
        RAISE EXCEPTION 'queue_acl_split_failed: admission column % on %', v_col, v_table;
      END IF;
    END LOOP;
    FOREACH v_col IN ARRAY v_benign LOOP
      IF NOT has_column_privilege('paperclip_app', format('public.%I', v_table), v_col, 'UPDATE') THEN
        RAISE EXCEPTION 'queue_acl_split_failed: missing benign column % on %', v_col, v_table;
      END IF;
    END LOOP;
  END LOOP;
END $$;
