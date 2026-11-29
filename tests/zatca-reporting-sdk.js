import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { createInvoice, seedCompany, setSetting } from '../server/core.js';
import { createComplianceIssuance } from '../server/zatca/issuance.js';
import { signWithOfficialSdk, validateWithOfficialSdk } from '../server/zatca/runtime-sdk.js';
import { createTransport } from '../server/zatca/transport.js';
import { extractZatcaQr } from '../server/zatca/qr.js';

const sdkHome = process.env.ZATCA_SDK_HOME;
assert.ok(sdkHome, 'Point ZATCA_SDK_HOME at an unmodified copy of the official SDK with its public test keys');
const certDir = path.join(sdkHome, 'Data', 'Certificates');
const certificatePem = readFileSync(path.join(certDir, 'cert.pem'), 'utf8');
const privateKeyPem = readFileSync(path.join(certDir, 'ec-secp256k1-priv-key.pem'), 'utf8');
const root = mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-sdk-reporting-'));
const db = openDb(path.join(root, 'test.db'));
try {
  seedCompany(db, 'منشأة اختبار');
  setSetting(db, 'company', { name_ar: 'منشأة اختبار', vat_number: '300000000000003',
    cr_number: '1010010000', street: 'شارع الاختبار', building_number: '1234',
    district: 'الاختبار', city: 'الرياض', postal_code: '12345', country_code: 'SA' });
  setSetting(db, 'compliance', { mode: 'simulation' });
  const requests = [];
  const transport = createTransport({
    environment: 'simulation', binarySecurityToken: 'local-test', secret: 'local-test',
    async fetchImpl(url, options) {
      assert.ok(url.endsWith('/simulation/invoices/reporting/single'));
      requests.push(JSON.parse(options.body));
      return requests.length === 1
        ? Response.json({}, { status: 503 })
        : Response.json({ reportingStatus: 'REPORTED' });
    },
  });
  const flow = createComplianceIssuance({
    async signer({ invoiceXml }) {
      const signed = await signWithOfficialSdk({ invoiceXml, privateKeyPem, certificatePem });
      return { ...signed, qr: extractZatcaQr(signed.xml) };
    },
    validateXml: validateWithOfficialSdk,
    certificateStatus: async () => ({ state: 'valid', expiresAt: '2099-01-01' }),
    transport,
  });
  const id = createInvoice(db, 1, { draft: true, lines: [
    { description: 'خدمة', qty: 1, unit_price: '100.00', vat_rate: 15 },
  ] });
  const state = () => db.prepare('SELECT state FROM regulatory_queue WHERE invoice_id=?').get(id).state;
  await flow.issue(db, id);
  assert.equal(state(), 'ready');
  await flow.processQueue(db);
  assert.equal(state(), 'retry');
  db.prepare('UPDATE regulatory_queue SET next_attempt_at=? WHERE invoice_id=?').run('2000-01-01T00:00:00.000Z', id);
  await flow.processQueue(db);
  assert.equal(state(), 'accepted');
  assert.deepEqual(requests[0], requests[1]);
  await flow.processQueue(db);
  assert.equal(requests.length, 2);
  console.log('PASS: official SDK signing and validation, reporting retry preserves the same submission');
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
