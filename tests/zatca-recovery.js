import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-recovery-'));
let storedCredentials = null;
const complianceSecretStore = {
  has: () => Boolean(storedCredentials),
  async save(value) { storedCredentials = { ...value }; },
  async load() { return storedCredentials ? { ...storedCredentials } : null; },
};
const { server, db } = createApp({
  dbFile: path.join(dir, 'zatca-recovery.db'),
  licensePath: path.join(dir, 'license.json'),
  complianceSecretStore,
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (m, p, body, ck = '') => {
  const r = await fetch(base + p, {
    method: m,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(ck ? { cookie: ck } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text(); let j;
  try { j = JSON.parse(t); } catch { j = t; }
  return { st: r.status, j, r };
};

let n = 0;
const ok = (name) => console.log(`  ✓ ${++n}. ${name}`);

try {
  // 1. الإعداد الأول للمنشأة
  const setup = await call('POST', '/api/setup', {
    username: 'owner',
    password: 'password123',
    company_name: 'منشأة اختبار الاسترداد',
    activity: 'trade',
  });
  assert.equal(setup.st, 200);
  const login = await call('POST', '/api/login', { username: 'owner', password: 'password123' });
  assert.equal(login.st, 200);
  const cookie = login.r.headers.get('set-cookie').split(';')[0];
  ok('الإعداد الأول وتسجيل الدخول كمالك');

  // 2. إكمال بيانات الشركة الضريبية
  await call('PUT', '/api/settings/company', {
    vat_number: '300000000000003',
    cr_number: '1234567890',
    street: 'شارع الاختبار',
    building_number: '1234',
    district: 'الاختبار',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, cookie);
  ok('إكمال بيانات الشركة الضريبية والعنوان الوطني');

  // 3. إنشاء ملف وحدة الإصدار المحلي
  const issuer = await call('PUT', '/api/compliance/issuer', {
    name: 'وحدة الإصدار للاسترداد',
    scope: 'central_server',
  }, cookie);
  assert.equal(issuer.st, 200);
  assert.ok(issuer.j.profile.local_id);
  const issuerId = issuer.j.profile.local_id;
  ok('إنشاء ملف وحدة الإصدار المحلي');

  // 4. تخزين مفتاح SDK التجريبي في مخزن DPAPI
  const sdkPrivateKeyPem = '-----BEGIN EC PRIVATE KEY-----\nMHQCAQEEIL14JV+5nr/sE8Sppaf2IySovrhVBtt8+yz+g4NRKyz8oAcGBSuBBAAKoUQDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeA==\n-----END EC PRIVATE KEY-----';
  await complianceSecretStore.save({
    issuer_id: issuerId,
    private_key_pem: sdkPrivateKeyPem,
  });
  ok('تخزين مفتاح SDK في مخزن DPAPI');

  // 5. توليد CSR
  const csrGen = await call('POST', '/api/compliance/csr/generate', {}, cookie);
  assert.equal(csrGen.st, 200);
  assert.ok(csrGen.j.csrPem);
  ok('توليد CSR بنجاح');

  // 6. تثبيت شهادة SDK التجريبية المطابقة للمفتاح
  const sdkCertificatePem = `-----BEGIN CERTIFICATE-----
MIID3jCCA4SgAwIBAgITEQAAOAPF90Ajs/xcXwABAAA4AzAKBggqhkjOPQQDAjBiMRUwEwYKCZImiZPyLGQBGRYFbG9jYWwxEzARBgoJkiaJk/IsZAEZFgNnb3YxFzAVBgoJkiaJk/IsZAEZFgdleHRnYXp0MRswGQYDVQQDExJQUlpFSU5WT0lDRVNDQTQtQ0EwHhcNMjQwMTExMDkxOTMwWhcNMjkwMTA5MDkxOTMwWjB1MQswCQYDVQQGEwJTQTEmMCQGA1UEChMdTWF4aW11bSBTcGVlZCBUZWNoIFN1cHBseSBMVEQxFjAUBgNVBAsTDVJpeWFkaCBCcmFuY2gxJjAkBgNVBAMTHVRTVC04ODY0MzExNDUtMzk5OTk5OTk5OTAwMDAzMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeKOCAgcwggIDMIGtBgNVHREEgaUwgaKkgZ8wgZwxOzA5BgNVBAQMMjEtVFNUfDItVFNUfDMtZWQyMmYxZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwPMzk5OTk5OTk5OTAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjkyOTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwHQYDVR0OBBYEFEX+YvmmtnYoDf9BGbKo7ocTKYK1MB8GA1UdIwQYMBaAFJvKqqLtmqwskIFzVvpP2PxT+9NnMHsGCCsGAQUFBwEBBG8wbTBrBggrBgEFBQcwAoZfaHR0cDovL2FpYTQuemF0Y2EuZ292LnNhL0NlcnRFbnJvbGwvUFJaRUludm9pY2VTQ0E0LmV4dGdhenQuZ292LmxvY2FsX1BSWkVJTlZPSUNFU0NBNC1DQSgxKS5jcnQwDgYDVR0PAQH/BAQDAgeAMDwGCSsGAQQBgjcVBwQvMC0GJSsGAQQBgjcVCIGGqB2E0PsShu2dJIfO+xnTwFVmh/qlZYXZhD4CAWQCARIwHQYDVR0lBBYwFAYIKwYBBQUHAwMGCCsGAQUFBwMCMCcGCSsGAQQBgjcVCgQaMBgwCgYIKwYBBQUHAwMwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDSAAwRQIhALE/ichmnWXCUKUbca3yci8oqwaLvFdHVjQrveI9uqAbAiA9hC4M8jgMBADPSzmd2uiPJA6gKR3LE03U75eqbC/rXA==
-----END CERTIFICATE-----`;

  const certInstall = await call('PUT', '/api/compliance/certificate', { certificate_pem: sdkCertificatePem }, cookie);
  assert.equal(certInstall.st, 200);
  assert.equal(certInstall.j.ok, true);
  ok('تثبيت شهادة SDK المطابقة للمفتاح في مخزن DPAPI (200)');

  // 7. التحقق من حالة الشهادة قبل إعادة التشغيل
  const certStatusBefore = await call('GET', '/api/compliance/certificate', null, cookie);
  assert.equal(certStatusBefore.st, 200);
  assert.equal(certStatusBefore.j.configured, true);
  assert.equal(certStatusBefore.j.has_certificate, true);
  assert.equal(certStatusBefore.j.revoked, false);
  ok('حالة الشهادة قبل إعادة التشغيل: مهيأة وصالحة');

  // 8. التحقق من حالة مفتاح الإصدار قبل إعادة التشغيل
  const keyStatusBefore = await call('GET', '/api/compliance/issuer/key', null, cookie);
  assert.equal(keyStatusBefore.st, 200);
  assert.equal(keyStatusBefore.j.configured, true);
  assert.equal(keyStatusBefore.j.state, 'generated');
  assert.ok(keyStatusBefore.j.fingerprint);
  ok('حالة مفتاح الإصدار قبل إعادة التشغيل: مولد مع بصمة');

  // ===== محاكاة إعادة تشغيل التطبيق =====
  // إنشاء instance جديدة مع نفس قاعدة البيانات ومخزن DPAPI
  const { server: server2, db: db2 } = createApp({
    dbFile: path.join(dir, 'zatca-recovery.db'),
    licensePath: path.join(dir, 'license.json'),
    complianceSecretStore,
  });
  await new Promise(r => server2.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  const call2 = async (m, p, body, ck = '') => {
    const r = await fetch(base2 + p, {
      method: m,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(ck ? { cookie: ck } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text(); let j;
    try { j = JSON.parse(t); } catch { j = t; }
    return { st: r.status, j, r };
  };

  const login2 = await call2('POST', '/api/login', { username: 'owner', password: 'password123' });
  assert.equal(login2.st, 200);
  const cookie2 = login2.r.headers.get('set-cookie').split(';')[0];
  ok('تسجيل الدخول بعد إعادة تشغيل التطبيق');

  // 9. التحقق من حالة الشهادة بعد إعادة التشغيل - يجب أن تظل كما هي
  const certStatusAfter = await call2('GET', '/api/compliance/certificate', null, cookie2);
  assert.equal(certStatusAfter.st, 200);
  assert.equal(certStatusAfter.j.configured, true);
  assert.equal(certStatusAfter.j.has_certificate, true);
  assert.equal(certStatusAfter.j.revoked, false);
  assert.equal(certStatusAfter.j.certificate_expires_at, certStatusBefore.j.certificate_expires_at);
  ok('حالة الشهادة بعد إعادة التشغيل: مهيأة وصالحة (محفوظة)');

  // 10. التحقق من حالة مفتاح الإصدار بعد إعادة التشغيل - يجب أن تظل كما هي
  const keyStatusAfter = await call2('GET', '/api/compliance/issuer/key', null, cookie2);
  assert.equal(keyStatusAfter.st, 200);
  assert.equal(keyStatusAfter.j.configured, true);
  assert.equal(keyStatusAfter.j.state, 'generated');
  assert.equal(keyStatusAfter.j.fingerprint, keyStatusBefore.j.fingerprint);
  ok('حالة مفتاح الإصدار بعد إعادة التشغيل: مولد مع نفس البصمة (محفوظة)');

  // 11. التحقق من سلامة المفتاح الخاص والشهادة في DPAPI
  const stored = await complianceSecretStore.load();
  assert.ok(stored);
  assert.equal(stored.issuer_id, issuerId);
  assert.ok(stored.private_key_pem);
  assert.ok(stored.certificate_pem);
  assert.equal(stored.certificate_pem, sdkCertificatePem);
  assert.equal(stored.private_key_pem, sdkPrivateKeyPem);
  assert.equal(stored.certificate_revoked, false);
  ok('سلامة بيانات DPAPI بعد إعادة التشغيل: مفتاح وشهادة محفوظين بشكل صحيح');

  // 12. التحقق من أن البصمة العامة للمفتاح الخاص تطابق الشهادة
  const crypto = await import('node:crypto');
  const privatePublic = crypto.createPublicKey(crypto.createPrivateKey(stored.private_key_pem)).export({format:'der',type:'spki'});
  // استخدام loadEcdsaCertificate من الخادم لتحليل الشهادة
  const { loadEcdsaCertificate } = await import('../server/zatca/node-crypto.js');
  const cert = loadEcdsaCertificate(stored.certificate_pem);
  const certificatePublic = cert.publicKey.export({format:'der',type:'spki'});
  assert.ok(privatePublic.equals(certificatePublic));
  ok('تطابق المفتاح العام المستخرج من المفتاح الخاص مع الشهادة (سلامة التشفير)');

  // 13. محاولة إصدار فاتورة بعد إعادة التشغيل - يجب أن تعمل (إذا كان محرك C14N متاحاً)
  const party = (await call2('POST', '/api/parties', {
    name_ar: 'عميل بعد إعادة التشغيل',
    vat_number: '399999999800003',
    cr_number: '1234567890',
    street: 'شارع العميل',
    building_number: '1234',
    district: 'الحي',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, cookie2)).j.id;

  const draft = await call2('POST', '/api/invoices', {
    draft: true,
    lines: [{ description: 'صنف بعد إعادة التشغيل', qty: 1, unit_price: 100, vat_rate: 15 }],
    party_id: party,
    supply_date: '2024-01-15',
  }, cookie2);
  const draftId = draft.j.id;

  const issueAfterRestart = await call2('POST', `/api/invoices/${draftId}/issue`, {}, cookie2);
  // يجب أن تفشل لأن محرك C14N غير متاح، لكن الشهادة والمفتاح سليمان
  assert.ok([400, 409].includes(issueAfterRestart.st));
  assert.ok(issueAfterRestart.j.error.includes('ZATCA_XMLSEC_CLASSPATH') || issueAfterRestart.j.error.includes('C14N') || issueAfterRestart.j.error.includes('Java'));
  ok('محاولة إصدار فاتورة بعد إعادة التشغيل: تفشل بسبب عدم توفر محرك C14N (وليس بسبب تلف الاعتماد)');

  // 14. التحقق من سجل التدقيق - يجب أن يحتوي على عمليات الإنشاء فقط، لا إعادة تهيئة
  const audit = db2.prepare("SELECT * FROM audit_events WHERE event IN ('compliance.certificate_revoked', 'compliance.issuer_reinitialized', 'compliance.certificate_renewed') ORDER BY created_at DESC").all();
  assert.equal(audit.length, 0, 'لا يجب أن تكون هناك عمليات إلغاء/تجديد/إعادة تهيئة في السجل');
  ok('سجل التدقيق نظيف: لا توجد عمليات إلغاء أو تجديد أو إعادة تهيئة غير متوقعة');

  server2.close();
  db2.close();

  console.log(`\nنجحت ${n} مجموعة اختبار استرداد الاعتماد المشفرة`);
} finally {
  server.close();
  db.close();
}