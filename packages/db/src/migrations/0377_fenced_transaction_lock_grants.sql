-- MAR-1713 / MAR-1208 C0 hotfix: follow-up least-privilege grants for the
-- fenced participant pool (paperclip_fenced).
--
-- 0375 remains the applied schema/trigger migration and 0376 remains the
-- reviewed base fence-ACL migration; neither is modified or replayed here.
-- This migration only adds the minimal missing lock/DML privileges discovered
-- by inventorying the supported fenced transaction paths after the C0
-- rollback.
--
-- Explicit unsupported exclusion: Speko voice question-response authorization
-- is NOT granted to paperclip_fenced. That path needs credential fingerprint
-- reads from company_secrets plus session credential/token columns on
-- chat_voice_sessions, chat_voice_tool_calls and chat_voice_replies, which
-- 0376 keeps outside the fenced role boundary. Under paperclip_fenced the
-- application now fails closed deterministically with
-- `paperclip_fenced_speko_response_unsupported` before touching those tables
-- (see external-chat-question-response.ts and chat-attachment-reuse.ts), so
-- it never surfaces a mid-transaction 42501 missing_privilege. Supporting
-- Speko under the fence requires a capability-validated SECURITY DEFINER
-- authorization helper and its own security review.
--
-- No TRUNCATE, DDL, ownership, or role-membership change is granted, and all
-- 0375 protected-table guards and paperclip_fence schema ACLs are preserved.

-- C0 blocker: recheckRunBudgetReservationInTransaction locks the held
-- reservation with `SELECT ... FOR UPDATE`. PostgreSQL requires UPDATE on at
-- least one column of the locked table. The fenced role only serializes the
-- row; it never writes any budget_reservations column in this transaction.
GRANT UPDATE (id) ON public.budget_reservations TO paperclip_fenced;--> statement-breakpoint

-- Budget admission runs inside the fenced dispatch accounting transaction and
-- can persist a hard-stop incident/approval and pause or resume the scope.
GRANT INSERT ON public.approvals TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, decision_note, decided_by_user_id, decided_at, updated_at)
  ON public.approvals TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (pause_reason, paused_at, updated_at)
  ON public.projects TO paperclip_fenced;--> statement-breakpoint
-- issue_counter is advanced by the fenced create_delegated_issue status effect.
GRANT UPDATE (status, pause_reason, paused_at, updated_at, issue_counter)
  ON public.companies TO paperclip_fenced;--> statement-breakpoint

-- The 0372 issues tree-change trigger maintains execution workspace restore
-- point expiry metadata inside the same fenced status transaction.
GRANT UPDATE (delete_after, review_generation, updated_at)
  ON public.execution_workspace_restore_points TO paperclip_fenced;--> statement-breakpoint

-- Fenced native status effects (create_delegated_issue / bind_reviewer) and
-- steering accept updates.
GRANT INSERT ON public.issues TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (continuation_identity_context_id, blocked_transition_at, blocked_owner_notified_at)
  ON public.issues TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT, DELETE ON public.issue_create_idempotency_keys TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.issue_access_grants TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, accepted_at) ON public.run_identity_contexts TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, completed_at, phase, updated_at) ON public.cases TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (state, cancelled_at, completed_at, lease_expires_at, next_attempt_at, last_error_code, last_error, updated_at)
  ON public.case_handoffs TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.case_events TO paperclip_fenced;--> statement-breakpoint

-- Queued-comment interrupt cleanup and legacy workspace-restore preservation
-- lock and update ephemeral lease rows inside fenced transactions.
GRANT UPDATE (status, updated_at, lease_policy, metadata)
  ON public.environment_leases TO paperclip_fenced;--> statement-breakpoint

-- Terminal status projection side effects executed by fenced issue updates.
GRANT INSERT ON public.chat_completion_deliveries TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, response_comment_id, error)
  ON public.chat_completion_deliveries TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, failure_reason, updated_at)
  ON public.summary_slots TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (state, failure_reason, generating_issue_id, next_eval_at, updated_at)
  ON public.status_cards TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, error, finished_at)
  ON public.status_card_updates TO paperclip_fenced;--> statement-breakpoint
GRANT DELETE ON public.issue_relations TO paperclip_fenced;--> statement-breakpoint

-- Terminal expiration of pending confirmation cards revokes linked tool-action
-- requests and connection-intent OAuth states. Only the columns required to
-- resolve/scrub those rows are granted; no secret payload is readable.
GRANT SELECT (id, company_id, interaction_id, status),
  UPDATE (status, resolved_by_agent_id, resolved_by_user_id, resolved_at, updated_at)
  ON public.tool_action_requests TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (interaction_id), DELETE ON public.tool_oauth_states TO paperclip_fenced;--> statement-breakpoint
-- A terminal close with a pending secret-proposal card must scrub the
-- proposal. Ciphertext is never readable; the fenced role may only read the
-- identifiers needed for audit and update the resolution/scrub columns.
GRANT SELECT (id, company_id, interaction_id, status, proposed_by_agent_id, origin_run_id, origin_issue_id),
  UPDATE (status, resolved_by_user_id, resolved_at, resolution_reason, value_ciphertext, ciphertext_scrubbed_at, updated_at)
  ON public.company_secret_proposals TO paperclip_fenced;--> statement-breakpoint

-- Fenced failed-chat-retry authorization, external-chat wait authorization and
-- interaction publication settlement. Lock-only tables receive UPDATE(id);
-- writers receive only the columns their fenced query touches.
GRANT UPDATE (id, state, updated_at) ON public.chat_conversations TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.chat_actions TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (status, result, updated_at) ON public.chat_actions TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.chat_deliveries TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.chat_endpoints TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.chat_endpoint_resources TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.chat_message_links TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.chat_publications TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (state, next_attempt_at, redacted_error, updated_at) ON public.chat_publications TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.issue_question_response_deliveries TO paperclip_fenced;--> statement-breakpoint
GRANT UPDATE (id) ON public.company_memberships TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (id, company_id, provider, provider_account_id, external_id), UPDATE (id)
  ON public.chat_external_principals TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (id, company_id, endpoint_id, principal_id, status, paperclip_user_id), UPDATE (id)
  ON public.chat_identity_links TO paperclip_fenced;--> statement-breakpoint
-- Native interaction creation checks for an unverified voice guest by these
-- identity/authority columns only; no token hash or session credential column
-- is exposed.
GRANT SELECT (id, company_id, issue_id, caller_authority)
  ON public.chat_voice_sessions TO paperclip_fenced;--> statement-breakpoint

-- Native external-agent follow-up publication inside fenced enqueueWakeup.
-- Binding hashes, tickets and credentials remain unreadable; fenced receives
-- only the columns used to validate the binding lock and mailbox reference row.
GRANT SELECT (id, company_id, agent_id, generation, status, revoked_at), UPDATE (id)
  ON public.dot_agent_bindings TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (id, company_id, agent_id, generation, status, revoked_at), UPDATE (id)
  ON public.muse_agent_bindings TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (binding_id, binding_generation, source_event_id, "references"), UPDATE ("references")
  ON public.dot_mailbox_items TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.dot_mailbox_items TO paperclip_fenced;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.dot_mailbox_items_id_seq TO paperclip_fenced;--> statement-breakpoint
GRANT SELECT (binding_id, binding_generation, source_event_id, "references"), UPDATE ("references")
  ON public.muse_mailbox_items TO paperclip_fenced;--> statement-breakpoint
GRANT INSERT ON public.muse_mailbox_items TO paperclip_fenced;--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE public.muse_mailbox_items_id_seq TO paperclip_fenced;--> statement-breakpoint
