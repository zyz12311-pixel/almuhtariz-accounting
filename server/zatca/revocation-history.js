import { tx } from '../db.js';

const migrationKey = 'revocation_history_initialized';
const legacyKey = 'revocation_legacy_evidence';
const verifiedSources = new Set(['local-crl', 'online-crl', 'windows-chain']);
const fingerprint = value => {
  const hex = typeof value === 'string' ? value.replaceAll(':', '').toLowerCase() : '';
  return /^[a-f\d]{64}$/.test(hex) ? hex : null;
};
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const read = (db, key) => db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key)?.value;
const add = (db, key, value) => db.prepare('INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING').run(key, value);

export function revocationScopeKey(scope) {
  const hash = fingerprint(scope?.fingerprint);
  if (!hash || !['simulation', 'production', 'sandbox', 'development'].includes(scope.environment) ||
      typeof scope.issuerId !== 'string' || !scope.issuerId || scope.issuerId.length > 128) return null;
  return JSON.stringify([scope.environment, scope.issuerId, hash]);
}

const provenPrefix = scope => 'revoked_certificate:' + fingerprint(scope.fingerprint) + ':';

function legacyEvidence(db) {
  const singleton = fingerprint(read(db, 'proven_revocation_fingerprint'));
  if (singleton) return { fingerprint: singleton };
  if (read(db, 'credential_status') === 'revoked') {
    return { checkedAt: instant(read(db, 'credential_checked_at')), expiresAt: instant(read(db, 'credential_expires_at')) };
  }
  return null;
}

// Save the old record before changing the display status. A timestamp or expiry is never
// used to assert that a specific fingerprint was revoked.
export function preserveLegacyRevocation(db) {
  if (read(db, migrationKey)) return;
  tx(db, () => {
    if (read(db, migrationKey)) return;
    const legacy = legacyEvidence(db);
    if (legacy) add(db, legacyKey, JSON.stringify(legacy));
    add(db, migrationKey, '1');
  });
}

export function revocationHistory(db, scope) {
  const key = revocationScopeKey(scope);
  if (!key) return { state: 'unavailable' };
  // Preserve the scope of the observation. Moving the identical DER certificate to another
  // scope cannot make it an independent credential.
  if (db.prepare('SELECT 1 FROM compliance_state WHERE key GLOB ? LIMIT 1').get(provenPrefix(scope) + '*')) return { state: 'revoked' };
  const legacy = read(db, migrationKey) ? JSON.parse(read(db, legacyKey) || 'null') : legacyEvidence(db);
  if (!legacy) return { state: 'clear' };
  if (legacy.fingerprint) return fingerprint(scope.fingerprint) === legacy.fingerprint ? { state: 'revoked', legacy: true } : { state: 'clear' };
  if (read(db, 'revocation_legacy_distinct:' + key)) return { state: 'clear' };
  return { state: 'legacy-unattributed', ...legacy };
}

export function recordProvenRevocation(db, scope, source, authorityEvidence) {
  const key = revocationScopeKey(scope);
  if (!key || (!['legacy-fingerprint','authority-auth-response'].includes(source) && !verifiedSources.has(source))) return;
  preserveLegacyRevocation(db);
  add(db, provenPrefix(scope) + key, JSON.stringify({
    source, recordedAt: new Date().toISOString(), ...(source === 'authority-auth-response' && { authorityEvidence }),
  }));
}

export function verifyLegacyIndependence(db, scope, { proof, validFrom, expiresAt, enrolledAt, renewedKeyAt }) {
  const key = revocationScopeKey(scope);
  if (!key || proof?.state !== 'valid' || !verifiedSources.has(proof.source)) return false;
  preserveLegacyRevocation(db);
  const history = revocationHistory(db, scope);
  if (history.state !== 'legacy-unattributed') return history.state === 'clear';
  const expiry = instant(expiresAt);
  const differentExpiry = history.expiresAt && expiry && expiry !== history.expiresAt;
  const after = value => Boolean(history.checkedAt && instant(value) && instant(value) > history.checkedAt);
  if (!differentExpiry && !(after(enrolledAt) && (after(validFrom) || after(renewedKeyAt)))) return false;
  add(db, 'revocation_legacy_distinct:' + key, JSON.stringify({ source: proof.source, verifiedAt: new Date().toISOString() }));
  return revocationHistory(db, scope).state === 'clear';
}
