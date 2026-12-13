# Automatic stable and beta maintenance

Production owns stable and staging owns beta. Both use the existing hourly Worker trigger at minute 17. This code has no deploy token and cannot change a release selection. There is no client job, login or manual monthly approval.

## One-time rollout

1. Apply migration 0024 in each environment through protected migration admission before activating the corresponding Worker. Build from the reviewed commit. Preserve the repository checkout through asset generation. The runtime Git tree comes from that checkout. The installer still verifies the deterministic runtime SHA-256.
2. Use the protected Showcase reader and approve the matching release snapshots through the existing release workflow. Keep migration order, independent review, source pins, delivery isolation and release approvals intact. Do not update production request files to install this maintenance change.
3. Check both public hosts, the corresponding application origin and a clean installation for each channel. Keep the existing independent host monitor and scheduled confirmation on the same reviewed reconciliation version. Confirm the operational alert route and actual cron execution in both environments.

## Normal operation

The first protected rollout in each environment checks the full renewal path on the first hourly tick at least one hour after the build timestamp. This requires an empty freshness table, an unexpired asset and the same complete external checks as normal renewal. D1 enforces the empty-table condition during the write. Preserve these records across deployments. Subsequent builds and later renewals use the regular window starting seven days before expiry. The Worker checks the locally deployed manifest, canonical installer at the exact commit, both public copies, GitHub commit and runtime directory identity. Only the timestamp can be written to D1. It is keyed by the complete original asset hash. The new expiry is 30 days after issuance. The database clock rejects late writes. Concurrent attempts compare the same predecessor. A pending confirmation triggers readback, never another issuance.

The Worker verifies the resulting bytes on both domains. Successful confirmation sets confirmations to 1. Look for release_freshness events and check the matching release_freshness row. Compare generated_at and expires_at with the earlier observation, leaving all other fields byte-identical. A repeated tick must leave the verified receipt unchanged. These checks require actual deployed receipts before claiming operational acceptance.

Failures emit RELEASE_FRESHNESS_FAILED through the existing recovery alert queue. The independent monitor also reports less than or equal to five days remaining, including when the hourly job never ran. Check origin health, GitHub availability and limits, the installer, release pins, migration and both public domains. The next tick retries while authority remains valid. Do not extend expired authority, clear receipts, weaken installer verification or auto-promote a replacement. A withdrawn or expired build requires protected release recovery. Retain the additive table during rollback. A rollback to an old static reader can expose its original expired metadata.
