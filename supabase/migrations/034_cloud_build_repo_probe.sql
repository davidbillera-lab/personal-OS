-- Migration 034: cloud builds, CodexQC round 1 (step 3, pieces 1 and 2)
-- Idempotent on purpose: prod has drifted from the repo before. NOT applied by the build; David applies it on his go,
-- BEFORE merging the PR that uses these columns (approving a cloud plan writes cloud_repo).

ALTER TABLE mc_requests
  ADD COLUMN IF NOT EXISTS cloud_repo      TEXT,         -- canonical owner/name the owner approved; fixed at the start claim
  ADD COLUMN IF NOT EXISTS cloud_probed_at TIMESTAMPTZ;  -- last time recovery probed this row's session (rotation key)
