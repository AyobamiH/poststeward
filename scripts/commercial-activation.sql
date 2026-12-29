WITH plans(plan) AS (VALUES ('professional'),('autonomous')),
cohort AS (
  SELECT c.workspace FROM workspace_campaigns c
  JOIN workspace_admissions a USING(workspace)
  WHERE c.campaign='ps_receipts_20261229' AND a.admission_mode='public'
    AND NOT EXISTS (SELECT 1 FROM workspace_deletions d WHERE d.workspace=c.workspace)
),
paid AS (
  SELECT p.*, a.admission_mode, c.workspace IS NOT NULL AS tagged
  FROM service_periods p LEFT JOIN workspace_admissions a USING(workspace)
  LEFT JOIN cohort c USING(workspace)
  WHERE p.revoked IS NULL AND p.starts<=CAST(unixepoch('subsec')*1000 AS INTEGER)
    AND 1=(SELECT count(*) FROM service_charges c WHERE c.invoice=p.invoice)
    AND NOT EXISTS (SELECT 1 FROM service_charges c JOIN payment_blocks b USING(charge) WHERE c.invoice=p.invoice)
    AND NOT EXISTS (SELECT 1 FROM workspace_deletions d WHERE d.workspace=p.workspace)
),
evidence AS (
  SELECT p.plan,p.workspace,p.admission_mode,p.tagged,e.status,e.activation_role,e.first_verified_at,e.activation_proof,e.delivery_id,
    CASE WHEN e.status='verified' AND e.first_verified_at>=e.published_at
      AND e.created_at>=p.starts AND e.published_at>=e.created_at AND length(e.post_id)>0
      AND length(e.delivery_id)>0 AND length(e.fingerprint)=64
      AND length(e.binding_digest)=64 AND length(e.text_digest)=64
      AND e.activation_invoice=p.invoice AND length(e.activation_release)=40
    THEN 1 ELSE 0 END AS verified
  FROM paid p LEFT JOIN external_effects e ON e.workspace=p.workspace
    AND e.published_at>=p.starts AND e.published_at<p.ends
    AND e.activation_role IS NOT 'sponsored'
    AND (e.activation_invoice IS NULL OR e.activation_invoice=p.invoice)
),
observed AS (
  SELECT *, CASE WHEN verified=1 AND activation_role IN ('agent','external_producer')
    AND length(activation_proof)=64 THEN 1 ELSE 0 END AS attributed
  FROM evidence
),
first_delivery AS (
  SELECT workspace, delivery_id, row_number() OVER (PARTITION BY workspace ORDER BY first_verified_at,delivery_id) AS position
  FROM observed WHERE tagged AND verified AND (activation_role='owner' OR attributed)
)
SELECT plans.plan,
  (SELECT count(*) FROM cohort) AS campaign_signups_all_plans,
  count(DISTINCT CASE WHEN tagged THEN workspace END) AS campaign_paid,
  count(DISTINCT CASE WHEN tagged AND verified AND (activation_role='owner' OR attributed)
    AND delivery_id=(SELECT delivery_id FROM first_delivery f WHERE f.workspace=observed.workspace AND f.position=1)
    THEN workspace END) AS campaign_first_verified,
  count(DISTINCT CASE WHEN tagged AND attributed THEN workspace END) AS campaign_agent_verified,
  count(DISTINCT workspace) AS paid_workspaces,
  count(DISTINCT CASE WHEN status IN ('created','unverified') THEN workspace END) AS awaiting_readback,
  count(DISTINCT CASE WHEN verified=1 AND activation_role='owner' THEN workspace END) AS owner_verified,
  count(DISTINCT CASE WHEN status='verified' AND attributed=0 AND (verified=0 OR activation_role IS NOT 'owner') THEN workspace END) AS unknown_verified,
  count(DISTINCT CASE WHEN attributed=1 THEN workspace END) AS agent_verified,
  count(DISTINCT CASE WHEN attributed=1 AND activation_role='external_producer' THEN workspace END) AS standing_producer_verified,
  count(DISTINCT CASE WHEN attributed=1 AND admission_mode='public' THEN workspace END) AS public_agent_verified
FROM plans LEFT JOIN observed USING(plan) GROUP BY plans.plan ORDER BY plans.plan;
