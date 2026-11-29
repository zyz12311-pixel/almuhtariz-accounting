import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { nowRiyadh } from '../server/lib.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-revocation-'));
let storedCredentials = null;
const complianceSecretStore = {
  has: () => Boolean(storedCredentials),
  async save(value) { storedCredentials = { ...value }; },
  async load() { return storedCredentials ? { ...storedCredentials } : null; },
};
const { server, db } = createApp({
  dbFile: path.join(dir, 'zatca-revocation.db'),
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
    company_name: 'منشأة اختبار الإلغاء',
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
    name: 'وحدة الإصدار للإلغاء',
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

  // 5. توليد CSR للتحقق
  const csrGen = await call('POST', '/api/compliance/csr/generate', {}, cookie);
  assert.equal(csrGen.st, 200);
  assert.ok(csrGen.j.csrPem);
  ok('توليد CSR بنجاح');

  // 6. التحقق المحلي من CSR
  const csrVerify = await call('POST', '/api/compliance/csr/verify', { csrPem: csrGen.j.csrPem }, cookie);
  assert.equal(csrVerify.st, 200);
  assert.equal(csrVerify.j.valid, true);
  ok('التحقق المحلي من CSR');

  // 7. تثبيت شهادة SDK التجريبية المطابقة للمفتاح
  const sdkCertificatePem = `-----BEGIN CERTIFICATE-----
MIID3jCCA4SgAwIBAgITEQAAOAPF90Ajs/xcXwABAAA4AzAKBggqhkjOPQQDAjBiMRUwEwYKCZImiZPyLGQBGRYFbG9jYWwxEzARBgoJkiaJk/IsZAEZFgNnb3YxFzAVBgoJkiaJk/IsZAEZFgdleHRnYXp0MRswGQYDVQQDExJQUlpFSU5WT0lDRVNDQTQtQ0EwHhcNMjQwMTExMDkxOTMwWhcNMjkwMTA5MDkxOTMwWjB1MQswCQYDVQQGEwJTQTEmMCQGA1UEChMdTWF4aW11bSBTcGVlZCBUZWNoIFN1cHBseSBMVEQxFjAUBgNVBAsTDVJpeWFkaCBCcmFuY2gxJjAkBgNVBAMTHVRTVC04ODY0MzExNDUtMzk5OTk5OTk5OTAwMDAzMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeKOCAgcwggIDMIGtBgNVHREEgaUwgaKkgZ8wgZwxOzA5BgNVBAQMMjEtVFNUfDItVFNUfDMtZWQyMmYxZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwPMzk5OTk5OTk5OTAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjkyOTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwHQYDVR0OBBYEFEX+YvmmtnYoDf9BGbKo7ocTKYK1MB8GA1UdIwQYMBaAFJvKqqLtmqwskIFzVvpP2PxT+9NnMHsGCCsGAQUFBwEBBG8wbTBrBggrBgEFBQcwAoZfaHR0cDovL2FpYTQuemF0Y2EuZ292LnNhL0NlcnRFbnJvbGwvUFJaRUludm9pY2VTQ0E0LmV4dGdhenQuZ292LmxvY2FsX1BSWkVJTlZPSUNFU0NBNC1DQSgxKS5jcnQwDgYDVR0PAQH/BAQDAgeAMDwGCSsGAQQBgjcVBwQvMC0GJSsGAQQBgjcVCIGGqB2E0PsShu2dJIfO+xnTwFVmh/qlZYXZhD4CAWQCARIwHQYDVR0lBBYwFAYIKwYBBQUHAwMGCCsGAQUFBwMCMCcGCSsGAQQBgjcVCgQaMBgwCgYIKwYBBQUHAwMwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDSAAwRQIhALE/ichmnWXCUKUbca3yci8oqwaLvFdHVjQrveI9uqAbAiA9hC4M8jgMBADPSzmd2uiPJA6gKR3LE03U75eqbC/rXA==
-----END CERTIFICATE-----`;

  const certInstall = await call('PUT', '/api/compliance/certificate', { certificate_pem: sdkCertificatePem }, cookie);
  assert.equal(certInstall.st, 200, 'Certificate install failed: ' + JSON.stringify(certInstall.j));
  assert.equal(certInstall.j.ok, true);
  assert.equal(certInstall.j.configured, true);
  ok('تثبيت شهادة SDK المطابقة للمفتاح في مخزن DPAPI (200)');

  // 8. التحقق من حالة الشهادة - يجب أن تكون مهيأة وغير ملغاة
  const certStatus = await call('GET', '/api/compliance/certificate', null, cookie);
  assert.equal(certStatus.st, 200);
  assert.equal(certStatus.j.configured, true);
  assert.equal(certStatus.j.has_certificate, true);
  assert.equal(certStatus.j.revoked, false);
  assert.equal(certStatus.j.revocation_type, null);
  ok('حالة الشهادة تظهر كمهيأة وغير ملغاة');

  // ===== اختبار 1: الإلغاء المحلي (local_revoked) =====
  const revokeLocal = await call('POST', '/api/compliance/certificate/revoke', { revocation_type: 'local_revoked' }, cookie);
  assert.equal(revokeLocal.st, 200, 'Local revoke failed: ' + JSON.stringify(revokeLocal.j));
  assert.equal(revokeLocal.j.ok, true);
  assert.equal(revokeLocal.j.revocation_type, 'local_revoked');
  assert.ok(revokeLocal.j.message.includes('محلياً'));
  ok('إلغاء الشهادة محلياً (local_revoked) - 200');

  // 9. التحقق من حالة الشهادة بعد الإلغاء المحلي
  const certStatusAfterLocal = await call('GET', '/api/compliance/certificate', null, cookie);
  assert.equal(certStatusAfterLocal.st, 200);
  assert.equal(certStatusAfterLocal.j.revoked, true);
  assert.equal(certStatusAfterLocal.j.revocation_type, 'local_revoked');
  assert.ok(certStatusAfterLocal.j.revoked_at);
  ok('حالة الشهادة تظهر كملغاة محلياً');

  // 10. محاولة طلب CSID الامتثال بعد الإلغاء - يجب أن يفشل
  const csidAfterRevoke = await call('POST', '/api/compliance/csid/compliance', {}, cookie);
  console.log('CSID after revoke response:', csidAfterRevoke.st, csidAfterRevoke.j);
  assert.equal(csidAfterRevoke.st, 409, 'Expected 409 after revocation');
  assert.ok(csidAfterRevoke.j.error.includes('ملغاة'));
  ok('منع طلب CSID الامتثال بعد الإلغاء المحلي (409)');

  // 11. محاولة طلب CSID الإنتاج بعد الإلغاء - يجب أن يفشل
  const csidProdAfterRevoke = await call('POST', '/api/compliance/csid/production', {}, cookie);
  console.log('CSID production after revoke response:', csidProdAfterRevoke.st, csidProdAfterRevoke.j);
  assert.equal(csidProdAfterRevoke.st, 409);
  assert.ok(csidProdAfterRevoke.j.error.includes('ملغاة'));
  ok('منع طلب CSID الإنتاج بعد الإلغاء المحلي (409)');

  // 12. محاولة تجديد الشهادة بعد الإلغاء - يجب أن يفشل
  const renewAfterRevoke = await call('POST', '/api/compliance/csid/renew', {}, cookie);
  assert.equal(renewAfterRevoke.st, 409);
  assert.ok(renewAfterRevoke.j.error.includes('ملغاة'));
  ok('منع تجديد الشهادة بعد الإلغاء المحلي (409)');

  // 13. محاولة إنشاء CSR جديد بعد الإلغاء - يجب أن يفشل
  const csrAfterRevoke = await call('POST', '/api/compliance/csr/generate', {}, cookie);
  assert.equal(csrAfterRevoke.st, 409);
  assert.ok(csrAfterRevoke.j.error.includes('ملغاة'));
  ok('منع إنشاء CSR بعد الإلغاء المحلي (409)');

  // 14. إضافة عميل مع رقم ضريبي وعنوان
  const party = (await call('POST', '/api/parties', {
    name_ar: 'عميل اختبار الإلغاء',
    vat_number: '399999999800003',
    cr_number: '1234567890',
    street: 'شارع العميل',
    building_number: '1234',
    district: 'الحي',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, cookie)).j.id;
  assert.ok(Number.isInteger(party));
  ok('إضافة عميل برقم ضريبي وعنوان');

  // 15. إنشاء مسودة فاتورة
  const lines = [
    { description: 'صنف اختبار الإلغاء', qty: 2, unit_price: 100, vat_rate: 15 },
  ];
  const draft = await call('POST', '/api/invoices', {
    draft: true,
    lines,
    party_id: party,
    supply_date: nowRiyadh().date,
  }, cookie);
  assert.equal(draft.st, 200);
  const draftId = draft.j.id;
  ok('إنشاء مسودة فاتورة');

  // 16. محاولة إصدار الفاتورة بعد الإلغاء - يجب أن تفشل
  const issueAfterRevoke = await call('POST', `/api/invoices/${draftId}/issue`, {}, cookie);
  console.log('Issue after revoke response:', issueAfterRevoke.st, issueAfterRevoke.j);
  
  // Check invoice status in DB
  const invStatus = db.prepare('SELECT id, status FROM invoices WHERE id=?').get(draftId);
  console.log('Invoice status in DB:', invStatus);
  
  // Check regulatory queue
  const queueStatus = db.prepare('SELECT * FROM regulatory_queue WHERE invoice_id=?').get(draftId);
  console.log('Queue status:', queueStatus);
  
  // يجب أن تفشل لأن الشهادة ملغاة
  assert.ok([400, 409].includes(issueAfterRevoke.st), `Expected 400/409 after revocation, got ${issueAfterRevoke.st}: ${JSON.stringify(issueAfterRevoke.j)}`);
  assert.ok(issueAfterRevoke.j.error.includes('ملغاة'));
  ok('منع إصدار الفاتورة بعد الإلغاء المحلي (400/409)');

  // ===== اختبار 2: استبدال الشهادة بعد الإلغاء =====
  // 17. تثبيت شهادة جديدة بعد الإلغاء المحلي - يجب أن تنجح
  const certInstallAfterRevoke = await call('PUT', '/api/compliance/certificate', { certificate_pem: sdkCertificatePem }, cookie);
  assert.equal(certInstallAfterRevoke.st, 200, 'Certificate reinstall failed: ' + JSON.stringify(certInstallAfterRevoke.j));
  assert.equal(certInstallAfterRevoke.j.ok, true);
  assert.equal(certInstallAfterRevoke.j.configured, true);
  ok('استبدال الشهادة بعد الإلغاء المحلي - 200');

  // 18. التحقق من أن حالة الإلغاء تمت إزالتها
  const certStatusAfterReinstall = await call('GET', '/api/compliance/certificate', null, cookie);
  assert.equal(certStatusAfterReinstall.st, 200);
  assert.equal(certStatusAfterReinstall.j.revoked, false);
  assert.equal(certStatusAfterReinstall.j.revocation_type, null);
  ok('حالة الشهادة عادت إلى غير ملغاة بعد الاستبدال');

  // ===== اختبار 3: الإلغاء الرسمي (officially_revoked) =====
  // يتطلب ZATCA SDK JAR للتحقق الفعلي من الهيئة
  // في بيئة الاختبار بدون SDK: نتوقع 503 أو 400 مع رسالة توضح المتطلب
  // 19. إلغاء الشهادة رسمياً مع تأكيد من الهيئة
  const revokeOfficial = await call('POST', '/api/compliance/certificate/revoke', { 
    revocation_type: 'officially_revoked',
    official_confirmation: 'ZATCA-REV-2024-001234'
  }, cookie);
  
// إذا كان SDK متاحاً: 200، وإلا: 503/400 مع رسالة عن متطلبات SDK
  if (revokeOfficial.st === 200) {
    assert.equal(revokeOfficial.j.ok, true);
    assert.equal(revokeOfficial.j.revocation_type, 'officially_revoked');
    assert.ok(revokeOfficial.j.message.includes('رسمياً'));
    ok('إلغاء الشهادة رسمياً (officially_revoked) مع تأكيد من الهيئة - 200');
    
    // 20. التحقق من حالة الشهادة بعد الإلغاء الرسمي
    const certStatusAfterOfficial = await call('GET', '/api/compliance/certificate', null, cookie);
    assert.equal(certStatusAfterOfficial.st, 200);
    assert.equal(certStatusAfterOfficial.j.revoked, true);
    assert.equal(certStatusAfterOfficial.j.revocation_type, 'officially_revoked');
    ok('حالة الشهادة تظهر كملغاة رسمياً');
  } else {
    // SDK غير متاح - اختبار يتخطى التحقق الفعلي
    assert.ok([400, 503].includes(revokeOfficial.st), `Expected 400/503 when SDK unavailable, got ${revokeOfficial.st}: ${JSON.stringify(revokeOfficial.j)}`);
    assert.ok(revokeOfficial.j.error.includes('SDK') || revokeOfficial.j.error.includes('classpath') || revokeOfficial.j.error.includes('ZATCA_XMLSEC_CLASSPATH'));
    ok('إلغاء رسمي: يتطلب ZATCA SDK JAR (متخطى في بيئة الاختبار) - ' + revokeOfficial.st);
    
    // تخطي التحقق من حالة الشهادة بعد الإلغاء الرسمي لأن SDK غير متاح
    console.log('  ملاحظة: اختبار الإلغاء الرسمي متخطى لأن ZATCA SDK JAR غير متاح في بيئة الاختبار');
  }
  
  const sdkAvailable = revokeOfficial.st === 200;
  
  if (!sdkAvailable) {
    console.log('  ملاحظة: اختبارات الإلغاء الرسمي اللاحقة متخطاة لأن SDK غير متاح');
  }
  
  // 21. محاولة إلغاء رسمي بدون تأكيد على شهادة ملغاة بالفعل - يجب أن يفشل بـ 409
  const revokeOfficialNoConfirm = await call('POST', '/api/compliance/certificate/revoke', { 
    revocation_type: 'officially_revoked',
    official_confirmation: ''
  }, cookie);
  console.log('Revoke official no confirm:', revokeOfficialNoConfirm.st, revokeOfficialNoConfirm.j);
  
  if (sdkAvailable) {
    assert.equal(revokeOfficialNoConfirm.st, 409);
    assert.ok(revokeOfficialNoConfirm.j.error.includes('لا توجد شهادة') || revokeOfficialNoConfirm.j.error.includes('ملغاة بالفعل'));
    ok('منع الإلغاء الرسمي على شهادة ملغاة بالفعل (409)');
  } else {
    // SDK غير متاح: الشهادة غير ملغاة، لذا يفشل بسبب official_confirmation فارغ
    assert.equal(revokeOfficialNoConfirm.st, 400);
    assert.ok(revokeOfficialNoConfirm.j.error.includes('official_confirmation'));
    ok('منع الإلغاء الرسمي بتأكيد فارغ (400) - SDK غير متاح');
  }
  
  // 22. محاولة إلغاء رسمي بتأكيد قصير جداً على شهادة ملغاة - يجب أن يفشل بـ 409
  const revokeOfficialShortConfirm = await call('POST', '/api/compliance/certificate/revoke', { 
    revocation_type: 'officially_revoked',
    official_confirmation: 'short'
  }, cookie);
  
  if (sdkAvailable) {
    assert.equal(revokeOfficialShortConfirm.st, 409);
    assert.ok(revokeOfficialShortConfirm.j.error.includes('لا توجد شهادة') || revokeOfficialShortConfirm.j.error.includes('ملغاة بالفعل'));
    ok('منع الإلغاء الرسمي بتأكيد قصير على شهادة ملغاة (409)');
  } else {
    // SDK غير متاح: يفشل بسبب تنسيق المرجع غير صحيح
    assert.ok([400, 409].includes(revokeOfficialShortConfirm.st));
ok('منع الإلغاء الرسمي بتنسيق مرجع قصير (400/409) - SDK غير متاح');
  }

  // ===== اختبار 4: التحقق من سجل التدقيق =====
  // 24. التحقق من وجود سجلات تدقيق للإلغاء
  const audit = db.prepare("SELECT * FROM audit_events WHERE event IN ('compliance.certificate_revoked') ORDER BY created_at DESC").all();
  
  if (sdkAvailable) {
    // مع SDK: نتوقع إدخالين (محلي + رسمي)
    assert.ok(audit.length >= 2, 'Should have at least 2 revocation audit entries');
    const localAudit = audit.find(a => JSON.parse(a.details).revocation_type === 'local_revoked');
    const officialAudit = audit.find(a => JSON.parse(a.details).revocation_type === 'officially_revoked');
    assert.ok(localAudit, 'Should have local revocation audit entry');
    assert.ok(officialAudit, 'Should have official revocation audit entry');
    assert.equal(localAudit.actor_id, 1, 'Audit should record owner user');
    assert.equal(officialAudit.actor_id, 1, 'Audit should record owner user');
    ok('سجل التدقيق يحتوي على عمليات الإلغاء المحلية والرسمية مع المالك');
  } else {
    // بدون SDK: نتوقع إدخال واحد فقط (محلي)
    assert.ok(audit.length >= 1, 'Should have at least 1 revocation audit entry (local only)');
    const localAudit = audit.find(a => JSON.parse(a.details).revocation_type === 'local_revoked');
    assert.ok(localAudit, 'Should have local revocation audit entry');
    assert.equal(localAudit.actor_id, 1, 'Audit should record owner user');
    ok('سجل التدقيق يحتوي على عملية الإلغاء المحلية مع المالك (SDK غير متاح)');
  }

  // ===== اختبار 5: التحقق من منع تجاوز الإلغاء بإعادة تشغيل التطبيق =====
  // 24. محاكاة إعادة تشغيل التطبيق بإنشاء instance جديدة مع نفس قاعدة البيانات ومخزن DPAPI
  const { server: server2, db: db2 } = createApp({
    dbFile: path.join(dir, 'zatca-revocation.db'),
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

  if (sdkAvailable) {
    // 25. التحقق من أن حالة الإلغاء الرسمي لا تزال سارية بعد إعادة التشغيل
    const certStatusAfterRestart = await call2('GET', '/api/compliance/certificate', null, cookie2);
    assert.equal(certStatusAfterRestart.st, 200);
    assert.equal(certStatusAfterRestart.j.revoked, true);
    assert.equal(certStatusAfterRestart.j.revocation_type, 'officially_revoked');
    ok('حالة الإلغاء الرسمي تستمر بعد إعادة تشغيل التطبيق');

    // 26. محاولة إصدار فاتورة بعد إعادة التشغيل - يجب أن تفشل
    const party2 = (await call2('POST', '/api/parties', {
      name_ar: 'عميل اختبار بعد إعادة التشغيل',
      vat_number: '399999999800003',
      cr_number: '1234567890',
      street: 'شارع العميل',
      building_number: '1234',
      district: 'الحي',
      city: 'الرياض',
      postal_code: '12345',
      country_code: 'SA',
    }, cookie2)).j.id;

    const draft2 = await call2('POST', '/api/invoices', {
      draft: true,
      lines: [{ description: 'صنف بعد إعادة التشغيل', qty: 1, unit_price: 100, vat_rate: 15 }],
      party_id: party2,
      supply_date: nowRiyadh().date,
    }, cookie2);
    const draftId2 = draft2.j.id;

    const issueAfterRestart = await call2('POST', `/api/invoices/${draftId2}/issue`, {}, cookie2);
    assert.ok([400, 409].includes(issueAfterRestart.st));
    assert.ok(issueAfterRestart.j.error.includes('ملغاة'));
    ok('منع إصدار الفاتورة بعد إعادة التشغيل مع شهادة ملغاة رسمياً');
  } else {
    // SDK غير متاح: تم استبدال الشهادة بعد الإلغاء المحلي، لذا الشهادة مهيأة وغير ملغاة
    const certStatusAfterRestart = await call2('GET', '/api/compliance/certificate', null, cookie2);
    assert.equal(certStatusAfterRestart.st, 200);
    assert.equal(certStatusAfterRestart.j.revoked, false);
    assert.equal(certStatusAfterRestart.j.revocation_type, null);
    ok('حالة الشهادة مهيأة وغير ملغاة بعد إعادة التشغيل (الإلغاء المحلي تم تجاوزه بالاستبدال)');
  }

  server2.close();
  db2.close();

  console.log(`\nنجحت ${n} مجموعة اختبار إلغاء الشهادة ZATCA`);
} finally {
  server.close();
  db.close();
}
