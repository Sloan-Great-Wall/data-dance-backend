-- Operator database owner only. Provision journal.sql first in this transaction.
BEGIN;
CREATE SCHEMA IF NOT EXISTS ddc_account_ops;
REVOKE ALL ON SCHEMA ddc_account_ops FROM PUBLIC;
\ir journal.sql
REVOKE ALL ON ddc_account_ops.transfers FROM PUBLIC;

CREATE TABLE IF NOT EXISTS ddc_account_ops.company_cases (
  batch uuid PRIMARY KEY,
  document text NOT NULL CHECK (octet_length(document) BETWEEN 1 AND 8192),
  expires_at timestamptz NOT NULL,
  initiated_at timestamptz,
  initiated_digest text,
  revoked_at timestamptz,
  otp_started_at timestamptz,
  executed_at timestamptz,
  CHECK ((initiated_at IS NULL) = (initiated_digest IS NULL)),
  CHECK ((executed_at IS NULL) = (otp_started_at IS NULL)),
  CHECK (executed_at IS NULL OR (revoked_at IS NULL AND initiated_at IS NOT NULL
    AND initiated_at < otp_started_at AND otp_started_at <= executed_at AND executed_at < expires_at))
);
-- Rows created by the earlier preview are never upgraded into approvals.
ALTER TABLE ddc_account_ops.company_cases
  ADD COLUMN IF NOT EXISTS approved_by text,
  ADD COLUMN IF NOT EXISTS admin_login_at timestamptz,
  ADD COLUMN IF NOT EXISTS owner_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS owner_digest text,
  ADD COLUMN IF NOT EXISTS owner_login_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by text;
-- Single active case, even if two tabs or worker instances race.
CREATE UNIQUE INDEX IF NOT EXISTS company_one_active
  ON ddc_account_ops.company_cases ((true)) WHERE executed_at IS NULL AND revoked_at IS NULL;
REVOKE ALL ON ddc_account_ops.company_cases FROM PUBLIC;
COMMIT;
