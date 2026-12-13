-- Nonces distinguish a newer exclusion from an older delayed acknowledgement.
ALTER TABLE workspace_controls ADD COLUMN gate_nonce TEXT;
ALTER TABLE workspace_recovery_plans ADD COLUMN restore_nonce TEXT;

-- Exists only inside the atomic erasure batch. A changed receipt set aborts it.
CREATE TABLE workspace_erasure_guards (
 workspace TEXT PRIMARY KEY,
 ready INTEGER NOT NULL CHECK (ready=1)
);
