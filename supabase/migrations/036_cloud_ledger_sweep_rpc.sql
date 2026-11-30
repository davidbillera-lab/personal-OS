-- Migration 036: cloud ledger sweep eligibility in Postgres (step 3, piece 3a; spec § Handle during the build, item 8).
-- Idempotent on purpose. NOT applied by the build; David applies it on his go, BEFORE the PR that calls it is merged
-- (the sweep calls this function and has no fallback: without it the sweep reports "ledger read failed" every run).
--
-- The sweep closes out (ends and costs) sessions whose request is done building, or that are extras. It used to read the
-- in-flight requests and send their ids back as exclusion lists in the query string. Here the eligibility join, the order
-- and the limit are one statement, so no id list travels and a backlog of ineligible rows can never take the window.
--
-- A ledger row is eligible when an obligation is still open (not ended, or cost not recorded) AND its request is either
-- not in_progress (done building) or in_progress with a DIFFERENT adopted session (this row is an extra). Never the adopted
-- session of a request still building, and never any session of a request still waiting for its start to be settled
-- (in_progress with no session yet).
--
-- SECURITY INVOKER: it reads with the caller's rights, and the tables have RLS on with no policies, so only the service
-- role gets rows. The execute grant is the service role's alone.

CREATE OR REPLACE FUNCTION cloud_ledger_sweep_rows(p_limit INTEGER DEFAULT 200)
RETURNS TABLE (session_id TEXT, request_id UUID, discovered_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT l.session_id, l.request_id, l.discovered_at
  FROM cloud_sessions l
  JOIN mc_requests q ON q.id = l.request_id
  WHERE (l.ended_at IS NULL OR l.cost_recorded_at IS NULL)
    AND (q.status IS DISTINCT FROM 'in_progress'
         OR (q.cloud_session_id IS NOT NULL AND q.cloud_session_id <> l.session_id))
  ORDER BY l.last_attempt_at ASC NULLS FIRST, l.session_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 200)
$$;

REVOKE ALL ON FUNCTION cloud_ledger_sweep_rows(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION cloud_ledger_sweep_rows(INTEGER) TO service_role;
