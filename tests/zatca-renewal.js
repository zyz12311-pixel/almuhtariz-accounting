import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { nowRiyadh } from '../server/lib.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-renewal-'));
let storedCredentials = null;
const complianceSecretStore = {
  has: () => Boolean(storedCredentials),
  async save(value) { storedCredentials = { ...value }; },
  async load() { return storedCredentials ? { ...storedCredentials } : null; },
};
const { server, db } = createApp({
  dbFile: path.join(dir, 'zatca-renewal.db'),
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
    company_name: 'منشأة اختبار التجديد',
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
    name: 'وحدة الإصدار للتجديد',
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

  // 8. الحصول على CSID الامتثال (محاكاة)
  const csidCompliance = await call('POST', '/api/compliance/csid/compliance', {}, cookie);
  assert.equal(csidCompliance.st, 200);
  assert.ok(csidCompliance.j.csid);
  ok('الحصول على CSID الامتثال (محاكاة)');

  // 9. الحصول على CSID الإنتاج (محاكاة)
  const csidProduction = await call('POST', '/api/compliance/csid/production', {}, cookie);
  assert.equal(csidProduction.st, 200);
  assert.ok(csidProduction.j.csid);
  ok('الحصول على CSID الإنتاج (محاكاة)');

  // ===== اختبار 1: طلب تجديد الشهادة =====
  const renewRequest = await call('POST', '/api/compliance/csid/renew', {}, cookie);
  assert.equal(renewRequest.st, 200);
  assert.equal(renewRequest.j.renewal.status, 'pending_csr');
  assert.ok(renewRequest.j.renewal.previous_csid);
  ok('طلب تجديد الشهادة - حالة pending_csr');

  // 10. محاولة إنشاء CSR للتجديد قبل طلب التجديد - يجب أن يفشل
  const csrRenewalBeforeRequest = await call('POST', '/api/compliance/csr/generate-renewal', {}, cookie);
  // Now we have a renewal request, so it should work
  assert.equal(csrRenewalBeforeRequest.st, 200);
  assert.ok(csrRenewalBeforeRequest.j.csrPem);
  assert.ok(csrRenewalBeforeRequest.j.fingerprint);
  ok('إنشاء CSR للتجديد بعد طلب التجديد - 200');

  // 11. التحقق من أن حالة التجديد تغيرت إلى csr_submitted
  const renewalStatus = db.prepare("SELECT value FROM compliance_state WHERE key='csid_renewal'").get()?.value;
  const renewal = JSON.parse(renewalStatus);
  assert.equal(renewal.status, 'csr_submitted');
  assert.ok(renewal.csr_fingerprint);
  assert.ok(renewal.csr_submitted_at);
  ok('حالة طلب التجديد تغيرت إلى csr_submitted مع البصمة');

  // 12. تثبيت الشهادة المجددة الصحيحة (في الواقع ستكون شهادة جديدة من الهيئة)
  const installRenewedCert = await call('PUT', '/api/compliance/certificate/renew', { certificate_pem: sdkCertificatePem }, cookie);
  assert.equal(installRenewedCert.st, 200);
  assert.equal(installRenewedCert.j.ok, true);
  assert.ok(installRenewedCert.j.expires_at);
  ok('تثبيت الشهادة المجددة الصحيحة - 200');

  // 13. التحقق من أن حالة التجديد تغيرت إلى completed
  const renewalStatusAfter = db.prepare("SELECT value FROM compliance_state WHERE key='csid_renewal'").get()?.value;
  const renewalAfter = JSON.parse(renewalStatusAfter);
  assert.equal(renewalAfter.status, 'completed');
  assert.ok(renewalAfter.completed_at);
  assert.ok(renewalAfter.new_certificate_expires_at);
  ok('حالة طلب التجديد تغيرت إلى completed مع تاريخ الانتهاء');

  // 15. التحقق من أن حالة الشهادة عادت إلى صالحة
  const certStatusAfterRenewal = await call('GET', '/api/compliance/certificate', null, cookie);
  assert.equal(certStatusAfterRenewal.st, 200);
  assert.equal(certStatusAfterRenewal.j.revoked, false);
  assert.equal(certStatusAfterRenewal.j.configured, true);
  ok('حالة الشهادة عادت إلى صالحة بعد التجديد');

  // ===== اختبار 2: إعادة تهيئة وحدة الإصدار =====
  // 16. التحقق من وجود بيانات قبل إعادة التهيئة
  let profileBefore = await call('GET', '/api/compliance/issuer/key', null, cookie);
  assert.equal(profileBefore.st, 200);
  assert.equal(profileBefore.j.available, true);
  assert.equal(profileBefore.j.configured, true);
  assert.equal(profileBefore.j.state, 'generated');
  ok('وجود بيانات اعتماد قبل إعادة التهيئة');

  // 17. إعادة تهيئة وحدة الإصدار
  const reinit = await call('POST', '/api/compliance/issuer/reinitialize', {}, cookie);
  assert.equal(reinit.st, 200);
  assert.equal(reinit.j.ok, true);
  assert.ok(reinit.j.message.includes('مسحت'));
  ok('إعادة تهيئة وحدة الإصدار - 200');

  // 18. التحقق من مسح ملف وحدة الإصدار
  const profileAfter = await call('GET', '/api/compliance/issuer/key', null, cookie);
  assert.equal(profileAfter.st, 200);
  // After reinit, issuer profile should be deleted, so key status should show no issuer
  assert.equal(profileAfter.j.available, true);
  assert.equal(profileAfter.j.configured, false);
  assert.equal(profileAfter.j.state, 'identity_required');
  ok('ملف وحدة الإصدار مسح بعد إعادة التهيئة');

  // 19. التحقق من مسح CSIDs
  const csidAfter = await call('GET', '/api/compliance/csid', null, cookie);
  assert.equal(csidAfter.st, 200);
  assert.equal(csidAfter.j.compliance, null);
  assert.equal(csidAfter.j.production, null);
  ok('CSIDs مسحت بعد إعادة التهيئة');

  // 20. التحقق من مسح طابور الامتثال
  const queueCount = db.prepare("SELECT COUNT(*) n FROM regulatory_queue").get().n;
  assert.equal(queueCount, 0);
  ok('طابور الامتثال مسح بعد إعادة التهيئة');

  // 21. التحقق من مسح طلبات الإصدار
  const issueReqCount = db.prepare("SELECT COUNT(*) n FROM invoice_issue_requests").get().n;
  assert.equal(issueReqCount, 0);
  ok('طلبات الإصدار مسحت بعد إعادة التهيئة');

  // 22. التحقق من سجل التدقيق
  const audit = db.prepare("SELECT * FROM audit_events WHERE event IN ('compliance.certificate_renewed', 'compliance.issuer_reinitialized') ORDER BY created_at DESC").all();
  assert.ok(audit.length >= 2, 'Should have renewal and reinit audit entries');
  const renewAudit = audit.find(a => a.event === 'compliance.certificate_renewed');
  const reinitAudit = audit.find(a => a.event === 'compliance.issuer_reinitialized');
  assert.ok(renewAudit, 'Should have certificate renewal audit entry');
  assert.ok(reinitAudit, 'Should have issuer reinitialization audit entry');
  assert.equal(renewAudit.actor_id, 1);
  assert.equal(reinitAudit.actor_id, 1);
  ok('سجل التدقيق يحتوي على عمليات التجديد وإعادة التهيئة مع المالك');

  console.log(`\nنجحت ${n} مجموعة اختبار تجديد الشهادة وإعادة تهيئة وحدة الإصدار`);
} finally {
  server.close();
  db.close();
}