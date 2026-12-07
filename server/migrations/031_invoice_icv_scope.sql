-- The migration runner preserves invoice indexes and triggers and checks foreign keys
-- in the same transaction as this replacement.
CREATE TABLE invoices_031 (
  id INTEGER PRIMARY KEY,
  uuid TEXT UNIQUE NOT NULL,
  number TEXT UNIQUE,
  type TEXT NOT NULL CHECK(type IN ('388','381')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','issued')),
  pos_id INTEGER NOT NULL REFERENCES pos_points(id),
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  party_id INTEGER REFERENCES parties(id),
  payment TEXT NOT NULL DEFAULT 'cash' CHECK(payment IN ('cash','bank','credit')),
  issue_date TEXT,
  issue_time TEXT,
  icv INTEGER,
  pih TEXT,
  hash TEXT,
  qr TEXT,
  subtotal INTEGER NOT NULL,
  vat INTEGER NOT NULL,
  total INTEGER NOT NULL,
  ref_invoice_id INTEGER REFERENCES invoices(id),
  reason TEXT,
  notes TEXT,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  invoice_kind TEXT NOT NULL DEFAULT 'simplified' CHECK(invoice_kind IN ('standard','simplified')),
  document_code TEXT NOT NULL DEFAULT '388' CHECK(document_code IN ('388','381','383','389')),
  supply_date TEXT,
  environment TEXT NOT NULL DEFAULT 'legacy' CHECK(environment IN ('legacy','development','simulation','production','sandbox')),
  due_date TEXT,
  payment_terms_days INTEGER NOT NULL DEFAULT 0 CHECK(payment_terms_days>=0 AND payment_terms_days<=3650),
  cost_center_id INTEGER REFERENCES cost_centers(id),
  issuer_profile_id TEXT
);

INSERT INTO invoices_031
SELECT id, uuid, number, type, status, pos_id, branch_id, party_id, payment,
  issue_date, issue_time, icv, pih, hash, qr, subtotal, vat, total,
  ref_invoice_id, reason, notes, created_by, created_at, invoice_kind,
  document_code, supply_date, environment, due_date, payment_terms_days,
  cost_center_id, issuer_profile_id
FROM invoices;

DROP TABLE invoices;
ALTER TABLE invoices_031 RENAME TO invoices;

-- Unreserved drafts have no ICV. Documents outside migration 029's EGS
-- scope retain the legacy branch-based counter.
CREATE UNIQUE INDEX invoices_icv_by_issuer_environment ON invoices(issuer_profile_id, environment, icv)
  WHERE icv IS NOT NULL AND issuer_profile_id IS NOT NULL AND environment <> 'legacy';
CREATE UNIQUE INDEX invoices_icv_by_legacy_branch ON invoices(branch_id, icv)
  WHERE icv IS NOT NULL AND (issuer_profile_id IS NULL OR environment = 'legacy');

UPDATE local_meta SET value='31' WHERE key='schema_version';
