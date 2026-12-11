-- 006_audit_system_read.sql (QA DEF-007) — replaces one RLS policy; no data changes.
-- The trusted billing 'system' context writes audit events but could not read them back, so it could not
-- de-duplicate repeated error entries. Allow it to read audit rows of the ONE organisation it is acting on.
DROP POLICY audit_select ON audit_logs;
CREATE POLICY audit_select ON audit_logs FOR SELECT USING (
  (organisation_id = app_current_org() AND app_org_role() IN ('company_admin','system')) OR app_is_super_admin());
