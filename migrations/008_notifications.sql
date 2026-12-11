-- 008_notifications.sql — Phase 4b: notifications + narrow cross-user lookups for the trusted 'system' context. Additive.
--
-- Notifications are PERSONAL: an employee reads only their own. Company admins/super admins have NO policy on this table.
-- Fan-out ("who uses this line?") needs a cross-user lookup, so instead of letting the system context read personal tables
-- it calls tiny SECURITY DEFINER functions that return only the few columns required.

CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organisation_id uuid REFERENCES organisations(id) ON DELETE SET NULL,
  kind            text NOT NULL CHECK (kind IN ('incident','briefing','departure_update','leave_reminder','announcement')),
  channel         text NOT NULL CHECK (channel IN ('inapp','email','whatsapp')),
  title           text NOT NULL CHECK (length(title) <= 200),
  body            text NOT NULL CHECK (length(body) <= 2000),
  dedupe_key      text NOT NULL,
  meta            jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','skipped')),
  error           text,
  attempts        integer NOT NULL DEFAULT 0,
  announcement_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  read_at         timestamptz,
  UNIQUE (user_id, channel, dedupe_key)               -- the same event can never notify the same person twice on a channel
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_queue_idx ON notifications (status, channel) WHERE status = 'queued';
CREATE INDEX notifications_announcement_idx ON notifications (announcement_id) WHERE announcement_id IS NOT NULL;

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY notifications_owner_select ON notifications FOR SELECT USING (user_id = app_current_user() OR app_org_role() = 'system');
CREATE POLICY notifications_insert ON notifications FOR INSERT WITH CHECK (user_id = app_current_user() OR app_org_role() = 'system');
CREATE POLICY notifications_update ON notifications FOR UPDATE USING (user_id = app_current_user() OR app_org_role() = 'system')
  WITH CHECK (user_id = app_current_user() OR app_org_role() = 'system');
GRANT SELECT, INSERT, UPDATE ON notifications TO leaveby_app;          -- never DELETE here; retention is a separate, reviewed job

-- ---------------------------------------------------------------------------
-- Narrow system-only lookups (all raise 'forbidden' unless app.org_role = 'system')
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION system_guard() RETURNS void LANGUAGE plpgsql STABLE AS $$
BEGIN IF app_org_role() IS DISTINCT FROM 'system' THEN RAISE EXCEPTION 'forbidden'; END IF; END $$;

-- Who uses this line and wants to hear about it? Returns scheduling + channel flags only (no addresses, no routes).
CREATE OR REPLACE FUNCTION notify_users_on_line(p_provider text, p_line text)
RETURNS TABLE (user_id uuid, channel_inapp boolean, channel_email boolean, channel_whatsapp boolean, working_days smallint[], timezone text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  RETURN QUERY
    SELECT l.user_id,
           COALESCE(n.channel_inapp, true), COALESCE(n.channel_email, true),
           COALESCE(n.channel_whatsapp, false) AND n.whatsapp_consent_at IS NOT NULL AND n.whatsapp_number IS NOT NULL,
           p.working_days, p.timezone
      FROM commute_lines l
      JOIN commute_profiles p ON p.user_id = l.user_id AND p.onboarding_completed_at IS NOT NULL
      JOIN users u ON u.id = l.user_id AND u.status = 'active'
      LEFT JOIN notification_preferences n ON n.user_id = l.user_id
     WHERE l.provider = p_provider AND l.line_id = p_line;
END $$;

-- Users who could receive a morning briefing / leave reminder: onboarding done, arrival time set.
CREATE OR REPLACE FUNCTION notify_briefing_candidates()
RETURNS TABLE (user_id uuid, channel_inapp boolean, channel_email boolean, channel_whatsapp boolean, working_days smallint[], timezone text, arrival_time time)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  RETURN QUERY
    SELECT p.user_id, COALESCE(n.channel_inapp, true), COALESCE(n.channel_email, true),
           COALESCE(n.channel_whatsapp, false) AND n.whatsapp_consent_at IS NOT NULL AND n.whatsapp_number IS NOT NULL,
           p.working_days, p.timezone, p.arrival_time
      FROM commute_profiles p
      JOIN users u ON u.id = p.user_id AND u.status = 'active'
      LEFT JOIN notification_preferences n ON n.user_id = p.user_id
     WHERE p.onboarding_completed_at IS NOT NULL AND p.arrival_time IS NOT NULL;
END $$;

-- Where to send an email. Only the system context may ask, one user at a time.
CREATE OR REPLACE FUNCTION system_user_contact(p_user uuid)
RETURNS TABLE (email text, full_name text, whatsapp_number text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  RETURN QUERY
    SELECT u.email, u.full_name, CASE WHEN n.channel_whatsapp AND n.whatsapp_consent_at IS NOT NULL THEN n.whatsapp_number END
      FROM users u LEFT JOIN notification_preferences n ON n.user_id = u.id
     WHERE u.id = p_user AND u.status = 'active';
END $$;

REVOKE ALL ON FUNCTION system_guard(), notify_users_on_line(text,text), notify_briefing_candidates(), system_user_contact(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION system_guard(), notify_users_on_line(text,text), notify_briefing_candidates(), system_user_contact(uuid) TO leaveby_app;
