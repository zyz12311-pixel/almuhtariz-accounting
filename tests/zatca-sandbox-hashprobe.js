import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
const SANDBOX_OTP = '123345';
const sha256b64 = s => crypto.createHash('sha256').update(s, 'utf8').digest('base64');

async function run() {
  const { buildInvoiceXml } = await import('../server/zatca/xml.js');
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding } = await import('../server/zatca/transport.js');
  const { hashZatcaInvoiceC14n11 } = await import('../server/zatca/c14n.js');
  const { generateKeyPairSync } = await import('node:crypto');

  const pair = generateKeyPairSync('ec', { namedCurve: 'secp256k1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const id = crypto.randomUUID();
  const vat = '300000000000003', cr = '1010101010';
  const cfg = { commonName: `EGS-${id}`, serialNumber: `1-${cr}|2-${vat}|3-${id}`, organizationIdentifier: vat, organizationUnitName: cr, organizationName: 'probe', countryName: 'SA', invoiceType: '1100', location: 'Riyadh, t, t, 1234', industry: 'Retail', template: 'TSTZATCA-Code-Signing' };
  const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config: cfg });
  const compliance = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
  const compCred = { environment: 'sandbox', binarySecurityToken: compliance.binarySecurityToken, secret: compliance.secret };

  const uuid = crypto.randomUUID();
  const qrB64 = Buffer.from('REFQR', 'utf8').toString('base64');
  const invoice = { number: 'INV-PROBE', uuid, issue_date: '2026-12-04', issue_time: '10:00:00', supply_date: '2026-12-04', document_code: '388', type: '388', invoice_kind: 'standard', payment: 'cash', subtotal: 10000, vat: 1500, total: 11500, icv: '1', pih: sha256b64('pih'), qr: qrB64, lines: [{ line_no: 1, qty: 1, unit_code: 'PCE', unit_price: 10000, list_price: 10000, net: 10000, vat: 1500, total: 11500, description: 'صنف', tax_category: 'S', vat_rate: 15 }] };
  const company = { name_ar: 'منشأة', vat_number: vat, cr_number: cr, seller_id: cr, seller_id_scheme: 'CRN', street: 'ش', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const buyer = { name_ar: 'عميل', id_number: '1010101010', id_scheme: 'CRN', street: 'ش', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
  const taxes = [{ taxable: 10000, vat: 1500, tax_category: 'S', vat_rate: 15 }];
  const xml = buildInvoiceXml({ invoice, company, buyer, taxes, includeQr: true });
  const b64 = Buffer.from(xml, 'utf8').toString('base64');

  const forms = {
    'sha256(xml)': sha256b64(xml),
    'sha256(base64)': sha256b64(b64),
  };
  for (const [name, h] of Object.entries(forms)) {
    try {
      const r = await requestOnboarding({ environment: 'sandbox', stage: 'check', credentials: compCred, invoice: { uuid, invoiceHash: h, invoice: b64 } });
      console.log(name, '=> HTTP 200', JSON.stringify(r.validationResults || {}).slice(0, 100));
    } catch (e) {
      const st = e.httpStatus || e.status;
      const msgs = (e.details?.zatcaValidationErrors || []).join(' | ').slice(0, 160);
      console.log(name, '=> HTTP', st, '::', msgs || e.message.slice(0, 120));
    }
  }
  console.log('PROBE DONE');
}
try { await run(); } catch (e) { console.error('FAIL probe', e); if (isDirect) process.exit(1); throw e; }