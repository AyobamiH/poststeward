-- Bound service-period charge-lineage lookups. Non-unique preserves historical anomalies for fail-closed reconciliation.
CREATE INDEX service_charges_invoice_lookup ON service_charges(invoice);
