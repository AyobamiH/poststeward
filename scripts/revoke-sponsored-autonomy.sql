-- Revoke only the exact issued run. Check the persisted result independently.
UPDATE sponsored_autonomy SET revoked=coalesce(revoked,CAST(unixepoch('subsec')*1000 AS INTEGER))
WHERE workspace=?1 AND project=?2 AND producer=?3 AND starts=?4
RETURNING project,starts,ends,revoked,requests,source,provider,deliveries;
