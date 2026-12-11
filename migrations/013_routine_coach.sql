-- 013_routine_coach.sql — Phase 5: morning routine coach. Additive (new tables/functions); two functions are replaced
-- (account_export, retention_purge) to include the new personal data; one CHECK constraint is widened.
--
-- ALL routine data is PERSONAL and owner-only: there is no admin or platform-admin policy on any of these tables.
-- Routine data is covered by: account export, account erasure (ON DELETE CASCADE), and retention.

-- ---------------------------------------------------------------------------
-- Templates (public, read-only starting points)
-- ---------------------------------------------------------------------------
CREATE TABLE routine_templates (
  key         text PRIMARY KEY,
  name        text NOT NULL,
  description text NOT NULL,
  tasks       jsonb NOT NULL CHECK (jsonb_typeof(tasks) = 'array'),   -- [{name, minutes, optional, essential}]
  sort_order  integer NOT NULL DEFAULT 0
);
INSERT INTO routine_templates (key, name, description, tasks, sort_order) VALUES
 ('quick', 'Quick start', 'The essentials, for mornings when you are short of time.',
  '[{"name":"Get up and freshen up","minutes":5,"optional":false,"essential":false},
    {"name":"Get dressed","minutes":8,"optional":false,"essential":false},
    {"name":"Check keys, phone and wallet","minutes":2,"optional":false,"essential":true},
    {"name":"Lock up and leave","minutes":2,"optional":false,"essential":true}]', 1),
 ('standard', 'Standard morning', 'A typical routine with breakfast and time to pack.',
  '[{"name":"Get up and stretch","minutes":5,"optional":false,"essential":false},
    {"name":"Shower","minutes":10,"optional":false,"essential":false},
    {"name":"Brush teeth","minutes":3,"optional":false,"essential":false},
    {"name":"Get dressed","minutes":10,"optional":false,"essential":false},
    {"name":"Eat breakfast","minutes":15,"optional":true,"essential":false},
    {"name":"Pack bag","minutes":5,"optional":false,"essential":false},
    {"name":"Turn off hob and appliances","minutes":2,"optional":false,"essential":true},
    {"name":"Check keys, phone and wallet","minutes":2,"optional":false,"essential":true}]', 2),
 ('family', 'Family morning', 'For mornings that include getting other people ready.',
  '[{"name":"Get up","minutes":5,"optional":false,"essential":false},
    {"name":"Shower and get dressed","minutes":20,"optional":false,"essential":false},
    {"name":"Get the children ready","minutes":20,"optional":false,"essential":true},
    {"name":"Eat breakfast","minutes":15,"optional":true,"essential":false},
    {"name":"Make lunches","minutes":10,"optional":true,"essential":false},
    {"name":"Pack bags","minutes":5,"optional":false,"essential":false},
    {"name":"Turn off hob and appliances","minutes":2,"optional":false,"essential":true},
    {"name":"Check keys, phone and wallet","minutes":3,"optional":false,"essential":true}]', 3);
ALTER TABLE routine_templates ENABLE ROW LEVEL SECURITY;
CREATE POLICY routine_templates_read ON routine_templates FOR SELECT USING (true);
GRANT SELECT ON routine_templates TO leaveby_app;

-- ---------------------------------------------------------------------------
-- The person's routine
-- ---------------------------------------------------------------------------
CREATE TABLE routines (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,   -- one routine per person
  name       text NOT NULL DEFAULT 'My morning' CHECK (length(name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE routine_tasks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  routine_id  uuid NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  position    integer NOT NULL CHECK (position >= 0),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  minutes     integer NOT NULL CHECK (minutes BETWEEN 1 AND 180),
  is_optional boolean NOT NULL DEFAULT false,      -- may be proposed for skipping/postponing when running late
  is_essential boolean NOT NULL DEFAULT false,     -- safety/must-do: never proposed for skipping
  reminder    boolean NOT NULL DEFAULT false,      -- gentle in-app "time is up" alert (with vibration where the device supports it)
  notes       text CHECK (notes IS NULL OR length(notes) <= 500),
  suggestion_dismissed_minutes integer,            -- a learned duration the person said no to (not re-suggested)
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT (is_optional AND is_essential)),
  UNIQUE (routine_id, position) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX routine_tasks_routine_idx ON routine_tasks (routine_id, position);

CREATE TABLE routine_settings (
  user_id               uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  learning_enabled      boolean NOT NULL DEFAULT false,     -- learn real durations from my history (needs consent)
  learning_consent_at   timestamptz,
  nightbefore_enabled   boolean NOT NULL DEFAULT false,
  nightbefore_time      time NOT NULL DEFAULT '20:30',
  nightbefore_items     text[] NOT NULL DEFAULT '{}',
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- One session per person per local day
CREATE TABLE routine_sessions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  routine_id           uuid REFERENCES routines(id) ON DELETE SET NULL,
  local_date           date NOT NULL,
  status               text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','ready','completed','abandoned')),
  started_at           timestamptz,
  ready_at             timestamptz,               -- all tasks finished/skipped
  left_at              timestamptz,               -- person pressed "I'm leaving"
  recommended_leave_at timestamptz,               -- latest recommended departure computed for the day
  arrive_by            timestamptz,
  journey_minutes      integer,
  journey_basis        text,                      -- live_journey | baseline_estimate | insufficient_data
  estimated_arrival_at timestamptz,               -- an ESTIMATE made when leaving; never presented as verified
  arrival_status       text,
  left_on_time         boolean,
  reported_arrival_at  timestamptz,               -- SELF-REPORTED by the person (not verified attendance)
  reported_on_time     boolean,
  corrected_at         timestamptz,               -- the person corrected this record
  notes                text CHECK (notes IS NULL OR length(notes) <= 500),
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, local_date)
);
CREATE INDEX routine_sessions_user_idx ON routine_sessions (user_id, local_date DESC);

-- A session's tasks are SNAPSHOTS of the routine at the start of the day, so editing the routine never disturbs a morning in progress.
CREATE TABLE routine_task_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id     uuid NOT NULL REFERENCES routine_sessions(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id        uuid REFERENCES routine_tasks(id) ON DELETE SET NULL,
  position       integer NOT NULL,
  name           text NOT NULL,
  planned_minutes integer NOT NULL,
  extra_minutes  integer NOT NULL DEFAULT 0 CHECK (extra_minutes BETWEEN 0 AND 120),
  is_optional    boolean NOT NULL DEFAULT false,
  is_essential   boolean NOT NULL DEFAULT false,
  reminder       boolean NOT NULL DEFAULT false,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','done','skipped')),
  skipped_by     text CHECK (skipped_by IS NULL OR skipped_by IN ('user','recovery')),
  started_at     timestamptz,
  finished_at    timestamptz,
  paused_at      timestamptz,
  paused_seconds integer NOT NULL DEFAULT 0,
  actual_seconds integer,                        -- set when done: finish - start - paused
  UNIQUE (session_id, position)
);
CREATE INDEX routine_task_runs_task_idx ON routine_task_runs (user_id, task_id, finished_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['routines','routine_tasks','routine_settings','routine_sessions','routine_task_runs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user())', t || '_owner', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO leaveby_app', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Plan entitlement for employees. The subscriptions table is admin-only, so this narrow function answers ONE question
-- for the caller: "does my situation include the morning coach?" Individuals (no organisation) are allowed: B2C billing is not built yet.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION coach_enabled_for(p_user uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() AND app_org_role() IS DISTINCT FROM 'system' THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p_user AND m.status = 'active') THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM memberships m
      JOIN organisations o ON o.id = m.organisation_id AND o.status = 'active'
      JOIN subscriptions s ON s.organisation_id = m.organisation_id
      JOIN subscription_plans p ON p.id = s.plan_id
     WHERE m.user_id = p_user AND m.status = 'active'
       AND s.status IN ('trial','active','past_due','cancelled')
       AND (s.status <> 'trial' OR s.trial_ends_at > now())
       AND (s.status <> 'cancelled' OR s.current_period_end > now())
       AND COALESCE((p.features ->> 'morning_coach')::boolean, false));
END $$;

-- People the worker may send coach notifications to (system only): coach included in their plan, routine with tasks, commute set up.
CREATE OR REPLACE FUNCTION coach_notify_candidates()
RETURNS TABLE (user_id uuid, channel_inapp boolean, channel_email boolean, channel_whatsapp boolean, working_days smallint[], timezone text,
               arrival_time time, nightbefore_enabled boolean, nightbefore_time time, nightbefore_items text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  RETURN QUERY
    SELECT p.user_id, COALESCE(n.channel_inapp, true), COALESCE(n.channel_email, true),
           COALESCE(n.channel_whatsapp, false) AND n.whatsapp_consent_at IS NOT NULL AND n.whatsapp_number IS NOT NULL,
           p.working_days, p.timezone, p.arrival_time,
           COALESCE(rs.nightbefore_enabled, false), COALESCE(rs.nightbefore_time, '20:30'::time), COALESCE(rs.nightbefore_items, '{}')
      FROM commute_profiles p
      JOIN users u ON u.id = p.user_id AND u.status = 'active'
      JOIN routines r ON r.user_id = p.user_id AND EXISTS (SELECT 1 FROM routine_tasks t WHERE t.routine_id = r.id)
      LEFT JOIN notification_preferences n ON n.user_id = p.user_id
      LEFT JOIN routine_settings rs ON rs.user_id = p.user_id
     WHERE p.onboarding_completed_at IS NOT NULL AND p.arrival_time IS NOT NULL
       AND (NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p.user_id AND m.status = 'active')
            OR EXISTS (SELECT 1 FROM memberships m
                         JOIN organisations o ON o.id = m.organisation_id AND o.status = 'active'
                         JOIN subscriptions s ON s.organisation_id = m.organisation_id
                         JOIN subscription_plans pl ON pl.id = s.plan_id
                        WHERE m.user_id = p.user_id AND m.status = 'active' AND s.status IN ('trial','active','past_due','cancelled')
                          AND (s.status <> 'trial' OR s.trial_ends_at > now()) AND (s.status <> 'cancelled' OR s.current_period_end > now())
                          AND COALESCE((pl.features ->> 'morning_coach')::boolean, false)));
END $$;

REVOKE ALL ON FUNCTION coach_enabled_for(uuid), coach_notify_candidates() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION coach_enabled_for(uuid), coach_notify_candidates() TO leaveby_app;

-- Coach notification kinds
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
  CHECK (kind IN ('incident','briefing','departure_update','leave_reminder','announcement','routine_start','routine_update','night_before','weekly_report'));

-- ---------------------------------------------------------------------------
-- Account export: now includes the routine data
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION account_export(p_user uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE result jsonb;
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT jsonb_build_object(
    'generatedAt', now(),
    'about', 'Everything LeaveBy holds about you. Passwords and session tokens are never included.',
    'account', (SELECT jsonb_build_object('email', u.email, 'fullName', u.full_name, 'createdAt', u.created_at, 'emailVerifiedAt', u.email_verified_at, 'platformRole', u.platform_role)
                  FROM users u WHERE u.id = p_user),
    'organisationMemberships', COALESCE((SELECT jsonb_agg(jsonb_build_object('organisation', o.name, 'role', m.role, 'status', m.status,
                    'department', d.name, 'joinedAt', m.created_at) ORDER BY m.created_at)
                  FROM memberships m JOIN organisations o ON o.id = m.organisation_id LEFT JOIN departments d ON d.id = m.department_id
                 WHERE m.user_id = p_user), '[]'),
    'commuteProfile', (SELECT to_jsonb(p) - 'user_id' - 'organisation_id' - 'office_id' FROM commute_profiles p WHERE p.user_id = p_user),
    'commuteLines', COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', l.provider, 'lineId', l.line_id) ORDER BY l.line_id) FROM commute_lines l WHERE l.user_id = p_user), '[]'),
    'notificationPreferences', (SELECT to_jsonb(n) - 'user_id' FROM notification_preferences n WHERE n.user_id = p_user),
    'morningRoutine', (SELECT jsonb_build_object('name', r.name,
                    'tasks', COALESCE((SELECT jsonb_agg(jsonb_build_object('position', t.position, 'name', t.name, 'minutes', t.minutes, 'optional', t.is_optional,
                              'essential', t.is_essential, 'reminder', t.reminder, 'notes', t.notes) ORDER BY t.position) FROM routine_tasks t WHERE t.routine_id = r.id), '[]'))
                  FROM routines r WHERE r.user_id = p_user),
    'routineSettings', (SELECT to_jsonb(s) - 'user_id' FROM routine_settings s WHERE s.user_id = p_user),
    'routineHistory', COALESCE((SELECT jsonb_agg(x ORDER BY x->>'date' DESC) FROM (
                    SELECT jsonb_build_object('date', rs.local_date, 'status', rs.status, 'startedAt', rs.started_at, 'readyAt', rs.ready_at, 'leftAt', rs.left_at,
                             'recommendedLeaveAt', rs.recommended_leave_at, 'arriveBy', rs.arrive_by, 'estimatedArrivalAt', rs.estimated_arrival_at,
                             'arrivalStatus', rs.arrival_status, 'leftOnTime', rs.left_on_time, 'selfReportedArrivalAt', rs.reported_arrival_at,
                             'selfReportedOnTime', rs.reported_on_time, 'notes', rs.notes,
                             'tasks', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', tr.name, 'plannedMinutes', tr.planned_minutes, 'extraMinutes', tr.extra_minutes,
                                       'status', tr.status, 'actualSeconds', tr.actual_seconds) ORDER BY tr.position) FROM routine_task_runs tr WHERE tr.session_id = rs.id), '[]')) AS x
                      FROM routine_sessions rs WHERE rs.user_id = p_user ORDER BY rs.local_date DESC LIMIT 500) q), '[]'),
    'consents', COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', c.kind, 'version', c.version, 'at', c.accepted_at,
                    'organisation', o.name) ORDER BY c.accepted_at)
                  FROM consents c LEFT JOIN organisations o ON o.id = c.organisation_id WHERE c.user_id = p_user), '[]'),
    'notifications', COALESCE((SELECT jsonb_agg(x ORDER BY x->>'createdAt' DESC) FROM (
                    SELECT jsonb_build_object('kind', n.kind, 'channel', n.channel, 'title', n.title, 'body', n.body, 'status', n.status,
                           'createdAt', n.created_at, 'sentAt', n.sent_at, 'readAt', n.read_at) AS x
                      FROM notifications n WHERE n.user_id = p_user ORDER BY n.created_at DESC LIMIT 2000) q), '[]'),
    'activityYouPerformed', COALESCE((SELECT jsonb_agg(x ORDER BY x->>'at' DESC) FROM (
                    SELECT jsonb_build_object('action', a.action, 'at', a.created_at, 'organisation', o.name, 'targetType', a.target_type) AS x
                      FROM audit_logs a LEFT JOIN organisations o ON o.id = a.organisation_id
                     WHERE a.actor_user_id = p_user ORDER BY a.created_at DESC LIMIT 2000) q), '[]'),
    'signedInSessions', COALESCE((SELECT jsonb_agg(jsonb_build_object('startedAt', s.created_at, 'expiresAt', s.expires_at, 'userAgent', s.user_agent, 'ip', host(s.ip))
                    ORDER BY s.created_at DESC) FROM sessions s WHERE s.user_id = p_user), '[]')
  ) INTO result;
  RETURN result;
END $$;

-- ---------------------------------------------------------------------------
-- Retention: routine history older than 400 days is purged (same signature as before).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION retention_purge(p_now timestamptz, p_notification_days integer, p_poll_run_days integer, p_incident_days integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE n_notif int; n_sess int; n_reset int; n_runs int; n_inc int; n_events int; n_routine int;
BEGIN
  PERFORM system_guard();
  DELETE FROM notifications WHERE status <> 'queued' AND created_at < p_now - make_interval(days => p_notification_days);
  GET DIAGNOSTICS n_notif = ROW_COUNT;
  DELETE FROM sessions WHERE expires_at < p_now - interval '1 day';
  GET DIAGNOSTICS n_sess = ROW_COUNT;
  DELETE FROM password_reset_tokens WHERE (used_at IS NOT NULL OR expires_at < p_now) AND created_at < p_now - interval '7 days';
  GET DIAGNOSTICS n_reset = ROW_COUNT;
  DELETE FROM transport_poll_runs WHERE finished_at < p_now - make_interval(days => p_poll_run_days);
  GET DIAGNOSTICS n_runs = ROW_COUNT;
  DELETE FROM transport_incidents WHERE resolved_at IS NOT NULL AND resolved_at < p_now - make_interval(days => p_incident_days);
  GET DIAGNOSTICS n_inc = ROW_COUNT;
  DELETE FROM billing_events WHERE processed_at IS NOT NULL AND received_at < p_now - interval '400 days';
  GET DIAGNOSTICS n_events = ROW_COUNT;
  DELETE FROM routine_sessions WHERE local_date < (p_now - interval '400 days')::date;   -- cascades to task runs
  GET DIAGNOSTICS n_routine = ROW_COUNT;
  RETURN jsonb_build_object('notifications', n_notif, 'sessions', n_sess, 'resetTokens', n_reset, 'pollRuns', n_runs, 'incidents', n_inc, 'billingEvents', n_events, 'routineSessions', n_routine);
END $$;
