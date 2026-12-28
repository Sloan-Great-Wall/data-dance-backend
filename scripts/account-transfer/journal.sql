CREATE TABLE IF NOT EXISTS ddc_account_ops.transfers (
      batch uuid PRIMARY KEY, src text NOT NULL, dst text NOT NULL,
      mode text NOT NULL CHECK(mode IN ('replace','merge','reassign')), plan text NOT NULL,
      review jsonb NOT NULL, summary jsonb NOT NULL, backup jsonb NOT NULL,
      checksum text NOT NULL, result text, applied timestamptz NOT NULL DEFAULT now(),
      restored timestamptz, restore_review jsonb, restored_hash text,
      CHECK(src<>dst)
    );
