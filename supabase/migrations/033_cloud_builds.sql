-- Migration 033: cloud builds (step 3, piece 1)
-- Spec: specs/2026-11-24-mc-step3-cloud-builds.md, "Piece 1".
-- Idempotent on purpose: prod has drifted from the repo before. NOT applied by the build; David applies it on his go.
-- Server-only tables: RLS on, no policies, so only the service role (createAdminSupabaseClient) can touch them.

ALTER TABLE mc_requests
  ADD COLUMN IF NOT EXISTS cloud_start_claimed_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cloud_session_id          TEXT,
  ADD COLUMN IF NOT EXISTS cloud_branch              TEXT,
  ADD COLUMN IF NOT EXISTS cloud_head_sha            TEXT,
  ADD COLUMN IF NOT EXISTS cloud_base_sha            TEXT,
  ADD COLUMN IF NOT EXISTS cloud_finish_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cloud_finish_lease_id     UUID,
  ADD COLUMN IF NOT EXISTS cloud_finish_lease_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cloud_paths_checked_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cloud_paths               JSONB,
  ADD COLUMN IF NOT EXISTS cloud_qc                  JSONB,
  ADD COLUMN IF NOT EXISTS cloud_pr_url              TEXT,
  ADD COLUMN IF NOT EXISTS cloud_notified_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cloud_outcome             JSONB;

-- UNIQUE doubles as the index. A named unique index (not an inline UNIQUE) keeps this re-runnable.
CREATE UNIQUE INDEX IF NOT EXISTS mc_requests_cloud_session_id_key ON mc_requests (cloud_session_id);

-- Session ledger: every session we create or discover is recorded here before anything else refers to it.
-- Ending a session and recording its cost are obligations on the ledger row, not on the request.
CREATE TABLE IF NOT EXISTS cloud_sessions (
  session_id         TEXT PRIMARY KEY,
  request_id         UUID NOT NULL REFERENCES mc_requests(id),
  session_created_at TIMESTAMPTZ,
  discovered_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at    TIMESTAMPTZ,
  ended_at           TIMESTAMPTZ,
  cost_cents         INTEGER,
  cost_recorded_at   TIMESTAMPTZ
);

ALTER TABLE cloud_sessions ENABLE ROW LEVEL SECURITY;

-- The sweep reads "rows with an obligation still open".
CREATE INDEX IF NOT EXISTS cloud_sessions_open_idx
  ON cloud_sessions (discovered_at)
  WHERE ended_at IS NULL OR cost_recorded_at IS NULL;
CREATE INDEX IF NOT EXISTS cloud_sessions_request_idx ON cloud_sessions (request_id);

-- Webhook dedupe. Migration 026's mc_alert_sends is keyed by transition_key and tied to a request, so it does not fit.
CREATE TABLE IF NOT EXISTS cloud_build_events (
  event_id    TEXT PRIMARY KEY,
  session_id  TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE cloud_build_events ENABLE ROW LEVEL SECURITY;
