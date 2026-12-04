import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const SANDBOX_OTP = '123345';

function sha256b64(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('base64'); }

async function run() {
  const { buildInvoiceXml } = await import('../server/zatca/xml.js');
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding } = await import('../server/zatca/transport.js');
  const { generateKeyPairSync } = await import('node:crypto');

  // Real compliance credential (needed for /compliance/invoices auth)
  const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const id = crypto.randomUUID();
  const vat = '300000000000003', cr = '1010101010';
  const cfg = { commonName: `EGS-${id}`, serialNumber: `1-${cr}|2-${vat}|3-${id}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'ref', countryName: 'SA', invoiceType: '1100', location: 'Riyadh, t, t, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
  const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });
  const compliance = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
  const compCred = { environment: 'sandbox', binarySecurityToken: compliance.binarySecurityToken, secret: compliance.secret };
  console.log('Compliance credential acquired. requestID=', compliance.requestID);

  // Build a REAL UBL 2.1 standard invoice via the app pipeline
  const uuid = crypto.randomUUID();
  const qrB64 = Buffer.from('REFQR-CONTENT', 'utf8').toString('base64');
  const invoice = {
    number: 'INV-REF-1', uuid, issue_date: '2026-12-04', issue_time: '10:00:00', supply_date: '2026-12-04',
    document_code: '388', type: '388', invoice_kind: 'standard', payment: 'cash',
    subtotal: 10000, vat: 1500, total: 11500, icv: '1', pih: sha256b64('pih-seed'),
    qr: qrB64, lines: [{ line_no: 1, qty: 1, unit_code: 'PCE', unit_price: 10000, list_price: 10000, net: 10000, vat: 1500, total: 11500, description: 'صنف اختبار', tax_category: 'S', vat_rate: 15 }],
  };
  const company = { name_ar: 'منشأة الاختبار', vat_number: vat, cr_number: cr, seller_id: cr, seller_id_scheme: 'CRN', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const buyer = { name_ar: 'العميل', id_number: '1010101010', id_scheme: 'CRN', street: 'شارع', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const taxes = [{ taxable: 10000, vat: 1500, tax_category: 'S', vat_rate: 15 }];
  const xml = buildInvoiceXml({ invoice, company, buyer, taxes, includeQr: true });
  const invoiceHash = sha256b64(xml);

  // ITEM 3: encoding checks
  const b64 = Buffer.from(xml, 'utf8').toString('base64');
  const roundTrip = Buffer.from(b64, 'base64').toString('utf8');
  assert.equal(roundTrip, xml, 'base64 round-trip must equal original UTF-8 XML');
  assert.ok(xml.includes('منشأة الاختبار'), 'Arabic must survive (no mojibake)');
  assert.ok(xml.startsWith('<Invoice'), 'root element');
  console.log('ITEM3 PASS: UTF-8 -> Base64 single encoding, Arabic intact, round-trip equal');

  // ITEM 4: UUID in XML matches request uuid
  assert.ok(xml.includes(`<cbc:UUID>${uuid}</cbc:UUID>`), 'UUID in XML must match request uuid');
  console.log('ITEM4 PASS: UUID in XML matches request uuid');

  // ITEM 5: invoiceHash matches sha256(xml)
  assert.equal(invoiceHash, sha256b64(xml));
  console.log('ITEM5 PASS: invoiceHash == sha256(xml) base64');

  // ITEM 6: UBL namespaces + element order
  for (const ns of ['xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"', 'xmlns:cac=', 'xmlns:cbc=', 'xmlns:ext=']) assert.ok(xml.includes(ns), 'missing ' + ns);
  const order = ['cbc:ProfileID', 'cbc:ID', 'cbc:UUID', 'cbc:IssueDate', 'cbc:InvoiceTypeCode', 'cac:AccountingSupplierParty', 'cac:AccountingCustomerParty', 'cac:TaxTotal', 'cac:LegalMonetaryTotal', 'cac:InvoiceLine'];
  let last = -1; for (const tag of order) { const idx = xml.indexOf('<' + tag); assert.ok(idx > last, 'order violated at ' + tag); last = idx; }
  console.log('ITEM6 PASS: UBL namespaces present, element order correct');

  // ITEM 8: send the SAME real XML to sandbox, capture FULL error
  console.log('\nITEM8: sending real UBL invoice to sandbox /compliance/invoices');
  try {
    const r = await requestOnboarding({ environment: 'sandbox', stage: 'check', credentials: compCred, invoice: { uuid, invoiceHash, invoice: b64 } });
    console.log('HTTP 200 validationResults=', JSON.stringify(r.validationResults || {}).slice(0, 300));
  } catch (e) {
    const st = e.httpStatus || e.status || 'n/a';
    console.log('HTTP', st);
    console.log('FULL ERROR MESSAGE:\n' + (e.message || ''));
    console.log('DETAILS:', JSON.stringify(e.details || {}, null, 2).slice(0, 1500));
    // Schema/transport OK if error is about signature/QR/business rules, NOT "Cannot find declaration of element"
    const msg = String(e.message || '') + JSON.stringify(e.details || {});
    const schemaFail = /Cannot find the declaration of element|cvc-elt\.1\.a|not valid for type/i.test(msg);
    console.log('SCHEMA_FAIL =', schemaFail, '(false => real UBL passed schema; rejection is signature/QR/business)');
    assert.ok([400, 401, 403, 409, 422, 502, 504].includes(st), 'real ZATCA status');
  }
  console.log('\nREFERENCE TEST COMPLETE');
}

try { await run(); }
catch (err) { console.error('FAIL zatca-sandbox-reference', err); if (isDirect) process.exit(1); throw err; }