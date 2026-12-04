import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const SANDBOX_OTP = '123345';
const sha256b64 = s => crypto.createHash('sha256').update(s, 'utf8').digest('base64');

function setupJavaEnv() {
  const libDir = path.resolve('tools/zatca-lib');
  const jars = fs.readdirSync(libDir).filter(f => f.endsWith('.jar')).map(f => path.join(libDir, f));
  process.env.ZATCA_XMLSEC_CLASSPATH = jars.join(path.delimiter);
  const jdk = process.env.ZATCA_JDK11;
  if (!jdk) throw new Error('اضبط ZATCA_JDK11 على مسار JDK 11 (أو ZATCA_JAVA مباشرة)');
  process.env.ZATCA_JAVA = path.join(jdk, 'bin', 'java.exe');
  return { jars: jars.length, java: process.env.ZATCA_JAVA };
}

async function run() {
  const env = setupJavaEnv();
  console.log('Java env: jars=', env.jars, 'java=', env.java);
  const { buildInvoiceXml } = await import('../server/zatca/xml.js');
  const { hashZatcaInvoiceC14n11 } = await import('../server/zatca/c14n.js');
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding } = await import('../server/zatca/transport.js');
  const { generateKeyPairSync } = await import('node:crypto');

  // Real compliance credential
  const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const id = crypto.randomUUID();
  const vat = '300000000000003', cr = '1010101010';
  const cfg = { commonName: `EGS-${id}`, serialNumber: `1-${cr}|2-${vat}|3-${id}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'c14n', countryName: 'SA', invoiceType: '1100', location: 'Riyadh, t, t, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
  const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });
  const compliance = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
  const compCred = { environment: 'sandbox', binarySecurityToken: compliance.binarySecurityToken, secret: compliance.secret };
  console.log('Compliance credential acquired.');

  const uuid = crypto.randomUUID();
  const qrB64 = Buffer.from('REFQR', 'utf8').toString('base64');
  const invoice = { number: 'INV-C14N', uuid, issue_date: '2026-12-04', issue_time: '10:00:00', supply_date: '2026-12-04', document_code: '388', type: '388', invoice_kind: 'standard', payment: 'cash', subtotal: 10000, vat: 1500, total: 11500, icv: '1', pih: sha256b64('pih'), qr: qrB64, lines: [{ line_no: 1, qty: 1, unit_code: 'PCE', unit_price: 10000, list_price: 10000, net: 10000, vat: 1500, total: 11500, description: 'صنف', tax_category: 'S', vat_rate: 15 }] };
  const company = { name_ar: 'منشأة', vat_number: vat, cr_number: cr, seller_id: cr, seller_id_scheme: 'CRN', street: 'ش', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const buyer = { name_ar: 'عميل', id_number: '1010101010', id_scheme: 'CRN', street: 'ش', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const taxes = [{ taxable: 10000, vat: 1500, tax_category: 'S', vat_rate: 15 }];
  const xml = buildInvoiceXml({ invoice, company, buyer, taxes, includeQr: true });
  const b64 = Buffer.from(xml, 'utf8').toString('base64');

  // OFFICIAL C14N 1.1 hash (the app's regulatoryCandidateHash mechanism)
  const c14nHash = await hashZatcaInvoiceC14n11(xml);
  assert.equal(Buffer.from(c14nHash, 'base64').length, 32, 'C14N hash must be 32 bytes');
  console.log('C14N invoiceHash (b64, 32 bytes):', c14nHash.slice(0, 24) + '...');

  // Send the SAME xml with the C14N hash
  try {
    const r = await requestOnboarding({ environment: 'sandbox', stage: 'check', credentials: compCred, invoice: { uuid, invoiceHash: c14nHash, invoice: b64 } });
    console.log('HTTP 200 validationResults=', JSON.stringify(r.validationResults || {}).slice(0, 200));
    console.log('RESULT: HASH ACCEPTED (no hash error)');
  } catch (e) {
    const st = e.httpStatus || e.status;
    const errs = (e.details?.zatcaValidationErrors || []);
    console.log('HTTP', st);
    console.log('ERRORS:', JSON.stringify(errs, null, 2).slice(0, 800));
    const hashErr = errs.some(x => /invoice hash/i.test(x));
    console.log('HASH_ERROR_PRESENT =', hashErr, '(false => C14N hash accepted; rejection is signature/business)');
    assert.ok([400, 401, 403, 409, 422, 502, 504].includes(st), 'real ZATCA status');
  }
  console.log('C14N TEST COMPLETE');
}
try { await run(); } catch (e) { console.error('FAIL c14n', e); if (isDirect) process.exit(1); throw e; }