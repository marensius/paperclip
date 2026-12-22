-- MAR-1730: fenced run identity initialization insert grant.
--
-- 0376/0377 granted SELECT and the accepted-column UPDATE on
-- run_identity_contexts to paperclip_fenced. Run identity initialization also
-- inserts the initial context row inside the fenced dispatch transaction, so
-- paperclip_fenced needs INSERT as well. Table-wide UPDATE/DELETE stay out of
-- the grant; no new read surface is added beyond the existing SELECT grant.

GRANT INSERT ON public.run_identity_contexts TO paperclip_fenced;--> statement-breakpoint
