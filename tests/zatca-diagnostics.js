import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';
import { createZatcaDiagnostics } from '../server/zatca/diagnostics.js';
import { publicDiagnosticAddress, requestDiagnosticLink } from '../server/zatca/diagnostics-network.js';
import { assertLocalPath } from '../server/zatca/diagnostics-local.js';
import { verifyWindowsCertificate } from '../server/zatca/windows-certificate.js';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-zatca-diagnostics-'));
const env = { LOCALAPPDATA: dir };
const pki = diagnosticPki();
const b64 = data => Buffer.from(data).toString('base64');
const calls = [];
const source = async (uri, { kind }) => {
  calls.push({ uri, kind });
  if (kind === 'ocsp') return { status: 405 };
  if (uri.startsWith('https:')) throw Object.assign(new Error('simulated certificate failure'), { code: 'CERT_HAS_EXPIRED' });
  if (uri.startsWith('http:')) throw Object.assign(new Error('simulated network loss'), { code: 'ENETUNREACH' });
  return { items: [kind === 'issuer' ? pki.ca.raw : pki.makeCrl()] };
};
const run = createZatcaDiagnostics({ store: { load: async () => structuredClone(pki.stored) }, env, requestLink: source, anchors: () => [] });
const resultPath = report => path.join(dir, 'Almuhtariz-Diagnostics', 'zatca-production', report.id);

try {
  const noConsent = await run();
  assert.deepEqual(calls, []);
  assert.equal(noConsent.status, 'unavailable');
  assert.equal(noConsent.certificate.aia.length, 4);
  assert.equal(noConsent.certificate.cdp.length, 3);
  assert.equal(noConsent.attempts.filter(row => row.code === 'NO_CONSENT').length, 7);

  const partial = await run({ issuer: b64(pki.ca.raw), issuerPin: pki.pin });
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.files, ['production_csid.pem', 'issuer.pem']);
  const retry = await run({ previous: partial.id, issuerPin: pki.pin, crl: b64(pki.makeCrl()) });
  assert.equal(retry.status, 'full');
  assert.equal(retry.previous, partial.id);
  assert.deepEqual(await fs.readFile(path.join(resultPath(retry), 'current.crl')), pki.makeCrl());
  assert.match(await fs.readFile(path.join(resultPath(partial), 'letter-to-zatca-ar.txt'), 'utf8'), /current\.crl/);

  const fetched = await run({ network: true, issuerPin: pki.pin });
  assert.equal(fetched.status, 'full');
  assert.equal(calls.length, 7);
  assert.ok(fetched.attempts.some(row => row.code === 'OCSP_REACHABLE'));
  assert.ok(fetched.attempts.some(row => row.code === 'TLS'));
  assert.ok(fetched.attempts.some(row => row.code === 'ENETUNREACH'));
  const saved = await fs.readFile(path.join(resultPath(fetched), 'report.json'), 'utf8');
  assert.doesNotMatch(saved, /ISOLATED-SECRET-MUST-NOT-LEAK|test-request|binarySecurityToken/);

  const timedOut = createZatcaDiagnostics({ store: { load: async () => pki.stored }, env, anchors: () => [],
    requestLink: async () => { throw Object.assign(new Error('simulated endpoint timeout'), { code: 'ETIMEDOUT' }); },
    verifyWindows: async () => ({ state: 'unknown', code: 'WINDOWS_CHAIN_TIMEOUT' }) });
  const timeoutReport = await timedOut({ network: true });
  assert.equal(timeoutReport.status, 'unavailable');
  assert.deepEqual(timeoutReport.files, ['production_csid.pem']);
  for (const kind of ['crl', 'ocsp']) {
    assert.ok(timeoutReport.attempts.some(row => row.kind === kind && row.code === 'ETIMEDOUT'));
  }
  assert.ok(timeoutReport.attempts.some(row => row.code === 'WINDOWS_CHAIN_TIMEOUT'));

  for (const [crl, code] of [[pki.makeCrl({ expired: true }), 'CRL_EXPIRED'], [pki.makeCrl({ wrongSignature: true }), 'CRL_SIGNATURE'], [Buffer.from('unrelated'), 'CRL_FORMAT']]) {
    const invalid = await run({ issuer: b64(pki.ca.raw), issuerPin: pki.pin, crl: b64(crl) });
    assert.equal(invalid.status, 'partial');
    assert.ok(invalid.attempts.some(row => row.code === code));
    await assert.rejects(() => fs.access(path.join(resultPath(invalid), 'current.crl')), { code: 'ENOENT' });
  }
  const revoked = await run({ issuer: b64(pki.ca.raw), issuerPin: pki.pin, crl: b64(pki.makeCrl({ revoked: true })) });
  assert.match(revoked.certificateState, /ملغاة/);
  const mismatch = await run({ issuer: b64(pki.otherCa.raw), issuerPin: pki.pin, crl: b64(pki.makeCrl()) });
  assert.equal(mismatch.status, 'unavailable');
  assert.ok(mismatch.attempts.some(row => row.code === 'ISSUER_MISMATCH'));
  const untrusted = await run({ issuer: b64(pki.ca.raw), crl: b64(pki.makeCrl()) });
  assert.equal(untrusted.status, 'unavailable');
  assert.deepEqual(untrusted.files, ['production_csid.pem']);

  const rooted = createZatcaDiagnostics({ store: { load: async () => pki.stored }, env, anchors: () => [pki.root] });
  assert.equal((await rooted({ issuer: b64(pki.ca.raw), crl: b64(pki.makeCrl()) })).status, 'full');
  const absent = await createZatcaDiagnostics({ store: { load: async () => ({}) }, env })();
  assert.equal(absent.status, 'missing');
  assert.ok(absent.attempts.some(row => row.code === 'NO_PRODUCTION_CERT'));
  const broken = await createZatcaDiagnostics({ store: { load: async () => ({ ...pki.stored, certificate_pem: pki.otherCa.toString() }) }, env })();
  assert.ok(broken.attempts.some(row => row.code === 'CREDENTIAL_MISMATCH'));
  const outdated = diagnosticPki({ expired: true });
  const expired = await createZatcaDiagnostics({ store: { load: async () => outdated.stored }, env })({ issuerPin: outdated.pin, issuer: b64(outdated.ca.raw), crl: b64(outdated.makeCrl()) });
  assert.equal(expired.status, 'full');
  assert.match(expired.certificateState, /منتهية/);

  const ldap = diagnosticPki({ hostless: true });
  let nativeCalls = 0;
  const hostless = createZatcaDiagnostics({ store: { load: async () => ldap.stored }, env, anchors: () => [],
    verifyWindows: async leaf => {
      assert.ok(leaf.raw.equals(ldap.leaf.raw));
      nativeCalls++;
      return { state: 'valid', source: 'windows-chain' };
    } });
  await hostless();
  await hostless({ network: true, issuerPin: ldap.pin });
  assert.equal(nativeCalls, 0);
  const native = await hostless({ network: true });
  assert.equal(nativeCalls, 1);
  assert.equal(native.attempts.filter(row => row.code === 'LDAP_NO_HOST').length, 2);
  assert.ok(native.attempts.some(row => row.code === 'WINDOWS_CHAIN_VALID'));
  assert.match(native.certificateState, /سارية وفق تحقق Windows/);
  assert.deepEqual(native.files, ['production_csid.pem']);
  if (process.platform === 'win32') {
    const untrustedRoot = await verifyWindowsCertificate(ldap.root);
    assert.equal(untrustedRoot.state, 'unknown');
    assert.equal(untrustedRoot.code, 'WINDOWS_CHAIN_UNVERIFIED');
    assert.match(untrustedRoot.flags, /UntrustedRoot/);
  }

  for (const address of ['127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '::1', '::ffff:7f00:1', 'fc00::42', '2001:db8::2']) assert.equal(publicDiagnosticAddress(address), false);
  assert.equal(publicDiagnosticAddress('8.8.8.8'), true);
  assert.equal(publicDiagnosticAddress('2606:4700:4700::1111'), true);
  await assert.rejects(() => requestDiagnosticLink('https://pki.example.org/list', { kind: 'crl', resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }] }), { code: 'BLOCKED_ADDRESS' });
  await assert.rejects(() => requestDiagnosticLink('https://user:password@pki.example.org/', { kind: 'issuer' }), { code: 'BLOCKED_URL' });
  await assert.rejects(() => requestDiagnosticLink('http://127.0.0.1:18080/list', { kind: 'crl' }), { code: 'BLOCKED_PORT' });
  if (process.platform === 'win32') await assert.rejects(() => assertLocalPath('\\\\remote.invalid\\shared\\issuer.pem', env), { code: 'LOCAL_NETWORK_PATH' });
  console.log('PASS: diagnostics full, partial, retry, no consent, network loss, missing or mismatched credential, Windows root chain, signed CRL validity, revocation and public-only destinations');
} finally {
  assert.ok(path.basename(dir).startsWith('almuhtariz-zatca-diagnostics-') && path.dirname(dir) === path.resolve(os.tmpdir()));
  await fs.rm(dir, { recursive: true, force: true });
}
