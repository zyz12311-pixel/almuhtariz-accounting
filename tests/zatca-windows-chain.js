import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { diagnosticPki } from './fixtures/zatca-diagnostic-pki.js';

assert.equal(process.platform, 'win32');
const pwsh = process.env.ZATCA_QA_PWSH || 'pwsh.exe';
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-native-chain-'));
const keyName = `Almuhtariz-Native-Chain-Test-${randomUUID()}`;
const savedExecFile = childProcess.execFile;
const run = promisify(savedExecFile);
const fixtures = new Map(), crls = new Map(), requests = new Set(), outcomes = [];
const server = http.createServer((request, response) => {
  requests.add(request.url);
  const crl = crls.get(request.url);
  if (!crl) return response.writeHead(503).end();
  response.writeHead(200, { 'content-type': 'application/pkix-crl' }).end(crl);
});

// Use the real Windows chain engine with a process-local QA root. Node redirects
// only this subprocess so the production trust policy and system stores stay intact.
function execFile(file, args, options, callback) {
  const root = fixtures.get(options?.env?.ALMUHTARIZ_PUBLIC_CERTIFICATE);
  if (!root) return savedExecFile(file, args, options, callback);
  assert.match(args.at(-1), /\$valid = \$chain\.Build\(\$leaf\)/);
  const script = args.at(-1).replace('$valid = $chain.Build($leaf)', `
    $chain.ChainPolicy.TrustMode = 'CustomRootTrust'
    $root = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
      [Convert]::FromBase64String($env:ZATCA_QA_ROOT))
    [void] $chain.ChainPolicy.CustomTrustStore.Add($root)
    $valid = $chain.Build($leaf)
  `);
  return savedExecFile(pwsh, [...args.slice(0, -1), script], {
    ...options, env: { ...options.env, ZATCA_QA_ROOT: root },
  }, (error, stdout, stderr) => {
    outcomes.push({ stdout: stdout.trim(), error: error?.message });
    callback(error, stdout, stderr);
  });
}
execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
});
childProcess.execFile = execFile;
syncBuiltinESMExports();

let removeKey;
try {
  await run(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
    "if ($PSVersionTable.PSVersion.Major -lt 7) { exit 1 }"], { windowsHide: true });
  const { certificateRevocationEvidence, installedRevocationFiles } = await import('../server/zatca/revocation.js');
  const { prepareOperatingStamp, archivedSigningCertificate } = await import('../server/zatca/runtime-sdk.js');
  const { generateKey, deleteKey, getPublicKeySpki } = await import('../server/zatca/windows-ksp.js');
  const { buildInvoiceXml } = await import('../server/zatca/xml.js');
  process.env.LOCALAPPDATA = profile;
  for (const name of ['ISSUER_CA', 'CRL', 'ONLINE_ISSUER_SHA256']) delete process.env[`ZATCA_PRODUCTION_${name}`];
  const { issuer, crl } = installedRevocationFiles('production');
  await assert.rejects(fs.access(issuer), { code: 'ENOENT' });
  await assert.rejects(fs.access(crl), { code: 'ENOENT' });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  removeKey = () => deleteKey(keyName);
  await generateKey(keyName, { production: true });
  const publicKey = createPublicKey({ key: await getPublicKeySpki(keyName), format: 'der', type: 'spki' });

  for (const [scenario, expected] of [['current', 'valid'], ['revoked', 'revoked'], ['unavailable', 'unknown']]) {
    const pathname = `/${randomUUID()}.crl`;
    const revocationUrl = `http://127.0.0.1:${server.address().port}${pathname}`;
    const pki = diagnosticPki({ publicKey, hostless: true, directIssuer: true, revocationUrl });
    fixtures.set(pki.leaf.raw.toString('base64'), pki.ca.raw.toString('base64'));
    if (scenario !== 'unavailable') crls.set(pathname, pki.makeCrl({ revoked: scenario === 'revoked' }));

    const check = () => certificateRevocationEvidence(pki.leaf, 'production');
    const result = await prepareOperatingStamp({ keyName, certificatePem: pki.leaf.toString(), environment: 'production' }, check);
    assert.equal(result.state, expected, JSON.stringify(outcomes.at(-1)));
    assert.ok(requests.has(pathname), 'Windows must request the certificate’s signed CRL');
    if (expected !== 'valid') {
      assert.equal(result.stamp, undefined);
      if (expected === 'revoked') assert.equal(result.source, 'windows-chain');
      else assert.match(outcomes.at(-1).stdout, /RevocationStatusUnknown|OfflineRevocation/);
      continue;
    }

    assert.equal(result.source, 'windows-chain');
    const verifier = path.join(profile, 'validation-fixture.cjs');
    const config = path.join(profile, 'sdk-command.json');
    await fs.writeFile(verifier, `
      require('node:assert/strict').match(require('node:fs').readFileSync(process.argv[2], 'utf8'), /SignatureValue/);
      for (const check of ['XSD', 'EN', 'KSA', 'PIH']) console.log('[' + check + '] validation result: PASSED');
      console.log('GLOBAL VALIDATION RESULT = PASSED');
    `);
    await fs.writeFile(config, JSON.stringify({ executable: process.execPath, arguments: [verifier, '{invoice}'] }));
    process.env.ZATCA_SDK_COMMAND_CONFIG = config;
    const invoiceXml = buildInvoiceXml({
      company: { name_ar: 'Native chain QA', vat_number: '300000000000003' }, taxes: [],
      invoice: { number: '1', uuid: randomUUID(), issue_date: '2026-12-12', issue_time: '12:00:00',
        document_code: '388', invoice_kind: 'simplified', icv: 1, pih: 'test', payment: 'cash',
        vat: 150, subtotal: 1000, total: 1150, lines: [] },
    });
    const checksBeforeStamp = outcomes.length;
    const signed = await result.stamp({ invoiceXml });
    assert.equal(outcomes.length, checksBeforeStamp + 1, 'Stamp must recheck Windows evidence');
    assert.equal(archivedSigningCertificate(signed.xml), pki.leaf.toString());
    const signature = signed.xml.match(/<(?:\w+:)?SignatureValue[^>]*>([^<]+)<\//)?.[1];
    assert.ok(signature && verify('sha256', Buffer.from(signed.invoiceHash, 'base64'), publicKey, Buffer.from(signature, 'base64')));
  }
  console.log('PASS: native Windows CRL success, revocation and unavailable distribution without local CRL files or pin; successful proof produced a verified KSP stamp');
} finally {
  childProcess.execFile = savedExecFile;
  syncBuiltinESMExports();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  try { await removeKey?.(); } finally { await fs.rm(profile, { recursive: true, force: true }); }
}
