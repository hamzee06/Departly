-- 003_company_management.sql
-- Phase 2. Reviewed migration plan:
--   * Replaces some RLS POLICIES (no table data is dropped or rewritten).
--   * Adds columns (invitation delivery tracking) and new tables (commute_profiles, notification_preferences, consents).
--   * Removes FORCE ROW LEVEL SECURITY (RLS stays ENABLED). Reason: SECURITY DEFINER functions run as the table owner;
--     with FORCE they would be blocked by RLS whenever the owner is not a superuser (e.g. managed Postgres), which would
--     break login/invitations in production. The app role is never the owner, so it is always bound by RLS.
--
-- Role inside a tenant: app code verifies the caller's ACTIVE membership (resolveTenant) and sets app.org_role
-- (transaction-local). Admin-only data is protected by policies on that value, in addition to app-level RBAC.

CREATE OR REPLACE FUNCTION app_org_role() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.org_role', true), '') $$;
GRANT EXECUTE ON FUNCTION app_org_role() TO leaveby_app;

-- ---------------------------------------------------------------------------
-- 1. Owner must not be force-bound (see header). App role is unaffected.
-- ---------------------------------------------------------------------------
ALTER TABLE users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE password_reset_tokens NO FORCE ROW LEVEL SECURITY;
ALTER TABLE organisations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE offices NO FORCE ROW LEVEL SECURITY;
ALTER TABLE departments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE invitations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE subscriptions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE licences NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_logs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_plans NO FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_prices NO FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 2. Column-level protection on users: the app role can never SELECT password_hash.
-- ---------------------------------------------------------------------------
REVOKE SELECT, UPDATE ON users FROM leaveby_app;
GRANT SELECT (id, email, full_name, platform_role, status, email_verified_at, created_at, updated_at) ON users TO leaveby_app;
GRANT UPDATE (full_name, updated_at) ON users TO leaveby_app;

-- A company admin may see NAME / EMAIL / STATUS of people with an active or suspended membership in the active tenant.
-- (Columns exposed are limited by the grant above. No commute table is reachable through this.)
CREATE POLICY users_admin_view_members ON users FOR SELECT USING (
  app_org_role() = 'company_admin'
  AND EXISTS (SELECT 1 FROM memberships m
              WHERE m.user_id = users.id AND m.organisation_id = app_current_org() AND m.status IN ('active','suspended'))
);

-- ---------------------------------------------------------------------------
-- 3. Tighten tenant policies: admin-only where appropriate.
-- ---------------------------------------------------------------------------
-- memberships
DROP POLICY memberships_select ON memberships;
DROP POLICY memberships_insert ON memberships;
DROP POLICY memberships_update ON memberships;
DROP POLICY memberships_delete ON memberships;
CREATE POLICY memberships_select ON memberships FOR SELECT USING (
  user_id = app_current_user()
  OR (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  OR app_is_super_admin());
-- Insert: admins add members; or the founding admin of a brand-new org (no members yet) adds themselves.
CREATE POLICY memberships_insert ON memberships FOR INSERT WITH CHECK (
  organisation_id = app_current_org() AND (
    app_org_role() = 'company_admin'
    OR (user_id = app_current_user() AND role = 'company_admin'
        AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.organisation_id = memberships.organisation_id))));
CREATE POLICY memberships_update ON memberships FOR UPDATE
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
CREATE POLICY memberships_delete ON memberships FOR DELETE
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin');

-- organisations: only admins may update
DROP POLICY orgs_update ON organisations;
CREATE POLICY orgs_update ON organisations FOR UPDATE
  USING ((id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin())
  WITH CHECK ((id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin());

-- offices & departments: every member of the tenant may read (onboarding needs them); only admins write.
DROP POLICY offices_tenant ON offices;
DROP POLICY departments_tenant ON departments;
CREATE POLICY offices_read ON offices FOR SELECT USING (organisation_id = app_current_org());
CREATE POLICY offices_write ON offices FOR ALL
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
CREATE POLICY departments_read ON departments FOR SELECT USING (organisation_id = app_current_org());
CREATE POLICY departments_write ON departments FOR ALL
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');

-- invitations & licences: admin only
DROP POLICY invitations_tenant ON invitations;
DROP POLICY licences_tenant ON licences;
CREATE POLICY invitations_admin ON invitations FOR ALL
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
CREATE POLICY licences_admin ON licences FOR ALL
  USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');

-- subscriptions: tenant admin or super admin
DROP POLICY subs_select ON subscriptions;
DROP POLICY subs_insert ON subscriptions;
DROP POLICY subs_update ON subscriptions;
CREATE POLICY subs_select ON subscriptions FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin());
CREATE POLICY subs_insert ON subscriptions FOR INSERT WITH CHECK (
  (organisation_id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin());
CREATE POLICY subs_update ON subscriptions FOR UPDATE
  USING ((organisation_id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin())
  WITH CHECK ((organisation_id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin());

-- audit_logs: admins (own tenant) or super admin read; any tenant member may append events about their own tenant.
DROP POLICY audit_select ON audit_logs;
CREATE POLICY audit_select ON audit_logs FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() = 'company_admin') OR app_is_super_admin());

-- ---------------------------------------------------------------------------
-- 4. Never leave an organisation without an active admin.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION memberships_keep_an_admin() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.role = 'company_admin' AND OLD.status = 'active'
     AND (TG_OP = 'DELETE' OR NEW.role <> 'company_admin' OR NEW.status <> 'active')
     AND EXISTS (SELECT 1 FROM organisations WHERE id = OLD.organisation_id)      -- skip when the whole org is being deleted
     AND NOT EXISTS (SELECT 1 FROM memberships
                     WHERE organisation_id = OLD.organisation_id AND role = 'company_admin'
                       AND status = 'active' AND id <> OLD.id)
  THEN RAISE EXCEPTION 'last_admin'; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER memberships_keep_an_admin_trg BEFORE UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_keep_an_admin();

-- ---------------------------------------------------------------------------
-- 5. Invitation delivery tracking
-- ---------------------------------------------------------------------------
ALTER TABLE invitations
  ADD COLUMN send_status text NOT NULL DEFAULT 'pending' CHECK (send_status IN ('pending','sent','failed')),
  ADD COLUMN last_sent_at timestamptz,
  ADD COLUMN send_error text,
  ADD COLUMN resend_count integer NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- 6. Personal (owner-only) data. NO policy grants any admin access to these tables.
-- ---------------------------------------------------------------------------
CREATE TABLE commute_profiles (
  user_id          uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  organisation_id  uuid REFERENCES organisations(id) ON DELETE SET NULL,   -- context only; NOT used to grant access
  office_id        uuid REFERENCES offices(id) ON DELETE SET NULL,
  home_address     text,
  work_address     text,            -- used by individuals, or employees working from a non-listed location
  transport_modes  text[] NOT NULL DEFAULT '{}',
  working_days     smallint[] NOT NULL DEFAULT '{1,2,3,4,5}',
  arrival_time     time,
  max_walk_minutes smallint NOT NULL DEFAULT 15 CHECK (max_walk_minutes BETWEEN 0 AND 120),
  buffer_minutes   smallint NOT NULL DEFAULT 10 CHECK (buffer_minutes BETWEEN 0 AND 120),
  onboarding_step  smallint NOT NULL DEFAULT 1,
  onboarding_completed_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notification_preferences (
  user_id             uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  channel_inapp       boolean NOT NULL DEFAULT true,
  channel_email       boolean NOT NULL DEFAULT true,
  channel_whatsapp    boolean NOT NULL DEFAULT false,
  whatsapp_number     text,
  whatsapp_consent_at timestamptz,
  workplace_alerts    boolean NOT NULL DEFAULT false,    -- opt-in to office-wide disruption alerts
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE consents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organisation_id uuid REFERENCES organisations(id) ON DELETE SET NULL,
  kind            text NOT NULL,
  version         text NOT NULL,
  accepted_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_user_idx ON consents (user_id);

ALTER TABLE commute_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY commute_profiles_owner ON commute_profiles
  USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user());
CREATE POLICY notification_prefs_owner ON notification_preferences
  USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user());
CREATE POLICY consents_owner_select ON consents FOR SELECT USING (user_id = app_current_user());
CREATE POLICY consents_owner_insert ON consents FOR INSERT WITH CHECK (user_id = app_current_user());

GRANT SELECT, INSERT, UPDATE, DELETE ON commute_profiles, notification_preferences TO leaveby_app;
GRANT SELECT, INSERT ON consents TO leaveby_app;                       -- append-only evidence

-- Record the privacy-notice consent atomically with accepting an invitation.
CREATE OR REPLACE FUNCTION auth_accept_invitation(p_token_hash text, p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv invitations%ROWTYPE;
  v_email text; v_org_status text; v_limit integer; v_used integer; v_member uuid;
BEGIN
  IF p_user_id IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'invitation_invalid'; END IF;
  SELECT * INTO inv FROM invitations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR inv.status <> 'pending' OR inv.expires_at <= now() THEN RAISE EXCEPTION 'invitation_invalid'; END IF;
  SELECT email INTO v_email FROM users WHERE id = p_user_id AND status = 'active';
  IF v_email IS NULL OR lower(v_email) <> lower(inv.email) THEN RAISE EXCEPTION 'invitation_email_mismatch'; END IF;
  SELECT status INTO v_org_status FROM organisations WHERE id = inv.organisation_id;
  IF v_org_status <> 'active' THEN RAISE EXCEPTION 'organisation_inactive'; END IF;
  SELECT licence_limit INTO v_limit FROM subscriptions
   WHERE organisation_id = inv.organisation_id AND status IN ('trial','active','past_due');
  IF v_limit IS NULL THEN RAISE EXCEPTION 'no_active_subscription'; END IF;
  SELECT count(*) INTO v_used FROM memberships WHERE organisation_id = inv.organisation_id AND status = 'active';
  IF v_used >= v_limit AND NOT EXISTS (
       SELECT 1 FROM memberships WHERE organisation_id = inv.organisation_id AND user_id = p_user_id AND status = 'active')
  THEN RAISE EXCEPTION 'licence_limit_reached'; END IF;

  INSERT INTO memberships (organisation_id, user_id, role, department_id)
  VALUES (inv.organisation_id, p_user_id, inv.role, inv.department_id)
  ON CONFLICT (organisation_id, user_id) DO UPDATE SET status = 'active', role = EXCLUDED.role, department_id = EXCLUDED.department_id
  RETURNING id INTO v_member;

  UPDATE invitations SET status = 'accepted', accepted_at = now() WHERE id = inv.id;
  INSERT INTO consents (user_id, organisation_id, kind, version) VALUES (p_user_id, inv.organisation_id, 'org_membership_privacy_notice', '2026-11');
  INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type, target_id)
  VALUES (inv.organisation_id, p_user_id, 'invitation.accepted', 'invitation', inv.id::text);
  RETURN inv.organisation_id;
END $$;
