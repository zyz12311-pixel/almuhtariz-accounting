CREATE TABLE egs_environment_chain (
  issuer_profile_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('development','simulation','sandbox','production')),
  icv INTEGER NOT NULL CHECK (icv >= 0),
  last_hash TEXT NOT NULL,
  PRIMARY KEY (issuer_profile_id, environment)
);

-- Rebuild counters from archived or reserved invoices without changing any invoice.
WITH ranked AS (
  SELECT issuer_profile_id, environment, icv, hash,
    ROW_NUMBER() OVER (PARTITION BY issuer_profile_id, environment ORDER BY icv DESC, id DESC) AS position
  FROM invoices
  WHERE issuer_profile_id IS NOT NULL AND icv > 0 AND hash <> ''
    AND environment IN ('development','simulation','sandbox','production')
)
INSERT INTO egs_environment_chain (issuer_profile_id, environment, icv, last_hash)
SELECT issuer_profile_id, environment, icv, hash FROM ranked WHERE position = 1;

UPDATE local_meta SET value='29' WHERE key='schema_version';
