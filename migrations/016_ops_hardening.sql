-- 016_ops_hardening.sql — Phase 7. Additive only.
--   * rate_limits + rate_limit_hit(): a limiter shared by every app instance (replaces per-process memory as the source of truth)
--   * worker_heartbeats: one row per worker step, so health checks and the admin page can see whether the worker is alive
-- Neither table holds personal data: limiter keys are SHA-256 hashes computed by the app.

CREATE TABLE rate_limits (
  key_hash text PRIMARY KEY,
  count    integer NOT NULL,
  reset_at timestamptz NOT NULL
);
CREATE INDEX rate_limits_reset_idx ON rate_limits (reset_at);
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;   -- no policies: reachable only through the SECURITY DEFINER functions below

CREATE OR REPLACE FUNCTION rate_limit_hit(p_key_hash text, p_window_ms integer, p_now timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE c integer;
BEGIN
  INSERT INTO rate_limits AS r (key_hash, count, reset_at) VALUES (p_key_hash, 1, p_now + make_interval(secs => p_window_ms / 1000.0))
  ON CONFLICT (key_hash) DO UPDATE
    SET count    = CASE WHEN r.reset_at <= p_now THEN 1 ELSE r.count + 1 END,
        reset_at = CASE WHEN r.reset_at <= p_now THEN p_now + make_interval(secs => p_window_ms / 1000.0) ELSE r.reset_at END
  RETURNING r.count INTO c;
  RETURN c;
END $$;

CREATE OR REPLACE FUNCTION rate_limit_purge(p_now timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  PERFORM system_guard();
  DELETE FROM rate_limits WHERE reset_at <= p_now;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE TABLE worker_heartbeats (
  step           text PRIMARY KEY,
  last_started   timestamptz NOT NULL,
  last_finished  timestamptz,
  last_ok_at     timestamptz,
  last_error     text,
  last_duration_ms integer,
  consecutive_failures integer NOT NULL DEFAULT 0
);
ALTER TABLE worker_heartbeats ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION worker_heartbeat(p_step text, p_started timestamptz, p_finished timestamptz, p_ok boolean, p_error text, p_ms integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  INSERT INTO worker_heartbeats AS w (step, last_started, last_finished, last_ok_at, last_error, last_duration_ms, consecutive_failures)
  VALUES (p_step, p_started, p_finished, CASE WHEN p_ok THEN p_finished END, left(p_error, 300), p_ms, CASE WHEN p_ok THEN 0 ELSE 1 END)
  ON CONFLICT (step) DO UPDATE
    SET last_started = p_started, last_finished = p_finished, last_duration_ms = p_ms, last_error = left(p_error, 300),
        last_ok_at = CASE WHEN p_ok THEN p_finished ELSE w.last_ok_at END,
        consecutive_failures = CASE WHEN p_ok THEN 0 ELSE w.consecutive_failures + 1 END;
END $$;

-- Readable by the super admin only (system health page) and the system context (health endpoint).
CREATE OR REPLACE FUNCTION worker_status() RETURNS TABLE (step text, last_ok_at timestamptz, last_finished timestamptz, last_error text, last_duration_ms integer, consecutive_failures integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (app_is_super_admin() OR app_org_role() = 'system') THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY SELECT w.step, w.last_ok_at, w.last_finished, w.last_error, w.last_duration_ms, w.consecutive_failures FROM worker_heartbeats w ORDER BY w.step;
END $$;

REVOKE ALL ON FUNCTION rate_limit_hit(text, integer, timestamptz), rate_limit_purge(timestamptz),
  worker_heartbeat(text, timestamptz, timestamptz, boolean, text, integer), worker_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rate_limit_hit(text, integer, timestamptz), rate_limit_purge(timestamptz),
  worker_heartbeat(text, timestamptz, timestamptz, boolean, text, integer), worker_status() TO leaveby_app;
