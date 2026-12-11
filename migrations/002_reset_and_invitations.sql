-- 002_reset_and_invitations.sql  (additive only)
-- Password reset and invitation acceptance need to cross RLS before the caller has a tenant,
-- so each is a narrow SECURITY DEFINER function that validates a secret token itself.

-- Creates a reset token for an email if (and only if) an active account exists. Silent otherwise
-- (the caller must respond identically either way to avoid account enumeration).
CREATE OR REPLACE FUNCTION auth_create_reset_token(p_email text, p_token_hash text, p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user uuid;
BEGIN
  SELECT id INTO v_user FROM users WHERE lower(email) = lower(p_email) AND status = 'active';
  IF v_user IS NULL THEN RETURN false; END IF;
  INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (v_user, p_token_hash, p_expires_at);
  RETURN true;
END $$;

-- Single-use: sets the new password hash, burns the token, and revokes ALL the user's sessions.
CREATE OR REPLACE FUNCTION auth_consume_reset_token(p_token_hash text, p_new_password_hash text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_user uuid;
BEGIN
  UPDATE password_reset_tokens SET used_at = now()
   WHERE token_hash = p_token_hash AND used_at IS NULL AND expires_at > now()
   RETURNING user_id INTO v_user;
  IF v_user IS NULL THEN RETURN false; END IF;
  UPDATE users SET password_hash = p_new_password_hash, updated_at = now() WHERE id = v_user;
  DELETE FROM sessions WHERE user_id = v_user;
  RETURN true;
END $$;

-- Accepts an invitation for an authenticated user. Requires: valid pending token, not expired,
-- invited email == the accepting account's email, organisation active, and a free licence.
-- Returns the organisation id. Raises with a short code on failure.
CREATE OR REPLACE FUNCTION auth_accept_invitation(p_token_hash text, p_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  inv invitations%ROWTYPE;
  v_email text;
  v_org_status text;
  v_limit integer;
  v_used integer;
  v_member uuid;
BEGIN
  IF p_user_id IS DISTINCT FROM app_current_user() THEN RAISE EXCEPTION 'invitation_invalid'; END IF;
  SELECT * INTO inv FROM invitations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR inv.status <> 'pending' OR inv.expires_at <= now() THEN
    RAISE EXCEPTION 'invitation_invalid';
  END IF;
  SELECT email INTO v_email FROM users WHERE id = p_user_id AND status = 'active';
  IF v_email IS NULL OR lower(v_email) <> lower(inv.email) THEN RAISE EXCEPTION 'invitation_email_mismatch'; END IF;
  SELECT status INTO v_org_status FROM organisations WHERE id = inv.organisation_id;
  IF v_org_status <> 'active' THEN RAISE EXCEPTION 'organisation_inactive'; END IF;

  -- Licence capacity: active memberships may not exceed the live subscription's limit.
  SELECT licence_limit INTO v_limit FROM subscriptions
   WHERE organisation_id = inv.organisation_id AND status IN ('trial','active','past_due');
  IF v_limit IS NULL THEN RAISE EXCEPTION 'no_active_subscription'; END IF;
  SELECT count(*) INTO v_used FROM memberships
   WHERE organisation_id = inv.organisation_id AND status = 'active';
  -- Re-activating an existing (suspended/removed) member of this org does not need extra capacity beyond the limit check.
  IF v_used >= v_limit AND NOT EXISTS (
       SELECT 1 FROM memberships WHERE organisation_id = inv.organisation_id AND user_id = p_user_id AND status = 'active')
  THEN RAISE EXCEPTION 'licence_limit_reached'; END IF;

  INSERT INTO memberships (organisation_id, user_id, role, department_id)
  VALUES (inv.organisation_id, p_user_id, inv.role, inv.department_id)
  ON CONFLICT (organisation_id, user_id) DO UPDATE SET status = 'active', role = EXCLUDED.role
  RETURNING id INTO v_member;

  UPDATE invitations SET status = 'accepted', accepted_at = now() WHERE id = inv.id;
  INSERT INTO audit_logs (organisation_id, actor_user_id, action, target_type, target_id)
  VALUES (inv.organisation_id, p_user_id, 'invitation.accepted', 'invitation', inv.id::text);
  RETURN inv.organisation_id;
END $$;

REVOKE ALL ON FUNCTION auth_create_reset_token(text,text,timestamptz), auth_consume_reset_token(text,text),
  auth_accept_invitation(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_create_reset_token(text,text,timestamptz), auth_consume_reset_token(text,text),
  auth_accept_invitation(text,uuid) TO leaveby_app;
