-- 015_webhook_failure_window.sql — QA fix (DEF-019). Additive: one column + a replaced function.
-- A short receiver outage during a burst of events (e.g. a bulk import) used to disable the endpoint after 15 failed
-- attempts within one worker tick. Events that happen while an endpoint is disabled are NOT queued, so that lost data.
-- Now an endpoint is disabled only after >= p_disable_after failures AND at least p_min_window of continuous failure.
ALTER TABLE webhook_endpoints ADD COLUMN failing_since timestamptz;
GRANT SELECT (failing_since) ON webhook_endpoints TO leaveby_app;
GRANT UPDATE (failing_since) ON webhook_endpoints TO leaveby_app;

DROP FUNCTION IF EXISTS webhook_record_result(uuid, boolean, integer, text, timestamptz, integer, integer);
CREATE OR REPLACE FUNCTION webhook_record_result(p_delivery uuid, p_ok boolean, p_status integer, p_error text, p_now timestamptz,
                                                 p_max_attempts integer, p_disable_after integer, p_min_window interval)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d webhook_deliveries%ROWTYPE; e webhook_endpoints%ROWTYPE;
BEGIN
  PERFORM system_guard();
  SELECT * INTO d FROM webhook_deliveries WHERE id = p_delivery FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_ok THEN
    UPDATE webhook_deliveries SET status = 'sent', delivered_at = p_now, locked_until = NULL, last_status = p_status, last_error = NULL WHERE id = d.id;
    UPDATE webhook_endpoints SET consecutive_failures = 0, failing_since = NULL WHERE id = d.endpoint_id;
  ELSE
    UPDATE webhook_deliveries SET locked_until = NULL, last_status = p_status, last_error = left(p_error, 300),
           status = CASE WHEN d.attempts >= p_max_attempts THEN 'dead' ELSE 'queued' END,
           next_attempt_at = p_now + make_interval(secs => least(60 * power(5, greatest(d.attempts - 1, 0)), 21600))
     WHERE id = d.id;
    UPDATE webhook_endpoints SET consecutive_failures = consecutive_failures + 1, failing_since = COALESCE(failing_since, p_now)
     WHERE id = d.endpoint_id RETURNING * INTO e;
    IF e.consecutive_failures >= p_disable_after AND p_now - e.failing_since >= p_min_window THEN
      UPDATE webhook_endpoints SET active = false, disabled_reason = 'too_many_failures' WHERE id = d.endpoint_id AND active;
    END IF;
  END IF;
END $$;
REVOKE ALL ON FUNCTION webhook_record_result(uuid, boolean, integer, text, timestamptz, integer, integer, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION webhook_record_result(uuid, boolean, integer, text, timestamptz, integer, integer, interval) TO leaveby_app;
