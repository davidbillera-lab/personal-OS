-- Migration 035: cloud builds, CodexQC round 3 (step 3, piece 2)
-- Idempotent on purpose: prod has drifted from the repo before. NOT applied by the build; David applies it on his go,
-- BEFORE merging the PR that reads it (finishing selects this column on every claim).

ALTER TABLE mc_requests
  -- The review-input proof's checkpoint: {repo, base_sha, head_sha, diff_sha256, verified_at}, set once the whole-change
  -- proof passed for the pinned repo and shas. A later run whose diff hashes the same skips the blob reads.
  ADD COLUMN IF NOT EXISTS cloud_review_input JSONB;
