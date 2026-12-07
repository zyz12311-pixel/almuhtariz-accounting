CREATE TABLE clearance_response_archive (
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  xml_sha256 TEXT NOT NULL,
  xml TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (invoice_id, xml_sha256)
);

UPDATE local_meta SET value='30' WHERE key='schema_version';
