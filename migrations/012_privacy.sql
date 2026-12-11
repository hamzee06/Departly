-- 012_privacy.sql — Privacy leftovers: own-data export, account erasure, leaving an organisation, password change, retention.
-- Additive: new functions only. Every user-facing function acts ONLY on the caller's own account
-- (it refuses when p_user is not the verified current user). Retention is system-only.

-- ---------------------------------------------------------------------------
-- Re-authentication helpers (the app role can never SELECT password_hash directly)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION auth_get_own_password_hash(p_user uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE h text;
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT password_hash INTO h FROM users WHERE id = p_user AND status = 'active';
  RETURN h;
END $$;

-- Sets a new password, signs out every OTHER session, and burns any outstanding reset links.
CREATE OR REPLACE FUNCTION auth_change_password(p_user uuid, p_new_hash text, p_keep_session_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'forbidden'; END IF;
  UPDATE users SET password_hash = p_new_hash, updated_at = now() WHERE id = p_user AND status = 'active';
  DELETE FROM sessions WHERE user_id = p_user AND token_hash IS DISTINCT FROM p_keep_session_hash;
  UPDATE password_reset_tokens SET used_at = now() WHERE user_id = p_user AND used_at IS NULL;
END $$;

-- ---------------------------------------------------------------------------
-- Data export (UK GDPR access / portability): everything held about the caller, as JSON.
-- Never includes password hashes or session tokens. Includes the caller's own activity in audit logs.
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
-- Leave an organisation (employee self-service). Personal data is kept for the person; their organisation link is removed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION membership_leave(p_user uuid, p_org uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE m memberships%ROWTYPE; v_addr text;
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO m FROM memberships WHERE user_id = p_user AND organisation_id = p_org AND status IN ('active','suspended') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_a_member'; END IF;
  IF m.role = 'company_admin' AND m.status = 'active' AND NOT EXISTS (
       SELECT 1 FROM memberships WHERE organisation_id = p_org AND role = 'company_admin' AND status = 'active' AND id <> m.id)
  THEN RAISE EXCEPTION 'sole_admin'; END IF;

  UPDATE memberships SET status = 'removed' WHERE id = m.id;            -- frees the licence
  -- keep the commute working as an individual: the office address becomes their own work address, the link to the org's office is cut
  SELECT o.address INTO v_addr FROM commute_profiles p JOIN offices o ON o.id = p.office_id WHERE p.user_id = p_user AND p.organisation_id = p_org;
  UPDATE commute_profiles SET work_address = COALESCE(work_address, v_addr), office_id = NULL, organisation_id = NULL, updated_at = now()
   WHERE user_id = p_user AND organisation_id = p_org;
  INSERT INTO consents (user_id, organisation_id, kind, version) VALUES (p_user, p_org, 'org_membership_left', '2026-12');
  INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type, target_id)
  VALUES (p_org, p_user, 'member.left', 'membership', m.id::text);
END $$;

-- ---------------------------------------------------------------------------
-- Erase the account (UK GDPR erasure). Deletes the person and everything keyed to them; org-owned records that merely mention
-- them are anonymised; audit rows keep the event with NO actor. Refuses for the sole admin of an organisation and for platform admins.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION account_delete(p_user uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE u users%ROWTYPE; rec record;
BEGIN
  IF p_user IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO u FROM users WHERE id = p_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found'; END IF;
  IF u.platform_role IS NOT NULL THEN RAISE EXCEPTION 'platform_admin'; END IF;
  IF EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p_user AND m.role = 'company_admin' AND m.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.organisation_id = m.organisation_id AND o.role = 'company_admin' AND o.status = 'active' AND o.user_id <> p_user))
  THEN RAISE EXCEPTION 'sole_admin'; END IF;

  -- organisation-owned records that reference the person: anonymise (the organisation keeps its own history, not the identity)
  UPDATE invitations SET invited_by = NULL WHERE invited_by = p_user;
  UPDATE invitations SET email = 'erased-' || id::text || '@invalid.example' WHERE lower(email) = lower(u.email);
  FOR rec IN SELECT DISTINCT organisation_id FROM memberships WHERE user_id = p_user LOOP
    INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type) VALUES (rec.organisation_id, NULL, 'member.account_erased', 'membership');
  END LOOP;
  INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type) VALUES (NULL, NULL, 'account.erased', 'user');

  DELETE FROM users WHERE id = p_user;   -- cascades: sessions, reset tokens, memberships (+licences), commute data, preferences, consents, notifications; audit actor -> NULL
END $$;

-- ---------------------------------------------------------------------------
-- Retention (system only): purge operational data past its documented retention. Financial records and audit logs are NOT touched.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION retention_purge(p_now timestamptz, p_notification_days integer, p_poll_run_days integer, p_incident_days integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE n_notif int; n_sess int; n_reset int; n_runs int; n_inc int; n_events int;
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
  RETURN jsonb_build_object('notifications', n_notif, 'sessions', n_sess, 'resetTokens', n_reset, 'pollRuns', n_runs, 'incidents', n_inc, 'billingEvents', n_events);
END $$;

REVOKE ALL ON FUNCTION auth_get_own_password_hash(uuid), auth_change_password(uuid,text,text), account_export(uuid), membership_leave(uuid,uuid),
  account_delete(uuid), retention_purge(timestamptz,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_get_own_password_hash(uuid), auth_change_password(uuid,text,text), account_export(uuid), membership_leave(uuid,uuid),
  account_delete(uuid), retention_purge(timestamptz,integer,integer,integer) TO leaveby_app;
