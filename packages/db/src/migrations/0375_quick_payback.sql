CREATE TABLE "agent_session_fence_cutovers" (
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"state" text DEFAULT 'draining' NOT NULL,
	"cutover_marker" timestamp with time zone,
	"enforced_at" timestamp with time zone,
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
    'started_at', 'execution_control_deadline_at',
    'cost_accounting_pending', 'runtime_mode', 'runner_instance_id',
    'retry_of_run_id', 'process_loss_retry_count', 'scheduled_retry_at',
    'scheduled_retry_attempt', 'scheduled_retry_reason', 'issue_comment_status',
    'issue_comment_retry_queued_at', 'next_action', 'session_reset_epoch'
  ];
  wakeup_admission text[] := ARRAY[
    'id', 'company_id', 'agent_id', 'source', 'trigger_detail', 'reason',
    'payload', 'status', 'coalesced_count', 'requested_by_actor_type',
    'requested_by_actor_id', 'idempotency_key', 'run_id', 'requested_at',
    'claimed_at'
  ];
  benign text[];
  terminal text[];
BEGIN
  SELECT ARRAY(
    SELECT isc.column_name
    FROM information_schema.columns isc
    WHERE isc.table_schema = 'public'
      AND isc.table_name = 'heartbeat_runs'
      AND isc.column_name <> ALL(heartbeat_admission)
    ORDER BY isc.ordinal_position
  ), ARRAY(
    SELECT tsp.status
    FROM paperclip_fence.queue_transition_status_policy tsp
    WHERE tsp.table_name = 'heartbeat_runs' AND tsp.is_terminal
    ORDER BY tsp.status
  ) INTO benign, terminal;
  INSERT INTO paperclip_fence.queue_transition_policy
    (table_name, admission_columns, benign_columns, terminal_statuses, policy_version)
  VALUES ('heartbeat_runs', heartbeat_admission, benign, terminal, 'v1');

  SELECT ARRAY(
    SELECT isc.column_name
    FROM information_schema.columns isc
    WHERE isc.table_schema = 'public'
      AND isc.table_name = 'agent_wakeup_requests'
      AND isc.column_name <> ALL(wakeup_admission)
    ORDER BY isc.ordinal_position
  ), ARRAY(
    SELECT tsp.status
    FROM paperclip_fence.queue_transition_status_policy tsp
    WHERE tsp.table_name = 'agent_wakeup_requests' AND tsp.is_terminal
    ORDER BY tsp.status
  ) INTO benign, terminal;
  INSERT INTO paperclip_fence.queue_transition_policy
    (table_name, admission_columns, benign_columns, terminal_statuses, policy_version)
  VALUES ('agent_wakeup_requests', wakeup_admission, benign, terminal, 'v1');
END $$;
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
BEGIN
  IF p_old IS NULL OR p_new IS NULL THEN RETURN false; END IF;
  SELECT admission_columns, terminal_statuses INTO v_admission, v_terminal
  FROM paperclip_fence.queue_transition_policy
  WHERE table_name = p_table_name;
  IF v_admission IS NULL OR v_terminal IS NULL THEN RETURN false; END IF;

  IF p_old->>'status' = p_new->>'status' THEN
    FOREACH v_key IN ARRAY v_admission LOOP
      v_old_value := p_old->>v_key;
      v_new_value := p_new->>v_key;
      IF v_old_value IS DISTINCT FROM v_new_value THEN RETURN false; END IF;
    END LOOP;
    RETURN true;
  END IF;

  IF NOT (p_new->>'status' = ANY(v_terminal)) THEN RETURN false; END IF;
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
END $$;
--> statement-breakpoint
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
  WHERE a.id = v_agent_id;
  SELECT c.enforced_at INTO v_enforced_at
  FROM public.agent_session_fence_cutovers c
  WHERE c.company_id = COALESCE(v_agent_company, v_company_id) AND c.agent_id = v_agent_id;

  IF COALESCE(v_guard, 'observe') = 'observe' AND v_enforced_at IS NULL THEN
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
  v_trigger_count integer;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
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
  IF NOT FOUND
     OR v_cutover.state <> 'enforced'
     OR v_cutover.enforced_at IS NULL
     OR v_cutover.policy_version IS DISTINCT FROM 'v1'
     OR v_cutover.last_negative_check_result IS DISTINCT FROM 'pass'
     OR v_cutover.last_negative_check_at IS NULL
     OR v_cutover.last_negative_check_at < clock_timestamp() - interval '15 minutes' THEN
    RAISE EXCEPTION 'precondition_cutover_not_enforced' USING ERRCODE = 'PC002';
  END IF;
  SELECT count(*) INTO v_trigger_count
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('agent_task_sessions', 'agent_runtime_state', 'heartbeat_runs', 'agent_wakeup_requests')
    AND t.tgname IN ('assert_agent_session_fence', 'reject_protected_truncate')
    AND t.tgenabled = 'O'
    AND NOT t.tgisinternal;
  IF v_trigger_count <> 8 THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_schema_privilege('paperclip_app', 'paperclip_fence', 'USAGE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_function_privilege('paperclip_app', 'paperclip_fence.issue_capability(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_column_privilege('paperclip_app', 'public.agents', 'session_write_guard', 'UPDATE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
  IF has_table_privilege('paperclip_app', 'public.heartbeat_runs', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.heartbeat_runs', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_wakeup_requests', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_wakeup_requests', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_task_sessions', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_task_sessions', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_runtime_state', 'INSERT')
     OR has_table_privilege('paperclip_app', 'public.agent_runtime_state', 'DELETE')
     OR has_table_privilege('paperclip_app', 'public.agent_task_sessions', 'TRUNCATE')
     OR has_table_privilege('paperclip_app', 'public.agent_runtime_state', 'TRUNCATE')
     OR has_table_privilege('paperclip_app', 'public.heartbeat_runs', 'TRUNCATE')
     OR has_table_privilege('paperclip_app', 'public.agent_wakeup_requests', 'TRUNCATE')
     OR has_table_privilege('paperclip_fenced', 'public.agent_task_sessions', 'TRUNCATE')
     OR has_table_privilege('paperclip_fenced', 'public.agent_runtime_state', 'TRUNCATE')
     OR has_table_privilege('paperclip_fenced', 'public.heartbeat_runs', 'TRUNCATE')
     OR has_table_privilege('paperclip_fenced', 'public.agent_wakeup_requests', 'TRUNCATE') THEN
    RAISE EXCEPTION 'integrity_violation' USING ERRCODE = 'PC002';
  END IF;
END $$;
--> statement-breakpoint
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
  r record;
  p record;
BEGIN
  IF session_user <> 'paperclip_fenced' THEN
    RAISE EXCEPTION 'agent_session_fence_violation' USING ERRCODE = 'PC001';
  END IF;
  UPDATE public.agents
  SET session_write_guard = 'enforced'
  WHERE id = p_agent_id AND company_id = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'precondition_agent_state' USING ERRCODE = 'PC002';
  END IF;
  INSERT INTO public.agent_session_fence_cutovers
    (company_id, agent_id, state, cutover_marker, enforced_at, schema_version,
     policy_version, writer_inventory_digest, queue_policy_digest, enforced_by)
  VALUES
    (p_company_id, p_agent_id, 'enforced', clock_timestamp(), clock_timestamp(), 'v1',
     p_policy_version, p_writer_inventory_digest, p_queue_policy_digest, p_enforced_by)
  ON CONFLICT (company_id, agent_id) DO UPDATE
  SET state = 'enforced',
      enforced_at = COALESCE(public.agent_session_fence_cutovers.enforced_at, excluded.enforced_at),
      schema_version = excluded.schema_version,
      policy_version = excluded.policy_version,
      writer_inventory_digest = excluded.writer_inventory_digest,
      queue_policy_digest = excluded.queue_policy_digest,
      enforced_by = excluded.enforced_by,
      updated_at = clock_timestamp();

  EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_task_sessions FROM paperclip_app';
  EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_runtime_state FROM paperclip_app';
  EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.heartbeat_runs FROM paperclip_app';
  EXECUTE 'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.agent_wakeup_requests FROM paperclip_app';
  EXECUTE 'REVOKE TRUNCATE ON public.agent_task_sessions, public.agent_runtime_state, public.heartbeat_runs, public.agent_wakeup_requests FROM PUBLIC, paperclip_fenced';
  EXECUTE 'GRANT SELECT ON public.agent_task_sessions, public.agent_runtime_state, public.heartbeat_runs, public.agent_wakeup_requests TO paperclip_app';
  EXECUTE 'GRANT UPDATE (updated_at, total_input_tokens, total_output_tokens, total_cached_input_tokens, total_cost_cents, last_run_status, last_run_id) ON public.agent_runtime_state TO paperclip_app';
  EXECUTE 'REVOKE UPDATE ON public.agents FROM paperclip_app';
  FOR r IN
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'agents'
      AND column_name NOT IN ('session_write_guard', 'session_reset_epoch')
  LOOP
    EXECUTE format('GRANT UPDATE (%I) ON public.agents TO paperclip_app', r.column_name);
  END LOOP;
  FOR p IN SELECT * FROM paperclip_fence.queue_transition_policy LOOP
    FOR r IN SELECT unnest(p.benign_columns) AS column_name LOOP
      EXECUTE format('GRANT UPDATE (%I) ON public.%I TO paperclip_app', r.column_name, p.table_name);
    END LOOP;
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
GRANT SELECT ON public.agents, public.agent_session_fence_cutovers,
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
