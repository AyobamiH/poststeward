-- Pair a write and its first read. The external effect fence still owns retry safety.
CREATE TABLE funded_publications (
  id TEXT PRIMARY KEY NOT NULL, workspace TEXT NOT NULL, fingerprint TEXT NOT NULL,
  invoice TEXT NOT NULL REFERENCES service_periods(invoice),
  write_allocation TEXT NOT NULL REFERENCES provider_allocations(allocation),
  read_allocation TEXT NOT NULL REFERENCES provider_allocations(allocation),
  created INTEGER NOT NULL, read_started INTEGER
) STRICT;
CREATE INDEX pending_readback ON funded_publications(workspace,fingerprint,created)
  WHERE read_started IS NULL;

ALTER TABLE provider_orders ADD COLUMN closed INTEGER;
ALTER TABLE provider_orders ADD COLUMN polled INTEGER;
ALTER TABLE provider_orders ADD COLUMN tax_cents INTEGER;
ALTER TABLE provider_orders ADD COLUMN fee_cents INTEGER;
ALTER TABLE provider_orders ADD COLUMN balance_ref TEXT;
CREATE UNIQUE INDEX provider_settlement ON provider_orders(balance_ref);
CREATE INDEX unresolved_provider_orders ON provider_orders(workspace,subject,operation) WHERE payment IS NULL AND closed IS NULL;

CREATE VIEW current_provider_funds AS
SELECT a.* FROM provider_allocations a JOIN provider_orders o ON o.id=a.allocation
  WHERE o.workspace=a.workspace AND o.subject=a.principal_digest
    AND o.operation=a.operation AND o.tariff=a.tariff AND o.payment=a.consent_ref
    AND o.customer=a.payer_ref AND o.capacity=a.funded_usd_micros
    AND o.balance_ref IS NOT NULL AND o.tax_cents>=0 AND o.fee_cents>=0
    AND (o.amount_cents-o.tax_cents-o.fee_cents)*10000>=o.capacity
    AND o.expires=a.expires_at AND o.revoked IS NULL AND a.revoked_at IS NULL
    AND o.checked BETWEEN unixepoch('subsec')*1000-7200000 AND unixepoch('subsec')*1000+60000
    AND a.starts_at<=unixepoch('subsec')*1000 AND a.expires_at>unixepoch('subsec')*1000
    AND o.charge IS NOT NULL AND NOT EXISTS(SELECT 1 FROM payment_blocks b WHERE b.charge=o.charge)
    AND NOT EXISTS(SELECT 1 FROM workspace_deletions d WHERE d.workspace=a.workspace);
