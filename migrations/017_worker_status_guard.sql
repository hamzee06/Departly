-- 017_worker_status_guard.sql — QA fix (DEF-022), found by the Phase 7 hardening tests before any release.
-- worker_status() guarded with  IF NOT (app_is_super_admin() OR app_org_role() = 'system')  which evaluates to NULL
-- (not true) when no organisation role is set, so an ordinary signed-in user could read worker heartbeats.
-- Use COALESCE so the guard fails closed. Every other guard in the schema already uses IS DISTINCT FROM.
CREATE OR REPLACE FUNCTION worker_status() RETURNS TABLE (step text, last_ok_at timestamptz, last_finished timestamptz, last_error text, last_duration_ms integer, consecutive_failures integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (COALESCE(app_is_super_admin(), false) OR COALESCE(app_org_role() = 'system', false)) THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY SELECT w.step, w.last_ok_at, w.last_finished, w.last_error, w.last_duration_ms, w.consecutive_failures FROM worker_heartbeats w ORDER BY w.step;
END $$;
