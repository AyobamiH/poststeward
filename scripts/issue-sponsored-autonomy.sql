-- Operator only. Bind workspace, project, redeemed producer grant ID,
-- Threads alias, stable provider ID, account version, repository and MCP resource.
-- No replacement or extension. Require exactly one returned row on first issue.
INSERT INTO sponsored_autonomy(workspace,project,producer,account,identity,binding,repository,starts,ends)
SELECT ?1,?2,g.token_hash,b.alias,b.identity_id,?6,?7,
       CAST(unixepoch('subsec')*1000 AS INTEGER),
       CAST(unixepoch('subsec')*1000 AS INTEGER)+604800000
FROM grants g
JOIN chatgpt_oauth c ON c.grant_id=g.token_hash
JOIN provider_identity_bindings b ON b.workspace=g.workspace
WHERE g.workspace=?1 AND g.token_hash=?3 AND g.revoked_at IS NULL
AND g.actor GLOB 'ChatGPT-????????-????-????-????-????????????'
AND g.expires_at>unixepoch('subsec')*1000+604800000
AND c.resource=?8 AND c.code_hash IS NULL AND c.access_until>unixepoch('subsec')*1000
AND c.refresh_hash IS NOT NULL
AND b.provider='threads' AND b.alias=?4 AND b.identity_id=?5
AND NOT EXISTS(SELECT 1 FROM workspace_deletions WHERE workspace=?1)
AND NOT EXISTS(SELECT 1 FROM service_periods WHERE workspace=?1 AND revoked IS NULL AND ends>unixepoch('subsec')*1000)
ON CONFLICT(workspace) DO NOTHING
RETURNING project,account,starts,ends,deliveries;
