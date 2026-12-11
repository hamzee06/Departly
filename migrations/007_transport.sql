-- 007_transport.sql — Phase 4a: transport data, commute lines, commute preferences. Additive only.
--
--  * transport_lines / transport_incidents / transport_poll_runs: PUBLIC, non-personal provider data. Readable by every
--    signed-in user; written only by the trusted 'system' context (the poller).
--  * commute_lines: which lines a person uses = PERSONAL data, owner-only (no admin policy exists).

CREATE TABLE transport_lines (
  provider     text NOT NULL,
  line_id      text NOT NULL,
  name         text NOT NULL,
  mode         text NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, line_id)
);

CREATE TABLE transport_incidents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider         text NOT NULL,
  line_id          text NOT NULL,
  fingerprint      text NOT NULL,                 -- provider|line|severity code: stable while the situation is unchanged
  raw_severity     integer NOT NULL,
  category         text NOT NULL,
  description      text NOT NULL,
  reason           text,
  first_seen_at    timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL,
  missing_polls    integer NOT NULL DEFAULT 0,    -- consecutive successful polls in which it was absent (anti-flapping)
  resolved_at      timestamptz
);
-- At most ONE open incident per fingerprint: concurrent pollers cannot create duplicates.
CREATE UNIQUE INDEX transport_incidents_open_uq ON transport_incidents (provider, fingerprint) WHERE resolved_at IS NULL;
CREATE INDEX transport_incidents_line_idx ON transport_incidents (provider, line_id, first_seen_at DESC);
CREATE INDEX transport_incidents_open_idx ON transport_incidents (provider) WHERE resolved_at IS NULL;

CREATE TABLE transport_poll_runs (
  id          bigserial PRIMARY KEY,
  provider    text NOT NULL,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  ok          boolean NOT NULL,
  error_code  text,
  lines_seen  integer NOT NULL DEFAULT 0,
  opened      integer NOT NULL DEFAULT 0,
  resolved    integer NOT NULL DEFAULT 0
);
CREATE INDEX transport_poll_runs_idx ON transport_poll_runs (provider, finished_at DESC);

ALTER TABLE transport_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE transport_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE transport_poll_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY transport_lines_read ON transport_lines FOR SELECT USING (true);
CREATE POLICY transport_lines_write ON transport_lines FOR ALL USING (app_org_role() = 'system') WITH CHECK (app_org_role() = 'system');
CREATE POLICY transport_incidents_read ON transport_incidents FOR SELECT USING (true);
CREATE POLICY transport_incidents_write ON transport_incidents FOR ALL USING (app_org_role() = 'system') WITH CHECK (app_org_role() = 'system');
CREATE POLICY transport_runs_read ON transport_poll_runs FOR SELECT USING (true);
CREATE POLICY transport_runs_write ON transport_poll_runs FOR ALL USING (app_org_role() = 'system') WITH CHECK (app_org_role() = 'system');
GRANT SELECT, INSERT, UPDATE ON transport_lines, transport_incidents, transport_poll_runs TO leaveby_app;
GRANT USAGE ON SEQUENCE transport_poll_runs_id_seq TO leaveby_app;

-- ---------------------------------------------------------------------------
-- Personal commute data (owner-only)
-- ---------------------------------------------------------------------------
CREATE TABLE commute_lines (
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  line_id  text NOT NULL,
  PRIMARY KEY (user_id, provider, line_id)
);
ALTER TABLE commute_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY commute_lines_owner ON commute_lines USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user());
GRANT SELECT, INSERT, DELETE ON commute_lines TO leaveby_app;

ALTER TABLE commute_profiles
  ADD COLUMN typical_journey_minutes smallint CHECK (typical_journey_minutes IS NULL OR typical_journey_minutes BETWEEN 1 AND 600),
  ADD COLUMN disruption_extra_minutes smallint NOT NULL DEFAULT 15 CHECK (disruption_extra_minutes BETWEEN 0 AND 120),
  ADD COLUMN timezone text NOT NULL DEFAULT 'Europe/London',
  -- explicit consent to send home + work POSTCODES to the journey-planner provider (TfL). NULL = not consented.
  ADD COLUMN live_planning_consent_at timestamptz;
