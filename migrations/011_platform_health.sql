-- 011_platform_health.sql — Phase 4e. Additive: one super-admin-only aggregate function.
-- Lets the platform admin see whether notifications are being delivered (COUNTS by channel/status only — never content or recipients).
CREATE OR REPLACE FUNCTION platform_notification_stats(p_since timestamptz)
RETURNS TABLE (channel text, status text, n bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT app_is_super_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY SELECT x.channel, x.status, count(*) FROM notifications x WHERE x.created_at >= p_since GROUP BY x.channel, x.status ORDER BY 1, 2;
END $$;
REVOKE ALL ON FUNCTION platform_notification_stats(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_notification_stats(timestamptz) TO leaveby_app;
