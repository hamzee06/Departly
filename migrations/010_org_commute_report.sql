-- 010_org_commute_report.sql — Phase 4d. Additive: one SECURITY DEFINER function.
--
-- Privacy-first employer reporting. Company admins have NO access to personal commute tables; this function is the ONLY door,
-- and it returns aggregate NUMBERS ONLY:
--   * never a user id, address, route, journey time of one person, or notification text
--   * every count is suppressed (NULL) below the minimum group size k (the DB enforces k >= 5 regardless of the caller)
--   * no cohort totals are returned next to per-line counts, and percentages are rounded, so a hidden small group cannot be recovered by subtraction
--   * "exposure" is ESTIMATED from public incident data and the lines people chose; it is never lateness or attendance
-- Callable only for the caller's own active organisation as a verified company admin.

CREATE OR REPLACE FUNCTION kanon(p_count bigint, p_k integer) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN p_count >= p_k THEN to_jsonb(p_count) ELSE 'null'::jsonb END $$;

CREATE OR REPLACE FUNCTION org_commute_report(p_org uuid, p_k integer, p_weeks integer, p_provider text, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  k integer := GREATEST(COALESCE(p_k, 5), 5);                       -- floor enforced here, not just in the app
  weeks integer := LEAST(GREATEST(COALESCE(p_weeks, 8), 1), 26);
  period_start timestamptz := p_now - make_interval(days => weeks * 7);
  alertable text[] := ARRAY['severe','suspended','part_suspended','closed','part_closed','reduced','diverted'];
  v_configured bigint; v_with_lines bigint; v_optin bigint; v_affected_now bigint;
  r_lines jsonb; r_weekly jsonb; r_worst jsonb; r_hours jsonb; r_dur jsonb; r_arr jsonb; r_engage jsonb;
  v_sent bigint; v_read bigint; v_recipients bigint;
  v_qual text[];
BEGIN
  IF app_org_role() IS DISTINCT FROM 'company_admin' OR p_org IS DISTINCT FROM app_current_org() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships WHERE organisation_id = p_org AND user_id = app_current_user() AND role = 'company_admin' AND status = 'active') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  SELECT count(*) INTO v_configured FROM memberships m
    JOIN commute_profiles p ON p.user_id = m.user_id AND p.onboarding_completed_at IS NOT NULL
   WHERE m.organisation_id = p_org AND m.status = 'active';

  SELECT count(DISTINCT m.user_id) INTO v_with_lines FROM memberships m
    JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider
   WHERE m.organisation_id = p_org AND m.status = 'active';

  SELECT count(*) INTO v_optin FROM memberships m
    JOIN notification_preferences n ON n.user_id = m.user_id AND n.workplace_alerts
   WHERE m.organisation_id = p_org AND m.status = 'active';

  -- lines used by at least k members of this organisation (smaller groups are omitted entirely, with no "other" row)
  SELECT COALESCE(array_agg(s.line_id), ARRAY[]::text[]) INTO v_qual FROM (
    SELECT l.line_id FROM memberships m
      JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider
     WHERE m.organisation_id = p_org AND m.status = 'active'
     GROUP BY l.line_id HAVING count(DISTINCT m.user_id) >= k) s;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('lineId', q.line_id, 'name', COALESCE(t.name, q.line_id), 'commuters', q.users) ORDER BY q.users DESC, t.name), '[]')
    INTO r_lines FROM (
      SELECT l.line_id, count(DISTINCT m.user_id) AS users FROM memberships m
        JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider
       WHERE m.organisation_id = p_org AND m.status = 'active' AND l.line_id = ANY(v_qual)
       GROUP BY l.line_id) q
    LEFT JOIN transport_lines t ON t.provider = p_provider AND t.line_id = q.line_id;

  -- commuters whose chosen lines have a serious open incident right now (estimated exposure, not lateness)
  SELECT count(DISTINCT m.user_id) INTO v_affected_now FROM memberships m
    JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider
    JOIN transport_incidents i ON i.provider = l.provider AND i.line_id = l.line_id AND i.resolved_at IS NULL AND i.category = ANY(alertable)
   WHERE m.organisation_id = p_org AND m.status = 'active';

  -- weekly exposure: members whose lines had a serious incident overlapping that week
  SELECT COALESCE(jsonb_agg(jsonb_build_object('weekStart', w.ws::date, 'exposed', kanon(w.n, k)) ORDER BY w.ws), '[]') INTO r_weekly
    FROM (
      SELECT s.ws, (
        SELECT count(DISTINCT m.user_id) FROM memberships m
          JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider
          JOIN transport_incidents i ON i.provider = l.provider AND i.line_id = l.line_id AND i.category = ANY(alertable)
               AND i.first_seen_at < s.ws + interval '7 days' AND COALESCE(i.resolved_at, p_now) >= s.ws
         WHERE m.organisation_id = p_org AND m.status = 'active') AS n
      FROM (SELECT date_trunc('week', p_now) - make_interval(days => 7 * g) AS ws FROM generate_series(0, weeks - 1) g) s
    ) w;

  -- most affected lines: only lines used by >= k members (incident data itself is public)
  SELECT COALESCE(jsonb_agg(x ORDER BY (x->>'incidents')::int DESC), '[]') INTO r_worst FROM (
    SELECT jsonb_build_object('lineId', q.line_id, 'name', COALESCE(t.name, q.line_id), 'incidents', count(i.id),
             'hoursAffected', round((sum(extract(epoch FROM (COALESCE(i.resolved_at, p_now) - GREATEST(i.first_seen_at, period_start))) / 3600))::numeric, 1)) AS x
      FROM unnest(v_qual) AS q(line_id)
      JOIN transport_incidents i ON i.provider = p_provider AND i.line_id = q.line_id AND i.category = ANY(alertable)
           AND COALESCE(i.resolved_at, p_now) >= period_start
      LEFT JOIN transport_lines t ON t.provider = p_provider AND t.line_id = q.line_id
     GROUP BY q.line_id, t.name ORDER BY count(i.id) DESC LIMIT 10
  ) z;

  -- when disruptions tend to start (London time), on those same k-qualified lines
  SELECT COALESCE(jsonb_object_agg(b.bucket, b.n), '{}') INTO r_hours FROM (
    SELECT CASE WHEN h >= 6 AND h < 10 THEN 'morning_6_10' WHEN h >= 10 AND h < 16 THEN 'midday_10_16' WHEN h >= 16 AND h < 20 THEN 'evening_16_20' ELSE 'other' END AS bucket, count(*) AS n
      FROM (SELECT extract(hour FROM i.first_seen_at AT TIME ZONE 'Europe/London')::int AS h
              FROM transport_incidents i
             WHERE i.provider = p_provider AND i.line_id = ANY(v_qual) AND i.category = ANY(alertable) AND i.first_seen_at >= period_start) s
     GROUP BY 1) b;

  -- typical journey length (as entered by employees) in coarse bands; bands under k are suppressed
  SELECT COALESCE(jsonb_object_agg(b.band, kanon(b.n, k)), '{}') INTO r_dur FROM (
    SELECT CASE WHEN p.typical_journey_minutes < 30 THEN 'under_30' WHEN p.typical_journey_minutes < 45 THEN '30_44' WHEN p.typical_journey_minutes < 60 THEN '45_59'
                WHEN p.typical_journey_minutes < 90 THEN '60_89' ELSE '90_plus' END AS band, count(*) AS n
      FROM memberships m JOIN commute_profiles p ON p.user_id = m.user_id AND p.typical_journey_minutes IS NOT NULL
     WHERE m.organisation_id = p_org AND m.status = 'active' GROUP BY 1) b;

  -- required arrival times in coarse bands
  SELECT COALESCE(jsonb_object_agg(b.band, kanon(b.n, k)), '{}') INTO r_arr FROM (
    SELECT CASE WHEN p.arrival_time < '08:00' THEN 'before_8' WHEN p.arrival_time < '09:00' THEN '8_to_9' WHEN p.arrival_time < '10:00' THEN '9_to_10' ELSE '10_or_later' END AS band, count(*) AS n
      FROM memberships m JOIN commute_profiles p ON p.user_id = m.user_id AND p.arrival_time IS NOT NULL AND p.onboarding_completed_at IS NOT NULL
     WHERE m.organisation_id = p_org AND m.status = 'active' GROUP BY 1) b;

  -- notification engagement: share of in-app notifications read, only if >= k distinct recipients
  SELECT count(*), count(*) FILTER (WHERE n.read_at IS NOT NULL), count(DISTINCT n.user_id) INTO v_sent, v_read, v_recipients
    FROM notifications n JOIN memberships m ON m.user_id = n.user_id AND m.organisation_id = p_org AND m.status = 'active'
   WHERE n.channel = 'inapp' AND n.created_at >= period_start;
  r_engage := CASE WHEN v_recipients >= k AND v_sent > 0
    THEN jsonb_build_object('inAppSent', v_sent, 'readRatePercent', round(100.0 * v_read / v_sent)) ELSE jsonb_build_object('inAppSent', NULL, 'readRatePercent', NULL) END;

  RETURN jsonb_build_object(
    'k', k, 'weeks', weeks, 'generatedAt', p_now, 'provider', p_provider,
    'configuredCommuters', kanon(v_configured, k),
    'workplaceAlertOptIns', kanon(v_optin, k),
    'linesInUse', r_lines,
    -- Only a PERCENTAGE rounded to the nearest 5, and only when the cohort is >= k. We deliberately do not return the cohort size or the
    -- affected head-count: together with per-line counts they would let a reader subtract their way to a hidden small group.
    'affectedNow', CASE WHEN v_with_lines < k THEN NULL
                        WHEN v_affected_now = 0 THEN jsonb_build_object('percent', 0)
                        WHEN v_affected_now < k THEN NULL                                  -- a small non-zero group would single people out
                        ELSE jsonb_build_object('percent', (round(100.0 * v_affected_now / v_with_lines / 5) * 5)::int) END,
    'weeklyExposure', CASE WHEN v_with_lines < k THEN '[]'::jsonb ELSE r_weekly END,
    'mostAffectedLines', r_worst,
    'disruptionStartPeriods', r_hours,
    'typicalJourneyBands', r_dur,
    'arrivalTimeBands', r_arr,
    'engagement', r_engage);
END $$;

REVOKE ALL ON FUNCTION org_commute_report(uuid,integer,integer,text,timestamptz), kanon(bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION org_commute_report(uuid,integer,integer,text,timestamptz), kanon(bigint,integer) TO leaveby_app;
