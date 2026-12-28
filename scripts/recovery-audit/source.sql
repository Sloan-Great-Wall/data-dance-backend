-- Install on the application database as the private schema owner, after company.sql.
-- Project only immutable event facts. Later actions must never rewrite earlier events.
BEGIN;
CREATE OR REPLACE VIEW ddc_account_ops.recovery_audit_export
WITH (security_barrier = true) AS
SELECT c.batch, e.kind, e.actor, e.occurred_at, e.authenticated_at,
       (c.document::jsonb #>> '{request,source}')::uuid AS retained_id,
       (c.document::jsonb #>> '{request,target}')::uuid AS replacement_id,
       c.document::jsonb #>> '{request,environment}' AS environment,
       encode(sha256(convert_to(c.document,'UTF8')),'hex') AS document_digest,
       e.result_digest
FROM ddc_account_ops.company_cases c
LEFT JOIN ddc_account_ops.transfers t ON t.batch=c.batch AND t.mode='reassign'
CROSS JOIN LATERAL (VALUES
 ('prepared', c.document::jsonb->>'operator', to_timestamp((c.document::jsonb->>'issued')::bigint/1000.0), NULL::timestamptz, NULL::text),
 ('approved', c.approved_by, c.initiated_at, c.admin_login_at, c.initiated_digest),
 ('cancelled', c.cancelled_by, CASE WHEN c.cancelled_by IS NOT NULL THEN c.revoked_at END, NULL, NULL),
 ('expired', 'system', CASE WHEN c.cancelled_by IS NULL AND c.executed_at IS NULL
                      AND c.expires_at<=statement_timestamp() THEN c.expires_at END, NULL, NULL),
 ('owner_confirmed', 'source', c.owner_confirmed_at, c.owner_login_at, c.owner_digest),
 ('applied', 'destination', c.executed_at, c.otp_started_at, t.result),
 ('rolled_back', t.restore_review->>'operator', t.restored, NULL, t.restored_hash)
) AS e(kind,actor,occurred_at,authenticated_at,result_digest)
WHERE e.occurred_at IS NOT NULL;
REVOKE ALL ON ddc_account_ops.recovery_audit_export FROM PUBLIC;
COMMIT;
