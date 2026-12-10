import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { recordComplianceCredentialStatus } from '../server/core.js';
import { preserveLegacyRevocation, recordProvenRevocation, revocationHistory, verifyLegacyIndependence } from '../server/zatca/revocation-history.js';

const a = { environment: 'production', issuerId: 'unit-1', fingerprint: 'AB'.repeat(32) };
const b = { ...a, fingerprint: 'CD'.repeat(32) };
const c = { ...a, fingerprint: 'EF'.repeat(32) };
const open = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE compliance_state(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
};
const put = (db,key,value) => db.prepare('INSERT INTO compliance_state VALUES(?,?)').run(key,value);
const rows = db => db.prepare("SELECT key,value FROM compliance_state WHERE key GLOB 'revoked_certificate:*' ORDER BY key").all();

{
  const db = open();
  const checkedAt='2026-11-01T00:00:00.000Z', expiresAt='2027-01-01T00:00:00.000Z';
  put(db,'credential_status','revoked');
  put(db,'credential_checked_at',checkedAt);
  put(db,'credential_expires_at',expiresAt);
  assert.equal(revocationHistory(db,a).state,'legacy-unattributed');
  recordComplianceCredentialStatus(db,{state:'unknown',scope:b});
  assert.deepEqual(revocationHistory(db,a),{state:'legacy-unattributed',checkedAt,expiresAt});
  assert.equal(rows(db).length,0);
  const proof={state:'valid',source:'local-crl'};
  assert.equal(verifyLegacyIndependence(db,a,{proof,expiresAt}),false);
  assert.equal(verifyLegacyIndependence(db,b,{proof:{state:'unknown'},expiresAt:'2027-02-01T00:00:00.000Z'}),false);
  assert.equal(verifyLegacyIndependence(db,b,{proof:{state:'valid',source:'test-environment'},expiresAt:'2027-02-01T00:00:00.000Z'}),false);
  assert.equal(verifyLegacyIndependence(db,b,{proof,expiresAt:'2027-02-01T00:00:00.000Z'}),true);
  assert.equal(revocationHistory(db,b).state,'clear');
  assert.equal(revocationHistory(db,{...b,issuerId:'unit-2'}).state,'legacy-unattributed');
  assert.equal(revocationHistory(db,a).state,'legacy-unattributed');
  recordProvenRevocation(db,a,'local-crl');
  recordProvenRevocation(db,b,'online-crl');
  assert.equal(rows(db).length,2);
  assert.equal(revocationHistory(db,a).state,'revoked');
  assert.equal(revocationHistory(db,b).state,'revoked');
  assert.equal(verifyLegacyIndependence(db,b,{proof,expiresAt:'2027-02-01T00:00:00.000Z'}),false);
  assert.equal(revocationHistory(db,{...a,environment:'simulation',issuerId:'unit-2'}).state,'revoked');
  db.close();
}

{
  const db = open();
  put(db,'credential_status','unknown');
  put(db,'proven_revocation_fingerprint',a.fingerprint.match(/../g).join(':'));
  preserveLegacyRevocation(db);
  assert.deepEqual(revocationHistory(db,a),{state:'revoked',legacy:true});
  assert.equal(revocationHistory(db,b).state,'clear');
  assert.equal(rows(db).length,0);
  recordProvenRevocation(db,a,'legacy-fingerprint');
  recordProvenRevocation(db,b,'local-crl');
  recordComplianceCredentialStatus(db,{state:'unknown',scope:c});
  assert.equal(revocationHistory(db,a).state,'revoked');
  assert.equal(revocationHistory(db,b).state,'revoked');
  assert.equal(revocationHistory(db,c).state,'clear');
  assert.equal(rows(db).length,2);
  db.close();
}

{
  const db = open();
  put(db,'credential_status','revoked');
  put(db,'credential_checked_at','2026-11-01T00:00:00.000Z');
  const dates={proof:{state:'valid',source:'online-crl'},enrolledAt:'2026-11-05T00:00:00.000Z'};
  assert.equal(verifyLegacyIndependence(db,b,{...dates,validFrom:'2026-10-01T00:00:00.000Z'}),false);
  assert.equal(verifyLegacyIndependence(db,b,{...dates,renewedKeyAt:'2026-11-04T00:00:00.000Z'}),true);
  assert.equal(revocationHistory(db,a).state,'legacy-unattributed');
  db.close();
}
console.log('PASS: legacy status and singleton evidence, no random attribution, independent renewal, and multiple immutable SHA-256 revocations.');
