CREATE TABLE "agent_session_fence_cutovers" (
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"state" text DEFAULT 'draining' NOT NULL,
	"cutover_marker" timestamp with time zone,
	"enforced_at" timestamp with time zone,
	"drain_sample_1_at" timestamp with time zone,
	"drain_sample_2_at" timestamp with time zone,
	"schema_version" text,
	"policy_version" text,
	"writer_inventory_digest" text,
	"queue_policy_digest" text,
	"last_negative_check_at" timestamp with time zone,
	"last_negative_check_result" text,
	"enforced_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_session_fence_cutovers_pk" PRIMARY KEY("company_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agent_session_reset_request_tombstones" (
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"committed_at" timestamp with time zone NOT NULL,
	"tombstoned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_session_reset_request_tombstones_pk" PRIMARY KEY("company_id","agent_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "agent_session_reset_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"state" text DEFAULT 'committed' NOT NULL,
	"result_json" jsonb NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "application_instances" (
	"instance_id" text PRIMARY KEY NOT NULL,
	"build_commit" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fence_support" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "session_reset_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "session_write_guard" text DEFAULT 'observe' NOT NULL;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "session_reset_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_session_fence_cutovers" ADD CONSTRAINT "agent_session_fence_cutovers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_session_fence_cutovers" ADD CONSTRAINT "agent_session_fence_cutovers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_session_reset_request_tombstones" ADD CONSTRAINT "agent_session_reset_request_tombstones_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_session_reset_request_tombstones" ADD CONSTRAINT "agent_session_reset_request_tombstones_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_session_reset_requests" ADD CONSTRAINT "agent_session_reset_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_session_reset_requests" ADD CONSTRAINT "agent_session_reset_requests_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_session_fence_cutovers_state_idx" ON "agent_session_fence_cutovers" USING btree ("state","updated_at");--> statement-breakpoint
CREATE INDEX "agent_session_reset_request_tombstones_committed_at_idx" ON "agent_session_reset_request_tombstones" USING btree ("committed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_session_reset_requests_key_uq" ON "agent_session_reset_requests" USING btree ("company_id","agent_id","request_id");--> statement-breakpoint
CREATE INDEX "agent_session_reset_requests_committed_at_idx" ON "agent_session_reset_requests" USING btree ("committed_at");--> statement-breakpoint
CREATE INDEX "application_instances_last_seen_idx" ON "application_instances" USING btree ("last_seen_at");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_fence_owner') THEN
    CREATE ROLE paperclip_fence_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_fenced') THEN
    CREATE ROLE paperclip_fenced LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'paperclip_app') THEN
    CREATE ROLE paperclip_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pg_read_all_stats') THEN
    GRANT pg_read_all_stats TO paperclip_fence_owner;
  END IF;
END $$;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS paperclip_fence AUTHORIZATION paperclip_fence_owner;
--> statement-breakpoint
GRANT USAGE, CREATE ON SCHEMA public TO paperclip_fence_owner;
--> statement-breakpoint
CREATE TABLE paperclip_fence.queue_transition_policy (
  table_name text PRIMARY KEY,
  admission_columns text[] NOT NULL,
  benign_columns text[] NOT NULL,
  terminal_statuses text[] NOT NULL,
  policy_version text NOT NULL
);
--> statement-breakpoint
CREATE TABLE paperclip_fence.queue_transition_status_policy (
  table_name text NOT NULL,
  status text NOT NULL,
  is_terminal boolean NOT NULL,
  PRIMARY KEY (table_name, status)
);
--> statement-breakpoint
CREATE TABLE paperclip_fence.schema_pins (
  key text PRIMARY KEY,
  value text NOT NULL
);
--> statement-breakpoint
CREATE TABLE paperclip_fence.cutover_probe_policy (
  probe_key text PRIMARY KEY,
  probe_version text NOT NULL
);
--> statement-breakpoint
INSERT INTO paperclip_fence.cutover_probe_policy (probe_key, probe_version)
VALUES
  ('old_writer_denial', 'v1'),
  ('privilege_denial', 'v1'),
  ('fk_denial', 'v1'),
  ('transition_denial', 'v1'),
  ('pool_pinning', 'v1');
--> statement-breakpoint
CREATE TABLE paperclip_fence.cutover_probe_results (
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  probe_key text NOT NULL,
  probe_version text NOT NULL,
  passed boolean NOT NULL,
  proof_digest text NOT NULL,
  recorded_at timestamp with time zone NOT NULL,
  PRIMARY KEY (company_id, agent_id, probe_key)
);
--> statement-breakpoint
INSERT INTO paperclip_fence.queue_transition_status_policy (table_name, status, is_terminal)
VALUES
  ('heartbeat_runs', 'queued', false),
  ('heartbeat_runs', 'scheduled_retry', false),
  ('heartbeat_runs', 'running', false),
  ('heartbeat_runs', 'succeeded', true),
  ('heartbeat_runs', 'failed', true),
  ('heartbeat_runs', 'cancelled', true),
  ('heartbeat_runs', 'timed_out', true),
  ('heartbeat_runs', 'interrupted', true),
  ('agent_wakeup_requests', 'queued', false),
  ('agent_wakeup_requests', 'deferred_issue_execution', false),
  ('agent_wakeup_requests', 'claimed', false),
  ('agent_wakeup_requests', 'coalesced', false),
  ('agent_wakeup_requests', 'skipped', true),
  ('agent_wakeup_requests', 'completed', true),
  ('agent_wakeup_requests', 'failed', true),
  ('agent_wakeup_requests', 'cancelled', true);
--> statement-breakpoint
DO $$
DECLARE
  heartbeat_admission text[] := ARRAY[
    'id', 'company_id', 'agent_id', 'scope_kind', 'issue_id', 'status',
    'invocation_source', 'responsible_user_id', 'wakeup_request_id',
    'started_at', 'execution_control_deadline_at', 'runtime_mode',
    'runner_instance_id', 'retry_of_run_id', 'process_loss_retry_count',
    'scheduled_retry_at', 'scheduled_retry_attempt', 'scheduled_retry_reason',
    'issue_comment_status', 'issue_comment_retry_queued_at', 'next_action',
    'session_reset_epoch', 'active_identity_context_id',
    'controller_lease_expires_at', 'trigger_detail', 'continuation_attempt'
  ];
  heartbeat_benign text[] := ARRAY[
    'finished_at', 'error', 'external_run_id', 'context_snapshot', 'created_at',
    'updated_at', 'exit_code', 'signal', 'usage_json', 'result_json',
    'session_id_before', 'session_id_after', 'log_store', 'log_ref', 'log_bytes',
    'log_sha256', 'log_compressed', 'stdout_excerpt', 'stderr_excerpt',
    'error_code', 'process_pid', 'process_group_id', 'process_started_at',
    'last_output_at', 'last_output_seq', 'last_output_stream', 'last_output_bytes',
    'issue_comment_satisfied_by_comment_id', 'liveness_state', 'liveness_reason',
    'last_useful_action_at', 'runtime_mode_resolver_version', 'runtime_mode_reason',
    'runtime_mode_resolved_at', 'runner_profile_json', 'native_session_id',
    'native_issue_id', 'driver_kind', 'driver_version', 'completion_contract_id',
    'completion_contract_sha256', 'next_event_seq', 'native_phase',
    'native_phase_updated_at', 'cost_accounting_pending', 'cost_accounted_at',
    'accounting_projection_version', 'accounting_last_attempt_at',
    'accounting_last_error', 'accounting_attempt_count',
    'execution_status_delivery_id', 'controller_boot_id', 'execution_stage'
  ];
  wakeup_admission text[] := ARRAY[
    'id', 'company_id', 'agent_id', 'source', 'trigger_detail', 'reason',
    'payload', 'status', 'coalesced_count', 'requested_by_actor_type',
    'requested_by_actor_id', 'idempotency_key', 'run_id', 'requested_at',
    'claimed_at'
  ];
  wakeup_benign text[] := ARRAY[
    'finished_at', 'error', 'created_at', 'updated_at'
  ];
  terminal text[];
  v_table text;
  v_admission text[];
  v_benign text[];
  v_actual text[];
BEGIN
  FOREACH v_table IN ARRAY ARRAY['heartbeat_runs', 'agent_wakeup_requests'] LOOP
    IF v_table = 'heartbeat_runs' THEN
      v_admission := heartbeat_admission;
      v_benign := heartbeat_benign;
    ELSE
      v_admission := wakeup_admission;
      v_benign := wakeup_benign;
    END IF;
    SELECT ARRAY(
      SELECT isc.column_name
      FROM information_schema.columns isc
      WHERE isc.table_schema = 'public' AND isc.table_name = v_table
      ORDER BY isc.ordinal_position
    ) INTO v_actual;
    IF v_actual IS NULL OR cardinality(v_actual) = 0 THEN
      RAISE EXCEPTION 'queue_policy_unclassified: missing table %', v_table;
    END IF;
    IF cardinality(v_admission) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_admission)))
       OR cardinality(v_benign) <> cardinality(ARRAY(SELECT DISTINCT unnest(v_benign))) THEN
      RAISE EXCEPTION 'queue_policy_unclassified: duplicate column in % policy', v_table;
    END IF;
    IF EXISTS (SELECT unnest(v_admission) INTERSECT SELECT unnest(v_benign)) THEN
      RAISE EXCEPTION 'queue_policy_unclassified: column in both sets for %', v_table;
    END IF;
    IF EXISTS (SELECT unnest(v_actual) EXCEPT SELECT unnest(v_admission || v_benign))
       OR EXISTS (SELECT unnest(v_admission || v_benign) EXCEPT SELECT unnest(v_actual)) THEN
      RAISE EXCEPTION 'queue_policy_unclassified: schema drift for %; classify every column explicitly', v_table;
    END IF;
    SELECT ARRAY(
      SELECT tsp.status
      FROM paperclip_fence.queue_transition_status_policy tsp
      WHERE tsp.table_name = v_table AND tsp.is_terminal
      ORDER BY tsp.status
    ) INTO terminal;
    INSERT INTO paperclip_fence.queue_transition_policy
      (table_name, admission_columns, benign_columns, terminal_statuses, policy_version)
    VALUES (v_table, v_admission, v_benign, terminal, 'v1');
  END LOOP;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.queue_policy_digest()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = paperclip_fence, pg_catalog
AS $$
  SELECT encode(sha256(convert_to(
    COALESCE((
      SELECT string_agg(
        concat_ws('|', table_name, array_to_string(admission_columns, ','),
          array_to_string(benign_columns, ','), array_to_string(terminal_statuses, ','),
          policy_version),
        ';' ORDER BY table_name
      )
      FROM paperclip_fence.queue_transition_policy
    ), '')
    || '#'
    || COALESCE((
      SELECT string_agg(
        concat_ws('|', table_name, status, is_terminal::text),
        ';' ORDER BY table_name, status
      )
      FROM paperclip_fence.queue_transition_status_policy
    ), ''),
    'UTF8'
  )), 'hex');
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.protected_fk_digest()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = paperclip_fence, pg_catalog
AS $$
  SELECT encode(sha256(convert_to(
    COALESCE((
      SELECT string_agg(
        concat_ws('|', con.conname,
          rn.nspname || '.' || rc.relname,
          fn.nspname || '.' || fc.relname,
          con.confdeltype::text, con.confupdtype::text),
        ';' ORDER BY con.conname
      )
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class rc ON rc.oid = con.conrelid
      JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
      JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
      JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
      WHERE con.contype = 'f'
        AND (
          (rn.nspname = 'public' AND rc.relname IN ('heartbeat_runs', 'agent_wakeup_requests'))
          OR (fn.nspname = 'public' AND fc.relname IN ('heartbeat_runs', 'agent_wakeup_requests'))
        )
    ), ''),
    'UTF8'
  )), 'hex');
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.result_is_expired(
  committed_at timestamptz,
  evaluated_at timestamptz
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = paperclip_fence, pg_catalog
AS $$
  SELECT evaluated_at >= committed_at + interval '45 days';
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.issue_capability(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_nonce uuid;
  v_xact_id xid8 := pg_current_xact_id();
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF pg_has_role('paperclip_app', 'paperclip_fenced', 'member') THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  INSERT INTO paperclip_fence.agent_fence_capabilities
    (company_id, agent_id, backend_pid, xact_id, nonce, issued_at)
  VALUES
    (p_company_id, p_agent_id, pg_backend_pid(), v_xact_id, gen_random_uuid(), clock_timestamp())
  ON CONFLICT (company_id, agent_id, backend_pid, xact_id)
  DO UPDATE SET issued_at = excluded.issued_at
  RETURNING nonce INTO v_nonce;
  RETURN v_nonce;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.capability_is_valid(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_setting text;
  v_company text;
  v_agent text;
  v_nonce text;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN RETURN false; END IF;
  IF pg_has_role('paperclip_app', 'paperclip_fenced', 'member') THEN RETURN false; END IF;
  v_setting := current_setting('paperclip.agent_session_fence', true);
  IF v_setting IS NULL OR v_setting = '' THEN RETURN false; END IF;
  v_company := split_part(v_setting, ':', 1);
  v_agent := split_part(v_setting, ':', 2);
  v_nonce := split_part(v_setting, ':', 3);
  IF v_company <> p_company_id::text OR v_agent <> p_agent_id::text THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1
    FROM paperclip_fence.agent_fence_capabilities c
    WHERE c.company_id = p_company_id
      AND c.agent_id = p_agent_id
      AND c.backend_pid = pg_backend_pid()
      AND c.xact_id = pg_current_xact_id()
      AND c.nonce::text = v_nonce
  );
EXCEPTION WHEN others THEN
  RETURN false;
END $$;
--> statement-breakpoint
CREATE TABLE paperclip_fence.agent_fence_capabilities (
  company_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  backend_pid integer NOT NULL,
  xact_id xid8 NOT NULL,
  nonce uuid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, agent_id, backend_pid, xact_id)
);
ALTER TABLE paperclip_fence.agent_fence_capabilities OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE paperclip_fence.queue_transition_policy OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE paperclip_fence.queue_transition_status_policy OWNER TO paperclip_fence_owner;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.queue_transition_is_safe(
  p_table_name text,
  p_old jsonb,
  p_new jsonb
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_admission text[];
  v_terminal text[];
  v_key text;
  v_old_value text;
  v_new_value text;
  v_old_status text;
  v_new_status text;
BEGIN
  IF p_old IS NULL OR p_new IS NULL THEN RETURN false; END IF;
  SELECT admission_columns, terminal_statuses INTO v_admission, v_terminal
  FROM paperclip_fence.queue_transition_policy
  WHERE table_name = p_table_name;
  IF v_admission IS NULL OR v_terminal IS NULL THEN RETURN false; END IF;

  v_old_status := p_old->>'status';
  v_new_status := p_new->>'status';
  IF v_old_status IS NULL OR v_new_status IS NULL THEN RETURN false; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM paperclip_fence.queue_transition_status_policy sp
    WHERE sp.table_name = p_table_name AND sp.status = v_old_status
  ) OR NOT EXISTS (
    SELECT 1 FROM paperclip_fence.queue_transition_status_policy sp
    WHERE sp.table_name = p_table_name AND sp.status = v_new_status
  ) THEN
    RETURN false;
  END IF;

  IF v_old_status = v_new_status THEN
    FOREACH v_key IN ARRAY v_admission LOOP
      v_old_value := p_old->>v_key;
      v_new_value := p_new->>v_key;
      IF v_old_value IS DISTINCT FROM v_new_value THEN RETURN false; END IF;
    END LOOP;
    RETURN true;
  END IF;

  IF NOT (v_new_status = ANY(v_terminal)) THEN RETURN false; END IF;
  IF p_old->>'company_id' IS DISTINCT FROM p_new->>'company_id' THEN RETURN false; END IF;
  IF p_old->>'agent_id' IS DISTINCT FROM p_new->>'agent_id' THEN RETURN false; END IF;
  IF (p_old ? 'session_reset_epoch') AND (p_old->>'session_reset_epoch' IS DISTINCT FROM p_new->>'session_reset_epoch') THEN
    RETURN false;
  END IF;
  FOREACH v_key IN ARRAY v_admission LOOP
    IF v_key = 'status' THEN CONTINUE; END IF;
    v_old_value := p_old->>v_key;
    v_new_value := p_new->>v_key;
    IF v_old_value IS DISTINCT FROM v_new_value THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.assert_agent_session_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_company_id uuid;
  v_agent_id uuid;
  v_agent_company uuid;
  v_guard text;
  v_enforced_at timestamptz;
  v_epoch bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company_id := OLD.company_id;
    v_agent_id := OLD.agent_id;
  ELSE
    v_company_id := NEW.company_id;
    v_agent_id := NEW.agent_id;
  END IF;

  IF TG_TABLE_NAME = 'heartbeat_runs' AND TG_OP = 'INSERT' THEN
    SELECT a.session_reset_epoch INTO v_epoch
    FROM public.agents a
    WHERE a.id = v_agent_id AND a.company_id = v_company_id;
    NEW.session_reset_epoch := COALESCE(v_epoch, 0);
  END IF;

  SELECT a.session_write_guard, a.company_id INTO v_guard, v_agent_company
  FROM public.agents a
  WHERE a.id = v_agent_id AND a.company_id = v_company_id;
  SELECT c.enforced_at INTO v_enforced_at
  FROM public.agent_session_fence_cutovers c
  WHERE c.company_id = COALESCE(v_agent_company, v_company_id) AND c.agent_id = v_agent_id;

  IF v_agent_company IS NOT NULL
     AND COALESCE(v_guard, 'observe') = 'observe'
     AND v_enforced_at IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_TABLE_NAME = 'agent_runtime_state' AND TG_OP = 'UPDATE' THEN
    IF (to_jsonb(OLD)->>'session_id') IS NOT DISTINCT FROM (to_jsonb(NEW)->>'session_id')
       AND (to_jsonb(OLD)->>'last_error') IS NOT DISTINCT FROM (to_jsonb(NEW)->>'last_error') THEN
      RETURN NEW;
    END IF;
  END IF;

  IF paperclip_fence.capability_is_valid(v_company_id, v_agent_id) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_OP = 'UPDATE'
     AND TG_TABLE_NAME IN ('heartbeat_runs', 'agent_wakeup_requests')
     AND paperclip_fence.queue_transition_is_safe(TG_TABLE_NAME, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.reject_protected_truncate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
BEGIN
  IF current_setting('is_superuser', true) = 'on' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'truncate_forbidden' USING ERRCODE = 'PC003';
END $$;
--> statement-breakpoint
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
       'fk_denial:v1',
       'old_writer_denial:v1',
       'pool_pinning:v1',
       'privilege_denial:v1',
       'transition_denial:v1'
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
CREATE OR REPLACE FUNCTION paperclip_fence.assert_fence_integrity(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_guard text;
  v_cutover public.agent_session_fence_cutovers%ROWTYPE;
  v_pin_version text;
  v_pin_digest text;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  PERFORM paperclip_fence.assert_fence_catalog_integrity();
  IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  SELECT a.session_write_guard INTO v_guard
  FROM public.agents a
  WHERE a.id = p_agent_id AND a.company_id = p_company_id;
  IF v_guard IS DISTINCT FROM 'enforced' THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  SELECT * INTO v_cutover
  FROM public.agent_session_fence_cutovers c
  WHERE c.company_id = p_company_id AND c.agent_id = p_agent_id;
  SELECT value INTO v_pin_version FROM paperclip_fence.schema_pins WHERE key = 'policy_version';
  SELECT value INTO v_pin_digest FROM paperclip_fence.schema_pins WHERE key = 'queue_policy_digest';
  IF NOT FOUND
     OR v_cutover.state IS DISTINCT FROM 'enforced'
     OR v_cutover.enforced_at IS NULL
     OR v_cutover.policy_version IS DISTINCT FROM v_pin_version
     OR v_cutover.queue_policy_digest IS DISTINCT FROM v_pin_digest
     OR v_cutover.writer_inventory_digest IS DISTINCT FROM 's1-writer-inventory-v1'
     OR v_cutover.drain_sample_1_at IS NULL
     OR v_cutover.drain_sample_2_at IS NULL
     OR v_cutover.drain_sample_2_at < v_cutover.drain_sample_1_at + interval '5 seconds'
     OR v_cutover.last_negative_check_result IS DISTINCT FROM 'pass'
     OR v_cutover.last_negative_check_at IS NULL
     OR v_cutover.last_negative_check_at < clock_timestamp() - interval '15 minutes'
     OR (SELECT count(*)
         FROM paperclip_fence.cutover_probe_policy p
         JOIN paperclip_fence.cutover_probe_results r
           ON r.probe_key = p.probe_key
          AND r.probe_version = p.probe_version
         WHERE r.company_id = p_company_id
           AND r.agent_id = p_agent_id
           AND r.passed IS TRUE
           AND r.recorded_at = v_cutover.last_negative_check_at)
        <> (SELECT count(*) FROM paperclip_fence.cutover_probe_policy) THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.finalize_run_status(
  p_run_id uuid,
  p_company_id uuid,
  p_agent_id uuid,
  p_expected_status text,
  p_new_status text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_current text;
BEGIN
  IF p_new_status NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted') THEN
    RAISE EXCEPTION 'invalid_terminal_status' USING ERRCODE = 'PC001';
  END IF;
  SELECT status INTO v_current
  FROM public.heartbeat_runs
  WHERE id = p_run_id AND company_id = p_company_id AND agent_id = p_agent_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_current = p_new_status THEN RETURN true; END IF;
  IF v_current <> p_expected_status THEN RETURN false; END IF;
  UPDATE public.heartbeat_runs
  SET status = p_new_status, finished_at = COALESCE(finished_at, now()), updated_at = now()
  WHERE id = p_run_id AND company_id = p_company_id AND agent_id = p_agent_id
    AND status = p_expected_status;
  RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.finalize_wakeup_request(
  p_wake_id uuid,
  p_company_id uuid,
  p_agent_id uuid,
  p_expected_status text,
  p_new_status text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_current text;
BEGIN
  IF p_new_status NOT IN ('skipped', 'completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'invalid_terminal_status' USING ERRCODE = 'PC001';
  END IF;
  SELECT status INTO v_current
  FROM public.agent_wakeup_requests
  WHERE id = p_wake_id AND company_id = p_company_id AND agent_id = p_agent_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_current = p_new_status THEN RETURN true; END IF;
  IF v_current <> p_expected_status THEN RETURN false; END IF;
  UPDATE public.agent_wakeup_requests
  SET status = p_new_status, finished_at = COALESCE(finished_at, now()), updated_at = now()
  WHERE id = p_wake_id AND company_id = p_company_id AND agent_id = p_agent_id
    AND status = p_expected_status;
  RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.expire_session_reset_results(
  evaluated_at timestamptz
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  IF session_user <> 'paperclip_fenced' AND session_user <> 'paperclip_fence_owner' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  WITH expired AS (
    DELETE FROM public.agent_session_reset_requests r
    WHERE paperclip_fence.result_is_expired(r.committed_at, evaluated_at)
    RETURNING r.company_id, r.agent_id, r.request_id, r.request_hash, r.committed_at
  ), inserted AS (
    INSERT INTO public.agent_session_reset_request_tombstones
      (company_id, agent_id, request_id, request_hash, committed_at, tombstoned_at)
    SELECT company_id, agent_id, request_id, request_hash, committed_at, clock_timestamp()
    FROM expired
    ON CONFLICT (company_id, agent_id, request_id) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM inserted;
  RETURN v_count;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.begin_cutover(
  p_company_id uuid,
  p_agent_id uuid,
  p_policy_version text,
  p_writer_inventory_digest text,
  p_queue_policy_digest text,
  p_enforced_by text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_existing public.agent_session_fence_cutovers%ROWTYPE;
  v_pin_version text;
  v_pin_writer text;
  v_pin_queue text;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.agents a
    WHERE a.id = p_agent_id AND a.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'precondition_agent_state' USING ERRCODE = 'PC002';
  END IF;
  SELECT value INTO v_pin_version FROM paperclip_fence.schema_pins WHERE key = 'policy_version';
  SELECT value INTO v_pin_writer FROM paperclip_fence.schema_pins WHERE key = 'writer_inventory_digest';
  SELECT value INTO v_pin_queue FROM paperclip_fence.schema_pins WHERE key = 'queue_policy_digest';
  IF p_policy_version IS DISTINCT FROM v_pin_version
     OR p_writer_inventory_digest IS DISTINCT FROM v_pin_writer
     OR p_queue_policy_digest IS DISTINCT FROM v_pin_queue THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT * INTO v_existing FROM public.agent_session_fence_cutovers
  WHERE company_id = p_company_id AND agent_id = p_agent_id FOR UPDATE;
  IF FOUND AND v_existing.enforced_at IS NOT NULL THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  INSERT INTO public.agent_session_fence_cutovers
    (company_id, agent_id, state, cutover_marker, policy_version,
     writer_inventory_digest, queue_policy_digest, enforced_by,
     drain_sample_1_at, drain_sample_2_at)
  VALUES
    (p_company_id, p_agent_id, 'draining', clock_timestamp(), p_policy_version,
     p_writer_inventory_digest, p_queue_policy_digest, p_enforced_by,
     NULL, NULL)
  ON CONFLICT (company_id, agent_id) DO UPDATE
  SET state = 'draining',
      cutover_marker = clock_timestamp(),
      policy_version = excluded.policy_version,
      writer_inventory_digest = excluded.writer_inventory_digest,
      queue_policy_digest = excluded.queue_policy_digest,
      enforced_by = excluded.enforced_by,
      drain_sample_1_at = NULL,
      drain_sample_2_at = NULL,
      updated_at = clock_timestamp();
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.sample_cutover_drain(
  p_company_id uuid,
  p_agent_id uuid,
  p_task_keys uuid[]
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_row public.agent_session_fence_cutovers%ROWTYPE;
  v_count integer;
  v_sample_at timestamptz;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  SELECT * INTO v_row FROM public.agent_session_fence_cutovers
  WHERE company_id = p_company_id AND agent_id = p_agent_id FOR UPDATE;
  IF NOT FOUND OR v_row.state <> 'draining' OR v_row.enforced_at IS NOT NULL
     OR v_row.cutover_marker IS NULL THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_prepared_xacts p WHERE p.database = current_database()
  ) THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_stat_activity a
    WHERE a.datname = current_database()
      AND a.pid <> pg_backend_pid()
      AND a.xact_start IS NOT NULL
      AND a.xact_start < v_row.cutover_marker
  ) THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_count FROM public.heartbeat_runs r
  WHERE r.company_id = p_company_id AND r.agent_id = p_agent_id
    AND r.status IN ('queued', 'running', 'scheduled_retry');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'precondition_live_or_queued_work' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_count FROM public.agent_wakeup_requests w
  WHERE w.company_id = p_company_id AND w.agent_id = p_agent_id
    AND w.status IN ('queued', 'deferred_issue_execution', 'claimed');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'precondition_live_or_queued_work' USING ERRCODE = 'PC002';
  END IF;
  IF p_task_keys IS NULL OR cardinality(p_task_keys) <> 10
     OR cardinality(ARRAY(SELECT DISTINCT unnest(p_task_keys))) <> 10 THEN
    RAISE EXCEPTION 'precondition_target_set' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_count FROM public.issues i
  WHERE i.company_id = p_company_id AND i.id = ANY(p_task_keys) AND i.status = 'done';
  IF v_count <> 10 THEN
    RAISE EXCEPTION 'precondition_target_set' USING ERRCODE = 'PC002';
  END IF;
  v_sample_at := clock_timestamp();
  IF v_row.drain_sample_1_at IS NULL THEN
    UPDATE public.agent_session_fence_cutovers
    SET drain_sample_1_at = v_sample_at, updated_at = v_sample_at
    WHERE company_id = p_company_id AND agent_id = p_agent_id;
    RETURN 1;
  END IF;
  IF v_sample_at < v_row.drain_sample_1_at + interval '5 seconds' THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  UPDATE public.agent_session_fence_cutovers
  SET drain_sample_2_at = v_sample_at, updated_at = v_sample_at
  WHERE company_id = p_company_id AND agent_id = p_agent_id;
  RETURN 2;
END $$;
--> statement-breakpoint
-- paperclip:migration-safety-ignore batched-mutation-large-table-missing-index: This function deletes only one transaction-local sentinel row by primary key; the LIMIT text is an unrelated issue lookup, not a batched large-table mutation.
CREATE OR REPLACE FUNCTION paperclip_fence.record_cutover_negative_check(
  p_company_id uuid,
  p_agent_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_row public.agent_session_fence_cutovers%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_original_setting text;
  v_company_text text;
  v_agent_text text;
  v_nonce_text text;
  v_forged_nonce uuid;
  v_run_id uuid := gen_random_uuid();
  v_wake_id uuid := gen_random_uuid();
  v_session_id uuid := gen_random_uuid();
  v_denied boolean;
  v_safe integer;
  v_old_writer_ok boolean := true;
  v_privilege_ok boolean := true;
  v_fk_ok boolean := true;
  v_transition_ok boolean := true;
  v_pool_ok boolean := true;
  v_all_ok boolean;
  v_table text;
  v_role text;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  SELECT * INTO v_row FROM public.agent_session_fence_cutovers
  WHERE company_id = p_company_id AND agent_id = p_agent_id FOR UPDATE;
  IF NOT FOUND OR v_row.state <> 'enforced' OR v_row.enforced_at IS NULL THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  PERFORM paperclip_fence.assert_fence_catalog_integrity();

  v_original_setting := current_setting('paperclip.agent_session_fence', true);
  v_company_text := split_part(v_original_setting, ':', 1);
  v_agent_text := split_part(v_original_setting, ':', 2);
  v_nonce_text := split_part(v_original_setting, ':', 3);
  IF v_company_text IS DISTINCT FROM p_company_id::text
     OR v_agent_text IS DISTINCT FROM p_agent_id::text
     OR v_nonce_text IS NULL OR v_nonce_text = ''
     OR NOT EXISTS (
       SELECT 1 FROM paperclip_fence.agent_fence_capabilities c
       WHERE c.company_id = p_company_id AND c.agent_id = p_agent_id
         AND c.backend_pid = pg_backend_pid()
         AND c.xact_id = pg_current_xact_id()
         AND c.nonce::text = v_nonce_text
     ) THEN
    v_pool_ok := false;
  END IF;
  IF v_pool_ok THEN
    v_forged_nonce := gen_random_uuid();
    PERFORM set_config('paperclip.agent_session_fence',
      p_company_id::text || ':' || p_agent_id::text || ':' || v_forged_nonce::text, true);
    IF paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
      v_pool_ok := false;
    END IF;
    PERFORM set_config('paperclip.agent_session_fence', v_original_setting, true);
    IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
      v_pool_ok := false;
    END IF;
  END IF;

  v_privilege_ok :=
    NOT has_schema_privilege('paperclip_app', 'paperclip_fence', 'USAGE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.issue_capability(uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.assert_fence_catalog_integrity()', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.assert_fence_integrity(uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.expire_session_reset_results(timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.begin_cutover(uuid,uuid,text,text,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.sample_cutover_drain(uuid,uuid,uuid[])', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.enforce_cutover(uuid,uuid,text,text,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('paperclip_app', 'paperclip_fence.record_cutover_negative_check(uuid,uuid)', 'EXECUTE')
    AND NOT has_column_privilege('paperclip_app', 'public.agents', 'session_write_guard', 'UPDATE')
    AND NOT has_column_privilege('paperclip_app', 'public.agents', 'session_reset_epoch', 'UPDATE')
    AND NOT pg_has_role('paperclip_app', 'paperclip_fenced', 'member')
    AND NOT pg_has_role('paperclip_app', 'paperclip_fence_owner', 'member')
    AND NOT pg_has_role('paperclip_fenced', 'paperclip_app', 'member')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_fence_cutovers', 'DELETE')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_requests', 'DELETE')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'public.agent_session_reset_request_tombstones', 'DELETE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.agent_fence_capabilities', 'DELETE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.schema_pins', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_policy', 'DELETE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'SELECT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'INSERT')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'UPDATE')
    AND NOT has_table_privilege('paperclip_app', 'paperclip_fence.cutover_probe_results', 'DELETE');
  IF v_privilege_ok THEN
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
        v_privilege_ok := false;
      END IF;
      FOR v_role IN
        SELECT rolname FROM pg_roles
        WHERE rolname <> 'paperclip_fence_owner' AND NOT rolsuper
      LOOP
        IF has_table_privilege(v_role, format('public.%I', v_table), 'TRUNCATE') THEN
          v_privilege_ok := false;
        END IF;
      END LOOP;
      IF has_table_privilege('paperclip_fenced', format('public.%I', v_table), 'TRUNCATE') THEN
        v_privilege_ok := false;
      END IF;
    END LOOP;
  END IF;

  v_fk_ok := paperclip_fence.protected_fk_digest() IS NOT DISTINCT FROM
    (SELECT value FROM paperclip_fence.schema_pins WHERE key = 'protected_fk_digest');
  IF v_fk_ok THEN
    IF (
      SELECT array_agg(con.conname || ':' || con.confdeltype::text || ':' || con.confupdtype::text ORDER BY con.conname)
      FROM pg_constraint con
      JOIN pg_class rc ON rc.oid = con.conrelid
      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE con.contype = 'f'
        AND rn.nspname = 'public'
        AND rc.relname IN ('heartbeat_runs', 'agent_wakeup_requests')
        AND (con.confdeltype <> 'a' OR con.confupdtype <> 'a')
    ) IS DISTINCT FROM ARRAY[
      'heartbeat_runs_issue_id_issues_id_fk:n:a',
      'heartbeat_runs_retry_of_run_id_heartbeat_runs_id_fk:n:a'
    ] THEN
      v_fk_ok := false;
    END IF;
  END IF;

  v_transition_ok :=
    paperclip_fence.queue_transition_is_safe(
      'heartbeat_runs',
      '{"status":"queued","company_id":"c","agent_id":"a","next_action":"x"}'::jsonb,
      '{"status":"running","company_id":"c","agent_id":"a","next_action":"x"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'heartbeat_runs',
      '{"status":"queued","company_id":"c","agent_id":"a","next_action":"x"}'::jsonb,
      '{"status":"queued","company_id":"c","agent_id":"a","next_action":"y"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'heartbeat_runs',
      '{"status":"succeeded","company_id":"c","agent_id":"a"}'::jsonb,
      '{"status":"queued","company_id":"c","agent_id":"a"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'heartbeat_runs',
      '{"status":"mystery_status","company_id":"c","agent_id":"a"}'::jsonb,
      '{"status":"mystery_status","company_id":"c","agent_id":"a"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'heartbeat_runs',
      '{"status":"running","company_id":"c","agent_id":"a"}'::jsonb,
      '{"status":"succeeded","company_id":"c","agent_id":"a"}'::jsonb
    ) = true
    AND paperclip_fence.queue_transition_is_safe(
      'agent_wakeup_requests',
      '{"status":"queued","company_id":"c","agent_id":"a","source":"s"}'::jsonb,
      '{"status":"claimed","company_id":"c","agent_id":"a","source":"s"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'agent_wakeup_requests',
      '{"status":"queued","company_id":"c","agent_id":"a","source":"s","claimed_at":"2026-01-01"}'::jsonb,
      '{"status":"queued","company_id":"c","agent_id":"a","source":"s","claimed_at":"2026-01-02"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'agent_wakeup_requests',
      '{"status":"completed","company_id":"c","agent_id":"a","source":"s"}'::jsonb,
      '{"status":"queued","company_id":"c","agent_id":"a","source":"s"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'agent_wakeup_requests',
      '{"status":"mystery_status","company_id":"c","agent_id":"a","source":"s"}'::jsonb,
      '{"status":"mystery_status","company_id":"c","agent_id":"a","source":"s"}'::jsonb
    ) = false
    AND paperclip_fence.queue_transition_is_safe(
      'agent_wakeup_requests',
      '{"status":"queued","company_id":"c","agent_id":"a","source":"s"}'::jsonb,
      '{"status":"completed","company_id":"c","agent_id":"a","source":"s"}'::jsonb
    ) = true;

  IF (SELECT count(*) FROM pg_trigger t
      WHERE t.tgrelid IN ('public.heartbeat_runs'::regclass, 'public.agent_wakeup_requests'::regclass)
        AND t.tgname = 'assert_agent_session_fence'
        AND NOT t.tgisinternal
        AND t.tgenabled = 'O'
        AND t.tgfoid = 'paperclip_fence.assert_agent_session_fence()'::regprocedure) <> 2 THEN
    v_fk_ok := false;
  END IF;
  INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status)
  VALUES (v_run_id, p_company_id, p_agent_id, 'queued');
  INSERT INTO public.agent_wakeup_requests (id, company_id, agent_id, source, status)
  VALUES (v_wake_id, p_company_id, p_agent_id, 'cutover-probe', 'queued');
  INSERT INTO public.agent_task_sessions
    (id, company_id, agent_id, adapter_type, task_key, session_display_id)
  VALUES
    (v_session_id, p_company_id, p_agent_id, 'opencode_local',
     'cutover-probe-' || v_session_id::text, 'ses_cutover_probe');

  PERFORM set_config('paperclip.agent_session_fence', '', true);

  v_denied := false;
  BEGIN
    INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status)
    VALUES (gen_random_uuid(), p_company_id, p_agent_id, 'queued');
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.heartbeat_runs SET status = 'running'
    WHERE id = v_run_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    DELETE FROM public.heartbeat_runs
    WHERE id = v_run_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    INSERT INTO public.agent_wakeup_requests (id, company_id, agent_id, source, status)
    VALUES (gen_random_uuid(), p_company_id, p_agent_id, 'cutover-probe-insert', 'queued');
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.agent_wakeup_requests SET status = 'claimed'
    WHERE id = v_wake_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    DELETE FROM public.agent_wakeup_requests
    WHERE id = v_wake_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    INSERT INTO public.agent_task_sessions
      (id, company_id, agent_id, adapter_type, task_key, session_display_id)
    VALUES
      (gen_random_uuid(), p_company_id, p_agent_id, 'opencode_local',
       'cutover-probe-insert', 'ses_cutover_probe_insert');
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.agent_task_sessions SET session_display_id = 'ses_cutover_probe_changed'
    WHERE id = v_session_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    DELETE FROM public.agent_task_sessions
    WHERE id = v_session_id AND company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.agent_runtime_state SET session_id = 'old-writer-session-probe'
    WHERE company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_denied := false;
  BEGIN
    UPDATE public.agent_runtime_state SET last_error = 'old-writer-error-probe'
    WHERE company_id = p_company_id AND agent_id = p_agent_id;
    RAISE EXCEPTION 'probe_unexpected_success' USING ERRCODE = 'P0001';
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_denied := true;
    WHEN SQLSTATE 'P0001' THEN v_denied := false;
  END;
  IF NOT v_denied THEN v_old_writer_ok := false; END IF;

  v_safe := 0;
  BEGIN
    UPDATE public.heartbeat_runs SET updated_at = clock_timestamp()
    WHERE id = v_run_id AND company_id = p_company_id AND agent_id = p_agent_id;
    GET DIAGNOSTICS v_safe = ROW_COUNT;
  EXCEPTION
    WHEN SQLSTATE 'PC001' THEN v_safe := -1;
  END;
  IF v_safe <> 1 THEN v_transition_ok := false; END IF;

  PERFORM set_config('paperclip.agent_session_fence', v_original_setting, true);
  IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
    v_pool_ok := false;
  END IF;

  DELETE FROM public.heartbeat_runs
  WHERE id = v_run_id
    AND company_id = p_company_id AND agent_id = p_agent_id;
  DELETE FROM public.agent_wakeup_requests
  WHERE id = v_wake_id AND company_id = p_company_id AND agent_id = p_agent_id;
  DELETE FROM public.agent_task_sessions
  WHERE id = v_session_id AND company_id = p_company_id AND agent_id = p_agent_id;

  v_all_ok := v_old_writer_ok AND v_privilege_ok AND v_fk_ok AND v_transition_ok AND v_pool_ok;
  DELETE FROM paperclip_fence.cutover_probe_results
  WHERE company_id = p_company_id AND agent_id = p_agent_id;
  INSERT INTO paperclip_fence.cutover_probe_results
    (company_id, agent_id, probe_key, probe_version, passed, proof_digest, recorded_at)
  VALUES
    (p_company_id, p_agent_id, 'old_writer_denial', 'v1', v_old_writer_ok,
     encode(sha256(convert_to(concat_ws('|', 'old_writer_denial', 'v1', v_old_writer_ok::text,
       p_company_id::text, p_agent_id::text), 'UTF8')), 'hex'), v_now),
    (p_company_id, p_agent_id, 'privilege_denial', 'v1', v_privilege_ok,
     encode(sha256(convert_to(concat_ws('|', 'privilege_denial', 'v1', v_privilege_ok::text,
       p_company_id::text, p_agent_id::text), 'UTF8')), 'hex'), v_now),
    (p_company_id, p_agent_id, 'fk_denial', 'v1', v_fk_ok,
     encode(sha256(convert_to(concat_ws('|', 'fk_denial', 'v1', v_fk_ok::text,
       p_company_id::text, p_agent_id::text), 'UTF8')), 'hex'), v_now),
    (p_company_id, p_agent_id, 'transition_denial', 'v1', v_transition_ok,
     encode(sha256(convert_to(concat_ws('|', 'transition_denial', 'v1', v_transition_ok::text,
       p_company_id::text, p_agent_id::text), 'UTF8')), 'hex'), v_now),
    (p_company_id, p_agent_id, 'pool_pinning', 'v1', v_pool_ok,
     encode(sha256(convert_to(concat_ws('|', 'pool_pinning', 'v1', v_pool_ok::text,
       p_company_id::text, p_agent_id::text, pg_backend_pid()::text,
       pg_current_xact_id()::text), 'UTF8')), 'hex'), v_now);
  UPDATE public.agent_session_fence_cutovers
  SET last_negative_check_at = v_now,
      last_negative_check_result = CASE WHEN v_all_ok THEN 'pass' ELSE 'fail' END,
      updated_at = v_now
  WHERE company_id = p_company_id AND agent_id = p_agent_id;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_fence.enforce_cutover(
  p_company_id uuid,
  p_agent_id uuid,
  p_policy_version text,
  p_writer_inventory_digest text,
  p_queue_policy_digest text,
  p_enforced_by text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = paperclip_fence, pg_catalog
AS $$
DECLARE
  v_row public.agent_session_fence_cutovers%ROWTYPE;
  v_tx_start timestamptz := now();
  v_pin_version text;
  v_pin_writer text;
  v_pin_queue text;
  v_role text;
  v_count integer;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  LOCK TABLE public.agent_task_sessions, public.agent_runtime_state,
    public.heartbeat_runs, public.agent_wakeup_requests
    IN SHARE ROW EXCLUSIVE MODE;
  IF NOT paperclip_fence.capability_is_valid(p_company_id, p_agent_id) THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  PERFORM paperclip_fence.assert_fence_catalog_integrity();
  SELECT value INTO v_pin_version FROM paperclip_fence.schema_pins WHERE key = 'policy_version';
  SELECT value INTO v_pin_writer FROM paperclip_fence.schema_pins WHERE key = 'writer_inventory_digest';
  SELECT value INTO v_pin_queue FROM paperclip_fence.schema_pins WHERE key = 'queue_policy_digest';
  IF p_policy_version IS DISTINCT FROM v_pin_version
     OR p_writer_inventory_digest IS DISTINCT FROM v_pin_writer
     OR p_queue_policy_digest IS DISTINCT FROM v_pin_queue THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  SELECT * INTO v_row FROM public.agent_session_fence_cutovers
  WHERE company_id = p_company_id AND agent_id = p_agent_id FOR UPDATE;
  IF NOT FOUND OR v_row.state <> 'draining' OR v_row.enforced_at IS NOT NULL
     OR v_row.cutover_marker IS NULL
     OR v_row.drain_sample_1_at IS NULL OR v_row.drain_sample_2_at IS NULL
     OR v_row.drain_sample_2_at < v_row.drain_sample_1_at + interval '5 seconds' THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_prepared_xacts p WHERE p.database = current_database()
  ) THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_stat_activity a
    WHERE a.datname = current_database()
      AND a.pid <> pg_backend_pid()
      AND a.xact_start IS NOT NULL
      AND a.xact_start < v_tx_start
  ) THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_count FROM public.heartbeat_runs r
  WHERE r.company_id = p_company_id AND r.agent_id = p_agent_id
    AND r.status IN ('queued', 'running', 'scheduled_retry');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'precondition_live_or_queued_work' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_count FROM public.agent_wakeup_requests w
  WHERE w.company_id = p_company_id AND w.agent_id = p_agent_id
    AND w.status IN ('queued', 'deferred_issue_execution', 'claimed');
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'precondition_live_or_queued_work' USING ERRCODE = 'PC002';
  END IF;

  UPDATE public.agents
  SET session_write_guard = 'enforced'
  WHERE id = p_agent_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'precondition_agent_state' USING ERRCODE = 'PC002';
  END IF;
  UPDATE public.agent_session_fence_cutovers
  SET state = 'enforced',
      enforced_at = COALESCE(agent_session_fence_cutovers.enforced_at, clock_timestamp()),
      schema_version = 'v1',
      policy_version = p_policy_version,
      writer_inventory_digest = p_writer_inventory_digest,
      queue_policy_digest = p_queue_policy_digest,
      enforced_by = p_enforced_by,
      updated_at = clock_timestamp()
  WHERE company_id = p_company_id AND agent_id = p_agent_id;

  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_session_fence_cutovers FROM PUBLIC, paperclip_app, paperclip_fenced;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_session_reset_requests FROM PUBLIC, paperclip_app;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_session_reset_request_tombstones FROM PUBLIC, paperclip_app;
  EXECUTE 'REVOKE TRUNCATE ON public.agent_task_sessions, public.agent_runtime_state, public.heartbeat_runs, public.agent_wakeup_requests FROM PUBLIC, paperclip_app, paperclip_fenced';
  FOR v_role IN
    SELECT rolname FROM pg_roles
    WHERE rolname <> 'paperclip_fence_owner' AND NOT rolsuper
      AND rolname <> 'paperclip_app' AND rolname <> 'paperclip_fenced'
  LOOP
    IF has_table_privilege(v_role, 'public.agent_task_sessions', 'TRUNCATE')
       OR has_table_privilege(v_role, 'public.agent_runtime_state', 'TRUNCATE')
       OR has_table_privilege(v_role, 'public.heartbeat_runs', 'TRUNCATE')
       OR has_table_privilege(v_role, 'public.agent_wakeup_requests', 'TRUNCATE') THEN
      EXECUTE format('REVOKE TRUNCATE ON public.agent_task_sessions, public.agent_runtime_state, public.heartbeat_runs, public.agent_wakeup_requests FROM %I', v_role);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS assert_agent_session_fence ON public.agent_task_sessions;
--> statement-breakpoint
CREATE TRIGGER assert_agent_session_fence
BEFORE INSERT OR UPDATE OR DELETE ON public.agent_task_sessions
FOR EACH ROW EXECUTE FUNCTION paperclip_fence.assert_agent_session_fence();
--> statement-breakpoint
DROP TRIGGER IF EXISTS assert_agent_session_fence ON public.agent_runtime_state;
--> statement-breakpoint
CREATE TRIGGER assert_agent_session_fence
BEFORE INSERT OR UPDATE OR DELETE ON public.agent_runtime_state
FOR EACH ROW EXECUTE FUNCTION paperclip_fence.assert_agent_session_fence();
--> statement-breakpoint
DROP TRIGGER IF EXISTS assert_agent_session_fence ON public.heartbeat_runs;
--> statement-breakpoint
CREATE TRIGGER assert_agent_session_fence
BEFORE INSERT OR UPDATE OR DELETE ON public.heartbeat_runs
FOR EACH ROW EXECUTE FUNCTION paperclip_fence.assert_agent_session_fence();
--> statement-breakpoint
DROP TRIGGER IF EXISTS assert_agent_session_fence ON public.agent_wakeup_requests;
--> statement-breakpoint
CREATE TRIGGER assert_agent_session_fence
BEFORE INSERT OR UPDATE OR DELETE ON public.agent_wakeup_requests
FOR EACH ROW EXECUTE FUNCTION paperclip_fence.assert_agent_session_fence();
--> statement-breakpoint
DROP TRIGGER IF EXISTS reject_protected_truncate ON public.agent_task_sessions;
--> statement-breakpoint
CREATE TRIGGER reject_protected_truncate
BEFORE TRUNCATE ON public.agent_task_sessions
FOR EACH STATEMENT EXECUTE FUNCTION paperclip_fence.reject_protected_truncate();
--> statement-breakpoint
DROP TRIGGER IF EXISTS reject_protected_truncate ON public.agent_runtime_state;
--> statement-breakpoint
CREATE TRIGGER reject_protected_truncate
BEFORE TRUNCATE ON public.agent_runtime_state
FOR EACH STATEMENT EXECUTE FUNCTION paperclip_fence.reject_protected_truncate();
--> statement-breakpoint
DROP TRIGGER IF EXISTS reject_protected_truncate ON public.heartbeat_runs;
--> statement-breakpoint
CREATE TRIGGER reject_protected_truncate
BEFORE TRUNCATE ON public.heartbeat_runs
FOR EACH STATEMENT EXECUTE FUNCTION paperclip_fence.reject_protected_truncate();
--> statement-breakpoint
DROP TRIGGER IF EXISTS reject_protected_truncate ON public.agent_wakeup_requests;
--> statement-breakpoint
CREATE TRIGGER reject_protected_truncate
BEFORE TRUNCATE ON public.agent_wakeup_requests
FOR EACH STATEMENT EXECUTE FUNCTION paperclip_fence.reject_protected_truncate();
--> statement-breakpoint
ALTER TABLE public.agent_task_sessions OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.agent_runtime_state OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.heartbeat_runs OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.agent_wakeup_requests OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.agent_session_fence_cutovers OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.agent_session_reset_requests OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE public.agent_session_reset_request_tombstones OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.issue_capability(uuid, uuid) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.capability_is_valid(uuid, uuid) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.queue_transition_is_safe(text, jsonb, jsonb) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.assert_agent_session_fence() OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.reject_protected_truncate() OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.assert_fence_integrity(uuid, uuid) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.result_is_expired(timestamptz, timestamptz) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.expire_session_reset_results(timestamptz) OWNER TO paperclip_fence_owner;
ALTER FUNCTION paperclip_fence.queue_policy_digest() OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.protected_fk_digest() OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.assert_fence_catalog_integrity() OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.begin_cutover(uuid, uuid, text, text, text, text) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.sample_cutover_drain(uuid, uuid, uuid[]) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.record_cutover_negative_check(uuid, uuid) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE paperclip_fence.schema_pins OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE paperclip_fence.cutover_probe_policy OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER TABLE paperclip_fence.cutover_probe_results OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION paperclip_fence.enforce_cutover(uuid, uuid, text, text, text, text) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION public.finalize_run_status(uuid, uuid, uuid, text, text) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
ALTER FUNCTION public.finalize_wakeup_request(uuid, uuid, uuid, text, text) OWNER TO paperclip_fence_owner;
--> statement-breakpoint
GRANT USAGE ON SCHEMA paperclip_fence TO paperclip_fenced;
--> statement-breakpoint
REVOKE ALL ON SCHEMA paperclip_fence FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON SCHEMA paperclip_fence FROM paperclip_app;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA paperclip_fence FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA paperclip_fence FROM paperclip_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.issue_capability(uuid, uuid) TO paperclip_fenced;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.assert_fence_integrity(uuid, uuid) TO paperclip_fenced;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION paperclip_fence.expire_session_reset_results(timestamptz) TO paperclip_fenced;
GRANT EXECUTE ON FUNCTION paperclip_fence.enforce_cutover(uuid, uuid, text, text, text, text) TO paperclip_fenced;
GRANT EXECUTE ON FUNCTION paperclip_fence.begin_cutover(uuid, uuid, text, text, text, text) TO paperclip_fenced;
GRANT EXECUTE ON FUNCTION paperclip_fence.sample_cutover_drain(uuid, uuid, uuid[]) TO paperclip_fenced;
GRANT EXECUTE ON FUNCTION paperclip_fence.record_cutover_negative_check(uuid, uuid) TO paperclip_fenced;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.issue_capability(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.assert_fence_integrity(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.capability_is_valid(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.queue_transition_is_safe(text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.assert_agent_session_fence() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.reject_protected_truncate() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.expire_session_reset_results(timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.queue_policy_digest() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.protected_fk_digest() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.assert_fence_catalog_integrity() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.begin_cutover(uuid, uuid, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.sample_cutover_drain(uuid, uuid, uuid[]) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.record_cutover_negative_check(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION paperclip_fence.enforce_cutover(uuid, uuid, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.finalize_run_status(uuid, uuid, uuid, text, text) TO paperclip_app, paperclip_fenced;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.finalize_wakeup_request(uuid, uuid, uuid, text, text) TO paperclip_app, paperclip_fenced;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.finalize_run_status(uuid, uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.finalize_wakeup_request(uuid, uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_task_sessions TO paperclip_fence_owner;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_runtime_state TO paperclip_fence_owner;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.heartbeat_runs TO paperclip_fence_owner;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_wakeup_requests TO paperclip_fence_owner;
GRANT SELECT ON public.companies, public.agents, public.issues,
  public.agent_session_fence_cutovers,
  public.agent_session_reset_requests, public.agent_session_reset_request_tombstones,
  public.application_instances, public.activity_log TO paperclip_fence_owner;
--> statement-breakpoint
GRANT INSERT, UPDATE, DELETE ON public.agent_session_reset_requests,
  public.agent_session_reset_request_tombstones TO paperclip_fence_owner;
GRANT SELECT, INSERT, UPDATE ON public.agent_session_fence_cutovers TO paperclip_fence_owner;
--> statement-breakpoint
GRANT UPDATE (session_write_guard, session_reset_epoch) ON public.agents TO paperclip_fence_owner;
--> statement-breakpoint
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_task_sessions TO paperclip_fenced;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_runtime_state TO paperclip_fenced;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_runs TO paperclip_fenced;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_wakeup_requests TO paperclip_fenced;
--> statement-breakpoint
GRANT SELECT ON public.companies, public.agents, public.issues, public.agent_session_fence_cutovers,
  public.agent_session_reset_requests, public.agent_session_reset_request_tombstones,
  public.application_instances, public.activity_log TO paperclip_fenced;
--> statement-breakpoint
GRANT INSERT ON public.activity_log, public.agent_session_reset_requests,
  public.agent_session_reset_request_tombstones TO paperclip_fenced;
--> statement-breakpoint
GRANT UPDATE (session_reset_epoch) ON public.agents TO paperclip_fenced;
GRANT UPDATE (id) ON public.issues TO paperclip_fenced;
--> statement-breakpoint
REVOKE TRUNCATE ON public.agent_task_sessions, public.agent_runtime_state,
  public.heartbeat_runs, public.agent_wakeup_requests FROM PUBLIC, paperclip_fenced;
--> statement-breakpoint
REVOKE TRUNCATE ON public.agent_task_sessions, public.agent_runtime_state,
  public.heartbeat_runs, public.agent_wakeup_requests FROM paperclip_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_task_sessions TO paperclip_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_runtime_state TO paperclip_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_runs TO paperclip_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_wakeup_requests TO paperclip_app;
--> statement-breakpoint
REVOKE ALL ON public.agent_session_fence_cutovers, public.agent_session_reset_requests,
  public.agent_session_reset_request_tombstones FROM PUBLIC, paperclip_app;
--> statement-breakpoint
REVOKE UPDATE ON public.agents FROM paperclip_app;
--> statement-breakpoint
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
END $$;
--> statement-breakpoint
REVOKE ALL ON paperclip_fence.schema_pins FROM PUBLIC, paperclip_app, paperclip_fenced;
--> statement-breakpoint
REVOKE ALL ON paperclip_fence.cutover_probe_policy, paperclip_fence.cutover_probe_results FROM PUBLIC, paperclip_app, paperclip_fenced;
--> statement-breakpoint
INSERT INTO paperclip_fence.schema_pins (key, value)
VALUES
  ('policy_version', 'v1'),
  ('writer_inventory_digest', 's1-writer-inventory-v1'),
  ('queue_policy_digest', paperclip_fence.queue_policy_digest()),
  ('protected_fk_digest', paperclip_fence.protected_fk_digest())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
--> statement-breakpoint
DO $$
DECLARE
  v_fn text;
  v_oid oid;
BEGIN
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
    INSERT INTO paperclip_fence.schema_pins (key, value)
    VALUES ('fn:' || v_fn, md5(pg_get_functiondef(v_oid)))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  END LOOP;
END $$;
--> statement-breakpoint
