-- Run only in a separate audit database, using its administrative role.
BEGIN;
CREATE SCHEMA IF NOT EXISTS ddc_security;
REVOKE ALL ON SCHEMA ddc_security FROM PUBLIC;
CREATE TABLE IF NOT EXISTS ddc_security.recovery_history (
  batch uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('prepared','approved','cancelled','expired','owner_confirmed','applied','rolled_back')),
  actor text NOT NULL CHECK(actor ~ '^[a-zA-Z0-9_-]{1,64}$'),
  occurred_at timestamptz NOT NULL,
  authenticated_at timestamptz,
  retained_id uuid NOT NULL,
  replacement_id uuid NOT NULL CHECK(replacement_id<>retained_id),
  environment text NOT NULL CHECK(environment IN ('production','test')),
  document_digest text NOT NULL CHECK(document_digest ~ '^[0-9a-f]{64}$'),
  result_digest text CHECK(result_digest ~ '^[0-9a-f]{64}$'),
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(environment, batch, kind)
);
REVOKE ALL ON ddc_security.recovery_history FROM PUBLIC;
COMMIT;
