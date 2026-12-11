-- 004_licence_race_fix.sql  (QA defects DEF-001 / DEF-002) — replaces one function; no data changes.
-- Problem: licence capacity was checked with count(*) then INSERT with no lock, so simultaneous acceptances
-- could all pass the check and exceed the licence limit.
-- Fix: take a row lock on the organisation's live subscription before counting. Concurrent acceptances for the
-- same organisation now serialise; each sees the committed count of the one before it.

CREATE OR REPLACE FUNCTION auth_accept_invitation(p_token_hash text, p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv invitations%ROWTYPE;
  v_email text; v_org_status text; v_limit integer; v_used integer; v_member uuid; v_sub uuid;
BEGIN
  IF p_user_id IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'invitation_invalid'; END IF;
  SELECT * INTO inv FROM invitations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR inv.status <> 'pending' OR inv.expires_at <= now() THEN RAISE EXCEPTION 'invitation_invalid'; END IF;
  SELECT email INTO v_email FROM users WHERE id = p_user_id AND status = 'active';
  IF v_email IS NULL OR lower(v_email) <> lower(inv.email) THEN RAISE EXCEPTION 'invitation_email_mismatch'; END IF;
  SELECT status INTO v_org_status FROM organisations WHERE id = inv.organisation_id;
  IF v_org_status <> 'active' THEN RAISE EXCEPTION 'organisation_inactive'; END IF;

  -- Serialise capacity checks per organisation.
  SELECT id, licence_limit INTO v_sub, v_limit FROM subscriptions
   WHERE organisation_id = inv.organisation_id AND status IN ('trial','active','past_due') FOR UPDATE;
  IF v_sub IS NULL THEN RAISE EXCEPTION 'no_active_subscription'; END IF;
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
