import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';
import { certificateRevocationEvidence, installedRevocationFiles } from '../server/zatca/revocation.js';
import { certificateDetails } from '../server/zatca/diagnostics-certificate.js';
import { prepareOperatingStamp, archivedSigningCertificate } from '../server/zatca/runtime-sdk.js';
import { generateKey, deleteKey, getPublicKeySpki } from '../server/zatca/windows-ksp.js';
import { buildInvoiceXml } from '../server/zatca/xml.js';

assert.equal(process.platform, 'win32');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted', 'Use a disposable Windows runner for test CA enrollment');
const run = promisify(execFile);
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const certutil = (args) => run(path.join(system, 'certutil.exe'), args, { windowsHide: true, timeout: 30_000 });
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-native-chain-'));
const keyName = 'Almuhtariz-Native-Chain-Test-' + randomUUID();
const crls = new Map();
const requests = new Set();
const added = [];
const server = http.createServer((request, response) => {
  requests.add(request.url);
  const crl = crls.get(request.url);
  if (!crl) return response.writeHead(503).end();
  response.writeHead(200, { 'content-type': 'application/pkix-crl' }).end(crl);
});

async function addTestObject(store, bytes) {
  const hash = createHash('sha1').update(bytes).digest('hex');
  const file = path.join(profile, hash + (store === 'Root' ? '.cer' : '.crl'));
  await fs.writeFile(file, bytes);
  await certutil(['-f', '-addstore', store, file]);
  added.push({ store, hash });
}

let keyGenerated = false;
try {
  const { stdout: version } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '$PSVersionTable.PSVersion.ToString()'], { windowsHide: true, timeout: 15_000 });
  assert.match(version.trim(), /^5\.1\./);
  console.log('Native certificate subprocess: Windows PowerShell ' + version.trim());
  process.env.LOCALAPPDATA = profile;
  for (const name of ['ISSUER_CA', 'CRL', 'ONLINE_ISSUER_SHA256']) delete process.env['ZATCA_PRODUCTION_' + name];
  const { issuer, crl } = installedRevocationFiles('production');
  await assert.rejects(fs.access(issuer), { code: 'ENOENT' });
  await assert.rejects(fs.access(crl), { code: 'ENOENT' });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  await generateKey(keyName, { production: true });
  keyGenerated = true;
  const publicKey = createPublicKey({ key: await getPublicKeySpki(keyName), format: 'der', type: 'spki' });

  const scenarios = [
    { label: 'current HTTP CRL', state: 'valid' },
    { label: 'revoked by HTTP CRL', state: 'revoked' },
    { label: 'unavailable HTTP CRL', state: 'verification-unavailable' },
    { label: 'LDAP only, no reachable evidence', state: 'verification-unavailable', ldapOnly: true },
    { label: 'LDAP only, issuer absent from Windows', state: 'incomplete-chain', ldapOnly: true, missingIssuer: true },
    { label: 'LDAP only, signed CRL in Windows CA store', state: 'valid', ldapOnly: true, windowsStore: true },
  ];

  for (const scenario of scenarios) {
    const pathname = '/' + randomUUID() + '.crl';
    const revocationUrl = scenario.ldapOnly ? undefined : 'http://127.0.0.1:' + server.address().port + pathname;
    const pki = diagnosticPki({ publicKey, hostless: true, directIssuer: true, revocationUrl,
      issuerName: 'Almuhtariz QA CA ' + randomUUID() });
    if (scenario.ldapOnly) {
      const { aia, cdp } = certificateDetails(pki.leaf);
      assert.ok(aia.length && cdp.length);
      assert.ok([...cdp, ...aia.map(item => item.uri)].every(uri => uri?.startsWith('ldap:///')));
    }
    assert.ok(pki.leaf.verify(pki.ca.publicKey));

    // Enroll the synthetic issuer through native Windows stores on the disposable
    // runner. Application code continues to invoke the original PowerShell script.
    if (!scenario.missingIssuer) await addTestObject('Root', pki.ca.raw);
    if (scenario.windowsStore) await addTestObject('CA', pki.makeCrl());
    if (revocationUrl && scenario.state !== 'verification-unavailable') crls.set(pathname, pki.makeCrl({ revoked: scenario.state === 'revoked' }));

    let checks = 0;
    const check = () => {
      checks++;
      return certificateRevocationEvidence(pki.leaf, 'production');
    };
    const result = await prepareOperatingStamp({ keyName, certificatePem: pki.leaf.toString(), environment: 'production' }, check);
    const context = scenario.label + ': ' + JSON.stringify(result);
    assert.equal(result.state, scenario.state, context);
    if (revocationUrl) assert.ok(requests.has(pathname), context);
    if (scenario.state === 'verification-unavailable') {
      assert.equal(result.stamp, undefined, context);
      assert.equal(result.code, 'WINDOWS_CHAIN_UNVERIFIED', context);
      assert.match(result.flags || '', /RevocationStatusUnknown|OfflineRevocation/, context);
      assert.doesNotMatch(result.flags, /PartialChain|UntrustedRoot/, context);
    } else if (scenario.missingIssuer) {
      assert.equal(result.stamp, undefined, context);
      assert.match(result.flags || '', /PartialChain/, context);
    } else {
      assert.equal(result.source, 'windows-chain', context);
      if (scenario.state === 'revoked') assert.equal(result.stamp, undefined, context);
    }
    if (scenario.state === 'valid' && revocationUrl) {
      const verifier = path.join(profile, 'validation-fixture.cjs');
      const config = path.join(profile, 'sdk-command.json');
      await fs.writeFile(verifier, [
        "require('node:assert/strict').match(require('node:fs').readFileSync(process.argv[2], 'utf8'), /SignatureValue/);",
        "for (const check of ['XSD', 'EN', 'KSA', 'PIH']) console.log('[' + check + '] validation result: PASSED');",
        "console.log('GLOBAL VALIDATION RESULT = PASSED');",
      ].join('\n'));
      await fs.writeFile(config, JSON.stringify({ executable: process.execPath, arguments: [verifier, '{invoice}'] }));
      process.env.ZATCA_SDK_COMMAND_CONFIG = config;
      const invoiceXml = buildInvoiceXml({
        company: { name_ar: 'Native chain QA', vat_number: '300000000000003' }, taxes: [],
        invoice: { number: '1', uuid: randomUUID(), issue_date: '2026-12-12', issue_time: '12:00:00',
          document_code: '388', invoice_kind: 'simplified', icv: 1, pih: 'test', payment: 'cash',
          vat: 150, subtotal: 1000, total: 1150, lines: [] },
      });
      const signed = await result.stamp({ invoiceXml });
      assert.equal(checks, 2, 'Stamp must recheck Windows evidence');
      assert.equal(archivedSigningCertificate(signed.xml), pki.leaf.toString());
      const signature = signed.xml.match(/<(?:\w+:)?SignatureValue[^>]*>([^<]+)<\//)?.[1];
      assert.ok(signature && verify('sha256', Buffer.from(signed.invoiceHash, 'base64'), publicKey, Buffer.from(signature, 'base64')));
    }
    console.log('PASS: ' + context);
  }
} finally {
  if (server.listening) await new Promise(resolve => server.close(resolve));
  const cleanup = [
    ...added.reverse().map(({ store, hash }) => certutil(['-delstore', store, hash])),
    ...(keyGenerated ? [deleteKey(keyName)] : []),
    fs.rm(profile, { recursive: true, force: true }),
  ];
  const errors = (await Promise.allSettled(cleanup)).filter(result => result.status === 'rejected');
  if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Windows test fixture cleanup failed');
}
