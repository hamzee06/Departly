-- 005_billing.sql — Phase 3. Additive (new columns/tables/policies); no existing data is changed.
--
-- Model: ONE subscription row per organisation whose status moves through the lifecycle
-- (trial -> active -> past_due -> suspended/expired, cancelled -> expired). Prices live in plan_prices (per licence,
-- per interval, per currency, minor units) and are NEVER hardcoded. Invoices/payments are written only by the billing
-- service running in a trusted 'system' context, or by a super admin; company admins can READ their own.

-- ---------------------------------------------------------------------------
-- Subscription columns
-- ---------------------------------------------------------------------------
ALTER TABLE subscriptions
  ADD COLUMN currency char(3) NOT NULL DEFAULT 'GBP',
  ADD COLUMN current_period_start timestamptz,
  ADD COLUMN cancel_requested_at timestamptz,
  ADD COLUMN past_due_since timestamptz,
  ADD COLUMN last_payment_attempt_at timestamptz,
  ADD COLUMN suspended_reason text,
  -- a change awaiting payment: the target plan/interval/licences live in the invoice metadata and are applied when it is paid
  ADD COLUMN pending_invoice_id uuid,
  -- change scheduled for the next renewal (downgrades, interval changes, licence reductions)
  ADD COLUMN scheduled_plan_id uuid REFERENCES subscription_plans(id),
  ADD COLUMN scheduled_licence_limit integer CHECK (scheduled_licence_limit IS NULL OR scheduled_licence_limit >= 1),
  ADD COLUMN scheduled_billing_interval text CHECK (scheduled_billing_interval IS NULL OR scheduled_billing_interval IN ('month','year')),
  -- payment provider for this customer ('manual' = invoice / bank transfer)
  ADD COLUMN provider text NOT NULL DEFAULT 'manual',
  ADD COLUMN provider_customer_ref text;

-- ---------------------------------------------------------------------------
-- Invoices & payments
-- ---------------------------------------------------------------------------
CREATE SEQUENCE invoice_number_seq;

CREATE TABLE invoices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id  uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  subscription_id  uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  number           text NOT NULL UNIQUE DEFAULT ('LB-' || lpad(nextval('invoice_number_seq')::text, 6, '0')),
  kind             text NOT NULL CHECK (kind IN ('subscription','renewal','licence_addition','plan_change')),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','void','uncollectible')),
  currency         char(3) NOT NULL,
  period_start     timestamptz NOT NULL,
  period_end       timestamptz NOT NULL,
  line_items       jsonb NOT NULL,
  metadata         jsonb NOT NULL DEFAULT '{}',   -- target state applied on payment: {planId, interval, licenceLimit}
  subtotal_minor   bigint NOT NULL CHECK (subtotal_minor >= 0),
  tax_minor        bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),   -- VAT/sales tax is NOT calculated yet (see PROGRESS)
  total_minor      bigint NOT NULL CHECK (total_minor >= 0),
  issued_at        timestamptz NOT NULL DEFAULT now(),
  due_at           timestamptz NOT NULL,
  paid_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_org_idx ON invoices (organisation_id, created_at DESC);
-- A renewal for a given period can exist only once (idempotent lifecycle runs).
CREATE UNIQUE INDEX invoices_one_renewal_per_period ON invoices (subscription_id, period_start) WHERE kind = 'renewal' AND status <> 'void';

CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id     uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  invoice_id          uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  amount_minor        bigint NOT NULL CHECK (amount_minor >= 0),
  currency            char(3) NOT NULL,
  status              text NOT NULL CHECK (status IN ('succeeded','failed','refunded')),
  provider            text NOT NULL,
  provider_payment_id text NOT NULL,
  failure_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_payment_id)           -- idempotency: the same provider event can never be recorded twice
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id);

-- Inbox for provider webhooks (architecture only; no endpoint is exposed until a real provider is chosen).
CREATE TABLE billing_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider     text NOT NULL,
  event_id     text NOT NULL,
  type         text NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  error        text,
  UNIQUE (provider, event_id)
);

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Policies. 'system' is a trusted server-side context (billing service / lifecycle job); see ADR 0003.
-- ---------------------------------------------------------------------------
CREATE POLICY invoices_read ON invoices FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());
CREATE POLICY invoices_write ON invoices FOR ALL
  USING ((organisation_id = app_current_org() AND app_org_role() = 'system') OR app_is_super_admin())
  WITH CHECK ((organisation_id = app_current_org() AND app_org_role() = 'system') OR app_is_super_admin());
CREATE POLICY payments_read ON payments FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());
CREATE POLICY payments_write ON payments FOR ALL
  USING ((organisation_id = app_current_org() AND app_org_role() = 'system') OR app_is_super_admin())
  WITH CHECK ((organisation_id = app_current_org() AND app_org_role() = 'system') OR app_is_super_admin());
CREATE POLICY billing_events_system ON billing_events FOR ALL
  USING (app_org_role() = 'system' OR app_is_super_admin()) WITH CHECK (app_org_role() = 'system' OR app_is_super_admin());

-- subscriptions: add the system context
DROP POLICY subs_select ON subscriptions;
DROP POLICY subs_insert ON subscriptions;
DROP POLICY subs_update ON subscriptions;
CREATE POLICY subs_select ON subscriptions FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());
CREATE POLICY subs_insert ON subscriptions FOR INSERT WITH CHECK (
  (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());
CREATE POLICY subs_update ON subscriptions FOR UPDATE
  USING ((organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin())
  WITH CHECK ((organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());

-- The billing system context needs to count active members (licence checks); admins already can.
DROP POLICY memberships_select ON memberships;
CREATE POLICY memberships_select ON memberships FOR SELECT USING (
  user_id = app_current_user()
  OR (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system'))
  OR app_is_super_admin());

-- Lifecycle job: enumerate subscriptions that need attention. Callable only in the trusted system context.
CREATE OR REPLACE FUNCTION billing_due_subscriptions(p_now timestamptz)
RETURNS TABLE (organisation_id uuid, subscription_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF app_org_role() IS DISTINCT FROM 'system' THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY
    SELECT s.organisation_id, s.id FROM subscriptions s
     WHERE (s.status = 'trial'     AND s.trial_ends_at <= p_now)
        OR (s.status = 'active'    AND s.current_period_end <= p_now)
        OR (s.status = 'past_due')
        OR (s.status = 'cancelled' AND s.current_period_end <= p_now);
END $$;

REVOKE ALL ON FUNCTION billing_due_subscriptions(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_due_subscriptions(timestamptz) TO leaveby_app;

GRANT SELECT, INSERT, UPDATE ON invoices, payments TO leaveby_app;          -- never DELETE: financial records are retained
GRANT SELECT, INSERT, UPDATE ON billing_events TO leaveby_app;
GRANT USAGE ON SEQUENCE invoice_number_seq TO leaveby_app;

-- Plan feature catalogue sanity: plan features must be a JSON object of booleans.
ALTER TABLE subscription_plans ADD CONSTRAINT plan_features_is_object CHECK (jsonb_typeof(features) = 'object');
