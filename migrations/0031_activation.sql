-- No historical authority can be inferred from a workspace's current grants.
ALTER TABLE external_effects ADD COLUMN activation_invoice TEXT;
ALTER TABLE external_effects ADD COLUMN activation_release TEXT;
ALTER TABLE external_effects ADD COLUMN activation_role TEXT;
ALTER TABLE external_effects ADD COLUMN activation_proof TEXT;
