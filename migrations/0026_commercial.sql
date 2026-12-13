-- Separate monthly service capacity from one-off, owner-approved external usage.
CREATE TABLE service_periods (
  invoice TEXT PRIMARY KEY NOT NULL, workspace TEXT NOT NULL, subscription TEXT NOT NULL,
  customer TEXT NOT NULL, plan TEXT NOT NULL CHECK(plan IN ('professional','autonomous')),
  starts INTEGER NOT NULL, ends INTEGER NOT NULL CHECK(ends>starts AND ends-starts<=2764800000),
  revoked INTEGER, checked INTEGER NOT NULL,
  UNIQUE(workspace,starts)
) STRICT;
CREATE INDEX service_current ON service_periods(workspace,ends);
CREATE TABLE service_usage (
  invoice TEXT NOT NULL REFERENCES service_periods(invoice), meter TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK(used>=0), PRIMARY KEY(invoice,meter)
) STRICT;
CREATE TABLE service_limits (
  workspace TEXT NOT NULL, meter TEXT NOT NULL, cap INTEGER NOT NULL CHECK(cap>=0),
  PRIMARY KEY(workspace,meter)
) STRICT;
CREATE TABLE provider_orders (
  id TEXT PRIMARY KEY NOT NULL, workspace TEXT NOT NULL, customer TEXT NOT NULL,
  subject TEXT NOT NULL, operation TEXT NOT NULL, tariff TEXT NOT NULL, price TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK(amount_cents>0), capacity INTEGER NOT NULL CHECK(capacity>0 AND capacity<=amount_cents*10000),
  created INTEGER NOT NULL, expires INTEGER NOT NULL, checkout TEXT UNIQUE,
  payment TEXT UNIQUE, charge TEXT UNIQUE, revoked INTEGER, checked INTEGER
) STRICT;
CREATE INDEX provider_orders_workspace ON provider_orders(workspace,created);
CREATE TABLE payment_blocks (
  charge TEXT PRIMARY KEY NOT NULL, blocked INTEGER NOT NULL
) STRICT;
CREATE TABLE service_charges (
  charge TEXT PRIMARY KEY NOT NULL, invoice TEXT NOT NULL REFERENCES service_periods(invoice)
) STRICT;
