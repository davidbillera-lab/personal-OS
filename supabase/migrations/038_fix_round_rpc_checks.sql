-- Migration 038: mc_start_fix_round refuses, inside its own transaction, a fix round whose child could not be approved
-- (spec: specs/2026-12-05-mc-fix-round-hardening.md, invariant A). Replaces the 037 function with the SAME signature,
-- SECURITY INVOKER, search_path and grants; the only change is two more refusals after the existing updated_at
-- compare-and-set: the parent's cloud_qc.head_sha must equal cloud_head_sha, and the plan must be neither null nor blank (regex ^\s*$, so tabs and newlines count as blank; btrim alone only strips spaces).
-- Idempotent (CREATE OR REPLACE). NOT applied by the build; David applies it on his go.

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
  -- 038: refuse here what the child could not survive later. The review must be of the commit the child will start from,
  -- and the child copies the plan, which approval refuses when it is null or blank.
  IF parent.cloud_qc ->> 'head_sha' IS DISTINCT FROM parent.cloud_head_sha THEN
    RAISE EXCEPTION 'The review does not match the reviewed commit of this build.';
  END IF;
  IF parent.plan IS NULL OR parent.plan ~ '^\s*$' THEN
    RAISE EXCEPTION 'This build has no plan to carry into a fix round.';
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
