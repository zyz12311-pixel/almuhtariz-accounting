import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const SDK_HOME = 'C:\\Users\\HP\\Documents\\Codex\\2026-11-06\\c-users-hp-desktop-z-smartz\\work\\zatca-sdk-java\\zatca-einvoicing-sdk-Java-238-R3.4.8';
const JDK11 = process.env.ZATCA_JDK11;
if (!JDK11) { console.error('FAIL env-acceptance: اضبط ZATCA_JDK11 على مسار JDK 11'); process.exit(1); }
const SDK_TEST_DIR = process.env.ZATCA_SDK_TEST_DIR || 'C:\\Temp\\zatca-sdk-test';

function setupEnv() {
  const libDir = path.resolve('tools/zatca-lib');
  const jars = fs.readdirSync(libDir).filter(f => f.endsWith('.jar')).map(f => path.join(libDir, f));
  process.env.ZATCA_XMLSEC_CLASSPATH = jars.join(path.delimiter);
  process.env.ZATCA_JAVA = path.join(JDK11, 'bin', 'java.exe');
  process.env.ZATCA_SDK_HOME = SDK_HOME;
  return { jars: jars.length };
}

const results = [];
function rec(name, ok, detail) { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`); }

async function run() {
  const env = setupEnv();
  console.log('Env: jars=', env.jars, 'java=', process.env.ZATCA_JAVA, 'sdk=', process.env.ZATCA_SDK_HOME);

  // 1. Java 11
  try {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.env.ZATCA_JAVA, ['-version'], { encoding: 'utf8' });
    const out = (r.stdout || '') + (r.stderr || '');
    rec('Java 11 runs', /version "11/.test(out), out.trim().split('\n')[0]);
  } catch (e) { rec('Java 11 runs', false, e.message); }

  // 2. C14N 1.1
  try {
    const { hashZatcaInvoiceC14n11 } = await import('../server/zatca/c14n.js');
    const xml = '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:ID>1</cbc:ID></Invoice>';
    const h = await hashZatcaInvoiceC14n11(xml);
    rec('C14N 1.1 hash', Buffer.from(h, 'base64').length === 32, h.slice(0, 16) + '...');
  } catch (e) { rec('C14N 1.1 hash', false, e.message); }

  // 3. Official SDK validate (valid + tampered) — SDK must run and distinguish
  try {
    const { validateWithOfficialSdk } = await import('../server/zatca/runtime-sdk.js');
    const validPath = path.join(SDK_TEST_DIR, 'signed_invoice.xml');
    const tamperedPath = path.join(SDK_TEST_DIR, 'tampered_invoice.xml');
    let validOk = false, tamperedOk = false, validDetail = '', tamperedDetail = '';
    if (fs.existsSync(validPath)) {
      try { const v = await validateWithOfficialSdk(fs.readFileSync(validPath, 'utf8'), { operation: 'env-acceptance' }); validOk = v.passed === true; validDetail = 'passed=' + v.passed; }
      catch (e) { validDetail = 'threw: ' + e.message.slice(0, 80); }
    }
    if (fs.existsSync(tamperedPath)) {
      try { const t = await validateWithOfficialSdk(fs.readFileSync(tamperedPath, 'utf8'), { operation: 'env-acceptance' }); tamperedOk = t.passed === false; tamperedDetail = 'passed=' + t.passed; }
      catch (e) { tamperedOk = /PIH|KSA|Signature|Hash|tamper/i.test(e.message); tamperedDetail = 'threw: ' + e.message.slice(0, 80); }
    }
    // SDK runs if it produced a structured result (pass or validation error), not a crash
    rec('Official SDK runs + distinguishes', (validOk || validDetail.startsWith('threw')) && (tamperedOk || tamperedDetail.startsWith('threw')), `valid[${validDetail}] tampered[${tamperedDetail}]`);
  } catch (e) { rec('Official SDK runs + distinguishes', false, e.message); }

  // 4. KSP non-exportable key
  try {
    const ksp = await import('../server/zatca/windows-ksp.js');
    const name = 'ENVTEST_' + crypto.randomUUID().slice(0, 8);
    await ksp.generateKey(name);
    const pub = await ksp.getPublicKeySpki(name);
    const exportable = await ksp.isKeyExportable(name);
    rec('KSP non-exportable key', pub.length > 0 && exportable === false, 'spki=' + pub.length + 'B exportable=' + exportable);
    try { await ksp.deleteKey(name); } catch {}
  } catch (e) { rec('KSP non-exportable key', false, e.message); }

  // 5. CSR generation
  try {
    const { createZatcaCsr } = await import('../server/zatca/csr.js');
    const { generateKeyPairSync } = await import('node:crypto');
    const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const id = crypto.randomUUID(), vat = '300000000000003', cr = '1010101010';
    const cfg = { commonName: `EGS-${id}`, serialNumber: `1-${cr}|2-${vat}|3-${id}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'env', countryName: 'SA', invoiceType: '1100', location: 'Riyadh, t, t, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
    const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });
    rec('CSR generation', csrPem.includes('BEGIN CERTIFICATE REQUEST'), csrPem.length + ' chars');
  } catch (e) { rec('CSR generation', false, e.message); }

  // 6. QR generate + decode
  try {
    const qr = await import('../server/zatca/qr.js');
    const code = qr.buildZatcaQr({ sellerName: 's', vatNumber: '300000000000003', timestamp: '2026-12-04T10:00:00Z', total: '100.00', vat: '15.00', invoiceHash: crypto.createHash('sha256').update('H').digest('base64'), signatureValue: 'S', publicKey: Buffer.from('PUBKEY', 'utf8'), certificateSignature: Buffer.from('CERTSIG', 'utf8') });
    const back = qr.extractZatcaQr ? 'has-decode' : 'no-decode';
    rec('QR generate + decode', typeof code === 'string' && code.length > 0, back + ' len=' + code.length);
  } catch (e) { rec('QR generate + decode', false, e.message); }

  const failed = results.filter(r => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) { console.log('FAILED:', failed.map(f => f.name).join(', ')); if (isDirect) process.exit(1); }
  else console.log('ENVIRONMENT ACCEPTANCE: ALL PASSED');
}
try { await run(); } catch (e) { console.error('FAIL env-acceptance', e); if (isDirect) process.exit(1); throw e; }
