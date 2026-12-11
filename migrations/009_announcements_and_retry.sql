-- 009_announcements_and_retry.sql — Phase 4c. Additive.

-- Retry spacing for queued deliveries.
ALTER TABLE notifications ADD COLUMN last_attempt_at timestamptz;

-- Office-wide announcements (company admin -> opted-in employees). Org-owned; admins only.
-- The table stores aggregate delivery counts, NEVER recipient identities (those live in each person's own notifications).
CREATE TABLE announcements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  line_provider   text,
  line_id         text,                      -- NULL = office-wide; otherwise only people who use that line (k-anonymity enforced in code)
  fingerprint     text NOT NULL,             -- sha256(org|title|body|line|local day): blocks accidental double-sends
  audience_size   integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, fingerprint)
);
CREATE INDEX announcements_org_idx ON announcements (organisation_id, created_at DESC);
ALTER TABLE announcements ENABLE ROW LEVEL SECURITY;
CREATE POLICY announcements_admin ON announcements FOR ALL
  USING (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system'))
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system'));
GRANT SELECT, INSERT ON announcements TO leaveby_app;                   -- immutable once sent

-- Who should receive an announcement from this organisation? ACTIVE members who opted in to workplace alerts
-- (and, when a line is given, who use that line). Returns channel flags only — callers never see routes or addresses.
CREATE OR REPLACE FUNCTION announcement_audience(p_org uuid, p_provider text, p_line text)
RETURNS TABLE (user_id uuid, channel_inapp boolean, channel_email boolean, channel_whatsapp boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  IF p_org IS DISTINCT FROM app_current_org() THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY
    SELECT m.user_id, COALESCE(n.channel_inapp, true), COALESCE(n.channel_email, true),
           COALESCE(n.channel_whatsapp, false) AND n.whatsapp_consent_at IS NOT NULL AND n.whatsapp_number IS NOT NULL
      FROM memberships m
      JOIN users u ON u.id = m.user_id AND u.status = 'active'
      JOIN notification_preferences n ON n.user_id = m.user_id AND n.workplace_alerts
     WHERE m.organisation_id = p_org AND m.status = 'active'
       AND (p_line IS NULL OR EXISTS (SELECT 1 FROM commute_lines l WHERE l.user_id = m.user_id AND l.provider = p_provider AND l.line_id = p_line));
END $$;

-- How many active members use each line, AND are in this organisation — used only to enforce the minimum group size
-- before a line-targeted announcement. Returns a number, never identities.
CREATE OR REPLACE FUNCTION org_line_audience_count(p_org uuid, p_provider text, p_line text)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  PERFORM system_guard();
  IF p_org IS DISTINCT FROM app_current_org() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT count(*)::int INTO n
    FROM memberships m JOIN commute_lines l ON l.user_id = m.user_id AND l.provider = p_provider AND l.line_id = p_line
   WHERE m.organisation_id = p_org AND m.status = 'active';
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION announcement_audience(uuid,text,text), org_line_audience_count(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION announcement_audience(uuid,text,text), org_line_audience_count(uuid,text,text) TO leaveby_app;
