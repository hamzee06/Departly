-- 014_integrations.sql — Phase 6. Additive only (new tables + functions; nothing existing is altered or dropped).
--   * api_keys            organisation API keys (only a SHA-256 hash is stored; the key is shown once)
--   * webhook_endpoints   signed outbound webhooks (secret encrypted by the app; never readable through the app role's SELECT)
--   * webhook_deliveries  queued/sent/dead deliveries, with retries and a unique (endpoint, event) key
--   * a trigger on memberships that queues member.* events atomically with the change
--   * system-only functions for API-key authentication, claiming due deliveries and recording results
--   * super-admin-only platform_overview() (counts only)
-- Webhook payloads and the API carry ACCOUNT-level HR data only (name, email, role, status, department).
-- No commute, address, route or routine data is reachable from here.

CREATE TABLE api_keys (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  key_prefix      text NOT NULL,                       -- first characters, so people can recognise a key (not secret)
  key_hash        text NOT NULL UNIQUE,                -- sha256 hex of the full key
  scopes          text[] NOT NULL CHECK (scopes <> '{}' AND scopes <@ ARRAY['roster:read','roster:write','reports:read']),
  created_by      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz,
  revoked_at      timestamptz,
  last_used_at    timestamptz
);
CREATE INDEX api_keys_org_idx ON api_keys (organisation_id);

CREATE TABLE webhook_endpoints (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id      uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  url                  text NOT NULL CHECK (char_length(url) <= 500),
  description          text NOT NULL DEFAULT '' CHECK (char_length(description) <= 120),
  secret_enc           text NOT NULL,                  -- AES-256-GCM ciphertext; the plaintext is shown once at creation
  events               text[] NOT NULL CHECK (events <> '{}' AND events <@ ARRAY['member.joined','member.updated','member.suspended','member.reactivated','member.removed']),
  active               boolean NOT NULL DEFAULT true,
  consecutive_failures integer NOT NULL DEFAULT 0,
  disabled_reason      text,
  created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, url)
);

CREATE TABLE webhook_deliveries (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  endpoint_id     uuid NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_id        uuid NOT NULL,
  event_type      text NOT NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','dead')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_until    timestamptz,
  last_status     integer,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'queued';
CREATE INDEX webhook_deliveries_org_idx ON webhook_deliveries (organisation_id, created_at DESC);

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;

-- Company administrators of the organisation only (employees and other organisations see nothing).
CREATE POLICY api_keys_admin ON api_keys USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
CREATE POLICY webhook_endpoints_admin ON webhook_endpoints USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin')
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
CREATE POLICY webhook_deliveries_admin_select ON webhook_deliveries FOR SELECT USING (organisation_id = app_current_org() AND app_org_role() = 'company_admin');
-- Deliveries are created by the membership trigger (SECURITY DEFINER) and updated by system functions; admins may only read them.

-- Column-level grants: the secret and key hash can never be selected by the application role.
GRANT SELECT (id, organisation_id, name, key_prefix, scopes, created_by, created_at, expires_at, revoked_at, last_used_at) ON api_keys TO leaveby_app;
GRANT INSERT (organisation_id, name, key_prefix, key_hash, scopes, created_by, expires_at) ON api_keys TO leaveby_app;
GRANT UPDATE (revoked_at) ON api_keys TO leaveby_app;
GRANT SELECT (id, organisation_id, url, description, events, active, consecutive_failures, disabled_reason, created_by, created_at) ON webhook_endpoints TO leaveby_app;
GRANT INSERT (organisation_id, url, description, secret_enc, events, created_by) ON webhook_endpoints TO leaveby_app;
GRANT UPDATE (description, events, active, consecutive_failures, disabled_reason, secret_enc) ON webhook_endpoints TO leaveby_app;
GRANT DELETE ON webhook_endpoints TO leaveby_app;
GRANT SELECT (id, organisation_id, endpoint_id, event_id, event_type, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at) ON webhook_deliveries TO leaveby_app;
GRANT INSERT (organisation_id, endpoint_id, event_id, event_type, payload) ON webhook_deliveries TO leaveby_app;
CREATE POLICY webhook_deliveries_admin_insert ON webhook_deliveries FOR INSERT
  WITH CHECK (organisation_id = app_current_org() AND app_org_role() = 'company_admin' AND event_type = 'webhook.test');

-- ---------------------------------------------------------------------------
-- API key authentication (system context only). Returns nothing for unknown/revoked/expired keys, for suspended
-- organisations, or if the administrator who created the key is no longer an active company administrator.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION api_key_authenticate(p_hash text, p_now timestamptz)
RETURNS TABLE (key_id uuid, organisation_id uuid, created_by uuid, scopes text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k api_keys%ROWTYPE;
BEGIN
  PERFORM system_guard();
  SELECT * INTO k FROM api_keys a WHERE a.key_hash = p_hash AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > p_now);
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM organisations o WHERE o.id = k.organisation_id AND o.status = 'active') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                  WHERE m.organisation_id = k.organisation_id AND m.user_id = k.created_by
                    AND m.role = 'company_admin' AND m.status = 'active' AND u.status = 'active') THEN RETURN; END IF;
  IF k.last_used_at IS NULL OR k.last_used_at < p_now - interval '1 minute' THEN
    UPDATE api_keys SET last_used_at = p_now WHERE id = k.id;
  END IF;
  RETURN QUERY SELECT k.id, k.organisation_id, k.created_by, k.scopes;
END $$;

-- ---------------------------------------------------------------------------
-- Membership changes -> queued webhook events (atomic with the change itself).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION queue_member_webhooks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_type text; v_org uuid; v_event uuid := gen_random_uuid(); v_data jsonb; r memberships%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Account erasure removes the row. Carry NO personal data in this event (the person asked to be forgotten).
    v_org := OLD.organisation_id; v_type := 'member.removed';
    v_data := jsonb_build_object('membershipId', OLD.id, 'status', 'removed', 'erased', true);
  ELSE
    r := NEW; v_org := NEW.organisation_id;
    IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'active' THEN RETURN NEW; END IF;
      v_type := 'member.joined';
    ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
      v_type := CASE WHEN NEW.status = 'removed' THEN 'member.removed'
                     WHEN NEW.status = 'suspended' THEN 'member.suspended'
                     WHEN OLD.status = 'removed' THEN 'member.joined'
                     ELSE 'member.reactivated' END;
    ELSIF OLD.role IS DISTINCT FROM NEW.role OR OLD.department_id IS DISTINCT FROM NEW.department_id THEN
      v_type := 'member.updated';
    ELSE
      RETURN NEW;
    END IF;
    SELECT jsonb_build_object('membershipId', NEW.id, 'email', u.email, 'fullName', u.full_name, 'role', NEW.role,
                              'status', NEW.status, 'department', d.name)
      INTO v_data FROM users u LEFT JOIN departments d ON d.id = NEW.department_id WHERE u.id = NEW.user_id;
    IF v_data IS NULL THEN RETURN NEW; END IF;
  END IF;

  INSERT INTO webhook_deliveries (organisation_id, endpoint_id, event_id, event_type, payload)
  SELECT v_org, e.id, v_event, v_type,
         jsonb_build_object('id', v_event, 'type', v_type, 'createdAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                            'organisationId', v_org, 'data', v_data)
    FROM webhook_endpoints e WHERE e.organisation_id = v_org AND e.active AND v_type = ANY (e.events);
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE TRIGGER memberships_webhooks AFTER INSERT OR UPDATE OR DELETE ON memberships FOR EACH ROW EXECUTE FUNCTION queue_member_webhooks();

-- ---------------------------------------------------------------------------
-- Delivery worker functions (system only).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION webhook_claim_due(p_limit integer, p_now timestamptz)
RETURNS TABLE (delivery_id uuid, endpoint_id uuid, organisation_id uuid, event_id uuid, event_type text, payload jsonb, attempts integer, url text, secret_enc text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM system_guard();
  RETURN QUERY
    WITH c AS (
      SELECT d.id FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
       WHERE d.status = 'queued' AND d.next_attempt_at <= p_now AND (d.locked_until IS NULL OR d.locked_until <= p_now) AND e.active
       ORDER BY d.next_attempt_at LIMIT greatest(p_limit, 0) FOR UPDATE OF d SKIP LOCKED),
    u AS (
      UPDATE webhook_deliveries d SET locked_until = p_now + interval '2 minutes', attempts = d.attempts + 1
        FROM c WHERE d.id = c.id
      RETURNING d.id AS did, d.endpoint_id AS eid, d.organisation_id AS oid, d.event_id AS evid, d.event_type AS et, d.payload AS pl, d.attempts AS at)
    SELECT u.did, u.eid, u.oid, u.evid, u.et, u.pl, u.at, e.url, e.secret_enc FROM u JOIN webhook_endpoints e ON e.id = u.eid;
END $$;

CREATE OR REPLACE FUNCTION webhook_record_result(p_delivery uuid, p_ok boolean, p_status integer, p_error text, p_now timestamptz, p_max_attempts integer, p_disable_after integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d webhook_deliveries%ROWTYPE; v_fail integer;
BEGIN
  PERFORM system_guard();
  SELECT * INTO d FROM webhook_deliveries WHERE id = p_delivery FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_ok THEN
    UPDATE webhook_deliveries SET status = 'sent', delivered_at = p_now, locked_until = NULL, last_status = p_status, last_error = NULL WHERE id = d.id;
    UPDATE webhook_endpoints SET consecutive_failures = 0 WHERE id = d.endpoint_id;
  ELSE
    UPDATE webhook_deliveries SET locked_until = NULL, last_status = p_status, last_error = left(p_error, 300),
           status = CASE WHEN d.attempts >= p_max_attempts THEN 'dead' ELSE 'queued' END,
           next_attempt_at = p_now + make_interval(secs => least(60 * power(5, greatest(d.attempts - 1, 0)), 21600))
     WHERE id = d.id;
    UPDATE webhook_endpoints SET consecutive_failures = consecutive_failures + 1 WHERE id = d.endpoint_id RETURNING consecutive_failures INTO v_fail;
    IF v_fail >= p_disable_after THEN
      UPDATE webhook_endpoints SET active = false, disabled_reason = 'too_many_failures' WHERE id = d.endpoint_id AND active;
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION webhook_purge(p_before timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer;
BEGIN
  PERFORM system_guard();
  DELETE FROM webhook_deliveries WHERE created_at < p_before AND status IN ('sent','dead');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- ---------------------------------------------------------------------------
-- Platform analytics for the super admin. COUNTS ONLY: no names, emails, addresses, routes or routines.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION platform_overview(p_now timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE r jsonb;
BEGIN
  IF NOT app_is_super_admin() THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT jsonb_build_object(
    'organisations', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM (SELECT status, count(*) n FROM organisations GROUP BY 1) x),
    'subscriptions', (SELECT coalesce(jsonb_object_agg(k, n), '{}') FROM (SELECT p.key || ':' || s.status AS k, count(*) n FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id GROUP BY 1) x),
    'licencesAssigned', (SELECT count(*) FROM memberships WHERE status = 'active'),
    'users', (SELECT count(*) FROM users WHERE status = 'active'),
    'newUsers7d', (SELECT count(*) FROM users WHERE created_at >= p_now - interval '7 days'),
    'newOrganisations30d', (SELECT count(*) FROM organisations WHERE created_at >= p_now - interval '30 days'),
    'commuteProfilesConfigured', (SELECT count(*) FROM commute_profiles WHERE onboarding_completed_at IS NOT NULL),
    'routinesInUse', (SELECT count(*) FROM routines),
    'apiKeysActive', (SELECT count(*) FROM api_keys WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > p_now)),
    'apiKeysUsed7d', (SELECT count(*) FROM api_keys WHERE last_used_at >= p_now - interval '7 days'),
    'webhookEndpointsActive', (SELECT count(*) FROM webhook_endpoints WHERE active),
    'webhookEndpointsDisabled', (SELECT count(*) FROM webhook_endpoints WHERE NOT active),
    'webhookDeliveries24h', (SELECT coalesce(jsonb_object_agg(status, n), '{}') FROM (SELECT status, count(*) n FROM webhook_deliveries WHERE created_at >= p_now - interval '24 hours' GROUP BY 1) x),
    'webhookBacklog', (SELECT count(*) FROM webhook_deliveries WHERE status = 'queued' AND next_attempt_at <= p_now)
  ) INTO r;
  RETURN r;
END $$;

REVOKE ALL ON FUNCTION api_key_authenticate(text, timestamptz), webhook_claim_due(integer, timestamptz),
  webhook_record_result(uuid, boolean, integer, text, timestamptz, integer, integer), webhook_purge(timestamptz),
  platform_overview(timestamptz), queue_member_webhooks() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api_key_authenticate(text, timestamptz), webhook_claim_due(integer, timestamptz),
  webhook_record_result(uuid, boolean, integer, text, timestamptz, integer, integer), webhook_purge(timestamptz),
  platform_overview(timestamptz) TO leaveby_app;
