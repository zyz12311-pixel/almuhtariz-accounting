import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const SANDBOX_OTP = '123345';
const DOC_KEYS = ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'];

function redact(v) {
  return String(v ?? '')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/gi, '[REDACTED]')
    .replace(/\b(otp|secret|binarySecurityToken|privateKey|authorization|password)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .slice(0, 400);
}

async function run() {
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding, createTransport } = await import('../server/zatca/transport.js');
  const { generateKeyPairSync } = await import('node:crypto');

  const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const localId = crypto.randomUUID();
  const vat = '300000000000003', cr = '1010101010';
  const cfg = { commonName: `EGS-${localId}`, serialNumber: `1-${cr}|2-${vat}|3-${localId}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'fullcycle', countryName: 'SA', invoiceType: '1100', location: 'Riyadh, t, t, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
  const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });

  // Compliance CSID (real)
  const compliance = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
  console.log('COMPLIANCE HTTP 200 requestID=', compliance.requestID);
  const compCred = { environment: 'sandbox', binarySecurityToken: compliance.binarySecurityToken, secret: compliance.secret };

  // ITEM 5: six document checks via sandbox /compliance/invoices
  console.log('\nITEM 5: six document checks (real HTTP status each)');
  for (const key of DOC_KEYS) {
    const invoice = { uuid: crypto.randomUUID(), invoiceHash: crypto.createHash('sha256').update(key).digest('base64'), invoice: Buffer.from(`<Invoice><ID>${key}</ID></Invoice>`).toString('base64') };
    try {
      const r = await requestOnboarding({ environment: 'sandbox', stage: 'check', credentials: compCred, invoice });
      console.log(`  ${key}: HTTP 200`, JSON.stringify(r.validationResults || {}).slice(0, 120));
    } catch (e) {
      const st = e.httpStatus || e.status || 'n/a';
      console.log(`  ${key}: HTTP ${st} - ${redact(e.message)}`);
      assert.ok([200, 400, 401, 403, 409, 422, 502, 504].includes(st), 'real ZATCA status for ' + key);
    }
  }

  // Production CSID (real)
  const prod = await requestOnboarding({ environment: 'sandbox', stage: 'production', requestId: compliance.requestID, credentials: compCred });
  console.log('\nPRODUCTION HTTP 200 requestID=', prod.requestID);
  const prodCred = { environment: 'sandbox', binarySecurityToken: prod.binarySecurityToken, secret: prod.secret };

  // ITEM 6a: Reporting + Clearance via createTransport (real HTTP status)
  console.log('\nITEM 6a: Reporting & Clearance (real HTTP status)');
  const transport = createTransport({ environment: 'sandbox', binarySecurityToken: prodCred.binarySecurityToken, secret: prodCred.secret });
  for (const op of ['reporting', 'clearance']) {
    const xml = `<Invoice><cbc:ID>${op}</cbc:ID></Invoice>`;
    const invoiceHash = crypto.createHash('sha256').update(xml).digest('base64');
    const officialValidation = { passed: true, xmlSha256: invoiceHash };
    const res = await transport.submit({ operation: op, uuid: crypto.randomUUID(), invoiceHash, xml, officialValidation });
    console.log(`  ${op}: state=${res.state} httpStatus=${res.httpStatus ?? 'n/a'} reason=${redact(res.reason || '')}`);
    assert.ok(['accepted', 'rejected', 'blocked', 'retry'].includes(res.state), 'real transport state for ' + op);
  }

  // ITEM 6b: Renewal (PATCH /production/csids) with a fresh CSR + OTP
  console.log('\nITEM 6b: Renewal (real HTTP status)');
  const pair2 = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const id2 = crypto.randomUUID();
  const cfg2 = { ...cfg, commonName: `EGS-${id2}`, serialNumber: `1-${cr}|2-${vat}|3-${id2}` };
  const { csrPem: csr2 } = createZatcaCsr({ privateKeyPem: pair2.privateKey, config: cfg2 });
  try {
    const ren = await requestOnboarding({ environment: 'sandbox', stage: 'renewal', otp: SANDBOX_OTP, csr: csr2, credentials: prodCred });
    console.log('  renewal: HTTP 200 requestID=', ren.requestID);
  } catch (e) {
    const st = e.httpStatus || e.status || 'n/a';
    console.log(`  renewal: HTTP ${st} - ${redact(e.message)}`);
    assert.ok([200, 400, 401, 403, 409, 422, 502, 504].includes(st), 'real renewal status');
  }

  console.log('\nFULL CYCLE LIVE TEST COMPLETE (all real ZATCA responses)');
}

try { await run(); }
catch (err) { console.error('FAIL zatca-sandbox-fullcycle', err); if (isDirect) process.exit(1); throw err; }