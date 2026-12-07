import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server/index.js';
import { createComplianceIssuance } from '../server/zatca/issuance.js';
import { hashPass } from '../server/lib.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-idempotency-'));
const xmlDigest = xml => crypto.createHash('sha256').update(xml, 'utf8').digest('base64');
const apiQr = Buffer.from('api-final-qr', 'utf8').toString('base64');
const withQr = (xml, qr) => xml.replace('</Invoice>', '<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>' + qr + '</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>');

let attemptCount = 0;
const submissions = [];
const flow = createComplianceIssuance({
  signer: async ({ invoiceXml, invoiceHash }) => ({ xml: withQr(invoiceXml, apiQr), invoiceHash, qr: apiQr }),
  validateXml: async xml => ({ passed: true, xmlSha256: xmlDigest(xml) }),
  certificateStatus: async () => ({ state: 'valid', expiresAt: '2099-12-31T23:59:59.000Z' }),
  transport: {
    async submit({ operation, xml, uuid, invoiceHash }) {
      attemptCount++;
      submissions.push({ uuid, invoiceHash });
      if (attemptCount === 1 && operation === 'clearance') {
        throw new Error('NETWORK_ERROR: Connection timeout');
      }
      if (operation === 'clearance') {
        return {
          state: 'accepted',
          httpStatus: 200,
          result: {
            clearanceStatus: 'CLEARED',
            clearedInvoice: Buffer.from(withQr(xml, apiQr)).toString('base64')
          }
        };
      }
      return {
        state: 'accepted',
        httpStatus: 200,
        result: {
          reportingStatus: 'REPORTED'
        }
      };
    },
  },
});

const { server, db } = createApp({
  dbFile: path.join(dir, 'idempotency.db'),
  licensePath: path.join(dir, 'license.json'),
  complianceCredentialsPath: path.join(dir, 'credentials.dpapi'),
  complianceIssuance: flow,
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, route, body, cookie = '') => {
  const response = await fetch(base + route, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json, response };
};

let n = 0;
const ok = (name) => console.log(`  ✓ ${++n}. ${name}`);

try {
  await call('POST', '/api/setup', { username: 'owner', password: 'password123', company_name: 'منشأة اختبار التكرار' });
  const login = await call('POST', '/api/login', { username: 'owner', password: 'password123' });
  const owner = login.response.headers.get('set-cookie').split(';')[0];

  await call('PUT', '/api/settings/company', {
    name_ar: 'منشأة اختبار',
    vat_number: '300000000000003',
    cr_number: '1234567890',
    street: 'شارع الاختبار',
    building_number: '1234',
    district: 'الاختبار',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, owner);

  const item = await call('POST', '/api/items', { name_ar: 'خدمة اختبار', item_kind: 'service', unit_price: '100.00', vat_rate: 15 }, owner);
  assert.equal(item.status, 200);

  const party = (await call('POST', '/api/parties', {
    name_ar: 'عميل اختبار',
    vat_number: '399999999800003',
    cr_number: '1234567890',
    street: 'شارع العميل',
    building_number: '1234',
    district: 'الحي',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, owner));
  assert.equal(party.status, 200);
  const partyId = party.json.id;

  const lines = [{ description: 'خدمة اختبار', qty: 1, unit_price: 100, vat_rate: 15 }];
  const draft = await call('POST', '/api/invoices', { draft: true, lines, party_id: partyId, supply_date: '2024-01-15' }, owner);
  assert.equal(draft.status, 200);
  const draftId = draft.json.id;
  ok('إنشاء مسودة فاتورة');

  // ===== اختبار 1: إعادة المحاولة بعد انقطاع الشبكة مع نفس request_id =====
  attemptCount = 0;

  const requestId = crypto.randomUUID();

  // المحاولة الأولى - تفشل بسبب انقطاع الشبكة
  const issue1 = await call('POST', `/api/invoices/${draftId}/issue`, { request_id: requestId }, owner);
  console.log('Attempt 1:', issue1.status, issue1.json);
  assert.ok([400, 409, 500].includes(issue1.status));
  ok('المحاولة الأولى تفشل بسبب انقطاع الشبكة');

  // نتيجة التخليص غير مؤكدة، لذلك ينتظر الطابور التسوية
  let queueAfter1 = db.prepare("SELECT state, attempts, last_error FROM regulatory_queue WHERE invoice_id=?").get(draftId);
  assert.ok(queueAfter1);
  assert.equal(queueAfter1.state, 'blocked');
  assert.ok(queueAfter1.attempts >= 1);
  ok('الطابور ينتظر التسوية بعد انقطاع الاتصال');

  // المحاولة الثانية مع نفس request_id - يجب أن تعود النتيجة الموجودة (idempotency)
  const issue2 = await call('POST', `/api/invoices/${draftId}/issue`, { request_id: requestId }, owner);
  console.log('Attempt 2:', issue2.status, issue2.json);
  assert.equal(issue2.status, 200);
  assert.ok(issue2.json.replayed === true || issue2.json.state === 'retry');
  ok('المحاولة الثانية مع نفس request_id تعيد نفس النتيجة (idempotency)');

  // التحقق من أن الفاتورة لم تصدر بعد (لا تزال مسودة)
  let invoice = db.prepare("SELECT status FROM invoices WHERE id=?").get(draftId);
  assert.equal(invoice.status, 'draft');
  ok('الفاتورة لا تزال مسودة بعد المحاولة الثانية (تنتظر تشغيل الطابور)');

  // تشغيل الطابور قبل التسوية لا يرسل الطلب مجدداً
  const runQueue = await call('POST', '/api/compliance/queue/run', { limit: 10 }, owner);
  assert.equal(runQueue.status, 200);
  assert.deepEqual(runQueue.json.clearance, []);
  assert.equal(attemptCount, 1);
  const reconciliation1 = await call('POST', `/api/compliance/queue/${draftId}/reconcile-clearance`, {
    outcome: 'not_received', reference: 'isolated-qa-1', confirm: true,
  }, owner);
  assert.equal(reconciliation1.status, 200);
  console.log('Queue run:', runQueue.status, runQueue.json);
  ok('إعادة الإرسال متاحة بعد تأكيد عدم استلام الطلب');

  // المحاولة الثالثة - يجب أن تصدر الفاتورة الآن
  const issue3 = await call('POST', `/api/invoices/${draftId}/issue`, { request_id: requestId }, owner);
  console.log('Attempt 3:', issue3.status, issue3.json);
  assert.equal(issue3.status, 200);
  assert.equal(issue3.json.id, draftId);
  ok('المحاولة الثالثة مع نفس request_id تصدر الفاتورة');

  // التحقق من أن الفاتورة صدرت مرة واحدة فقط
  invoice = db.prepare("SELECT status, number FROM invoices WHERE id=?").get(draftId);
  assert.equal(invoice.status, 'issued');
  assert.ok(invoice.number);
  ok('الفاتورة صدرت مرة واحدة فقط برقم تسلسلي');

  // التحقق من عدد محاولات النقل - يجب أن تكون 2 (الأولى فاشلة، الثالثة ناجحة)
  assert.equal(attemptCount, 2, `Expected 2 transport attempts, got ${attemptCount}`);
  assert.deepEqual(submissions[1], submissions[0]);
  ok('عدد محاولات النقل = 2 (الأولى فاشلة، الثالثة ناجحة)');

  // ===== اختبار 2: إعادة المحاولة بدون request_id (يجب أن تنشئ طلب جديد) =====
  attemptCount = 0;

  const draft2 = await call('POST', '/api/invoices', { draft: true, lines, party_id: partyId, supply_date: '2024-01-15' }, owner);
  const draftId2 = draft2.json.id;

  // المحاولة الأولى بدون request_id - تفشل بسبب انقطاع الشبكة
  const issue4 = await call('POST', `/api/invoices/${draftId2}/issue`, {}, owner);
  console.log('Attempt 4 (no request_id):', issue4.status, issue4.json);
  assert.ok([400, 409, 500].includes(issue4.status));
  ok('محاولة أولى بدون request_id تفشل');

  // التحقق من الطابور
  let queueAfter4 = db.prepare("SELECT state FROM regulatory_queue WHERE invoice_id=?").get(draftId2);
  assert.ok(queueAfter4);
  assert.equal(queueAfter4.state, 'blocked');
  ok('الطابور ينتظر التسوية حتى عند غياب request_id');

  // التسوية تتيح إعادة إرسال الفاتورة نفسها حتى عند غياب request_id
  const reconciliation2 = await call('POST', `/api/compliance/queue/${draftId2}/reconcile-clearance`, {
    outcome: 'not_received', reference: 'isolated-qa-2', confirm: true,
  }, owner);
  assert.equal(reconciliation2.status, 200);
  await call('POST', '/api/compliance/queue/run', { limit: 10 }, owner);

  const issue5 = await call('POST', `/api/invoices/${draftId2}/issue`, {}, owner);
  console.log('Attempt 5 (no request_id):', issue5.status, issue5.json);
  assert.equal(issue5.status, 200);
  assert.equal(issue5.json.id, draftId2);
  ok('تنجح إعادة إرسال الفاتورة نفسها بعد التسوية');

  // التحقق من أن الفاتورة صدرت مرة واحدة فقط
  invoice = db.prepare("SELECT status, number FROM invoices WHERE id=?").get(draftId2);
  assert.equal(invoice.status, 'issued');
  assert.ok(invoice.number);
  ok('الفاتورة الثانية صدرت مرة واحدة فقط');

  // ===== اختبار 3: التحقق من عدم إنشاء فاتورة مكررة عند إعادة المحاولة =====
  // التحقق من أن عدد الفواتير الصادرة يساوي عدد المسودات التي تم إصدارها
  const issuedCount = db.prepare("SELECT COUNT(*) n FROM invoices WHERE status='issued'").get().n;
  const draftCount = db.prepare("SELECT COUNT(*) n FROM invoices WHERE status='draft'").get().n;
  assert.equal(issuedCount, 2, `Expected 2 issued invoices, got ${issuedCount}`);
  assert.equal(draftCount, 0, `Expected 0 draft invoices, got ${draftCount}`);
  assert.deepEqual(submissions[3], submissions[2]);
  ok('عدد الفواتير الصادرة يطابق عدد المسودات المصدرة (لا توجد فواتير مكررة)');

  // ===== اختبار 4: التحقق من سجل التدقيق =====
  const audit = db.prepare("SELECT * FROM audit_events WHERE event LIKE 'invoice.issued%' ORDER BY created_at DESC").all();
  assert.ok(audit.length >= 2, 'Should have at least 2 invoice issued audit entries');
  ok('سجل التدقيق يحتوي على عمليات الإصدار');

  console.log(`\nنجحت ${n} مجموعة اختبار عدم التكرار ومعالجة انقطاع الشبكة`);
} finally {
  server.close();
  db.close();
}
