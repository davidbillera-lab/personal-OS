-- Migration 037: "Send fixes back" after a FIX-FIRST cloud build (spec: specs/2026-12-03-mc-send-fixes-back.md, piece 1).
-- Idempotent on purpose. NOT applied by the build; David applies it on his go, BEFORE the PR that calls it is deployed
-- (the action calls mc_start_fix_round and has no fallback).
--
-- A fix round is a LINKED FOLLOW-UP request, not a second attempt on the same row: the build branch, review branch,
-- cloud_head_sha and cloud_qc are all keyed to the request id and written once. The function closes the parent and
-- creates the child in one transaction, so the one-live-request-per-task index never sees two live rows and a failure
-- leaves the parent untouched.
--
-- SECURITY INVOKER: the tables have RLS on with no policies, so only the service role can run it. The execute grant
-- is the service role's alone.

ALTER TABLE mc_requests
  ADD COLUMN IF NOT EXISTS fix_of_request_id UUID REFERENCES mc_requests(id);

-- One fix round per parent; a double click cannot create two.
CREATE UNIQUE INDEX IF NOT EXISTS mc_requests_fix_of_key
  ON mc_requests (fix_of_request_id)
  WHERE fix_of_request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION mc_start_fix_round(
  p_parent UUID,
  p_expected_updated_at TIMESTAMPTZ,
  p_owner_note TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  parent mc_requests%ROWTYPE;
  child_id UUID := gen_random_uuid();
BEGIN
  SELECT * INTO parent FROM mc_requests WHERE id = p_parent FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Request not found.';
  END IF;
  IF parent.status IS DISTINCT FROM 'awaiting_approval' THEN
    RAISE EXCEPTION 'This request is not waiting for review (status: %).', parent.status;
  END IF;
  IF parent.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'This request changed since the page loaded. Refresh and try again.';
  END IF;
  IF parent.cloud_qc ->> 'verdict' IS DISTINCT FROM 'FIX-FIRST' THEN
    RAISE EXCEPTION 'Only a FIX-FIRST build can be sent back for fixes.';
  END IF;
  IF parent.cloud_head_sha IS NULL OR parent.cloud_repo IS NULL OR parent.task_id IS NULL THEN
    RAISE EXCEPTION 'This build is missing its reviewed commit, repo or task link.';
  END IF;
  IF parent.fix_of_request_id IS NOT NULL THEN
    RAISE EXCEPTION 'A fix round gets no further round.';
  END IF;

  UPDATE mc_requests
     SET status = 'cancelled',
         phase = NULL,
         blocker = NULL,
         approval_required = false,
         result_summary = 'Replaced by fix round ' || child_id || '. ' || coalesce(parent.result_summary, ''),
         updated_at = now()
   WHERE id = parent.id;

  INSERT INTO mc_requests (
    id, title, request_text, plan, plan_by, plan_submitted_at, phase, status,
    assigned_to, preferred_worker, source, created_by, priority,
    project_id, task_id, fix_of_request_id, latest_progress
  ) VALUES (
    child_id,
    left(coalesce(parent.title, ''), 185) || ' (fix round)',
    parent.request_text
      || CASE WHEN coalesce(btrim(p_owner_note), '') <> ''
              THEN E'\n\nOwner note for the fix round:\n' || left(p_owner_note, 2000)
              ELSE '' END,
    parent.plan, 'mc-fix-round', now(), 'planned', 'submitted',
    'hermes', 'hermes', 'dashboard', 'owner', parent.priority,
    parent.project_id, parent.task_id, parent.id, 'Fix round created; starting cloud build.'
  );

  RETURN child_id;
END;
$$;

REVOKE ALL ON FUNCTION mc_start_fix_round(UUID, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mc_start_fix_round(UUID, TIMESTAMPTZ, TEXT) TO service_role;
