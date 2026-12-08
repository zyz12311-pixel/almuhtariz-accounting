import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server/index.js';
import { createSign, createPrivateKey, createPublicKey } from 'node:crypto';

// Helper: create a self-signed certificate matching a given public key (SPKI DER format)
async function createCertFromPublicKey(publicKeyDer, notBefore, notAfter) {
  const { createPrivateKey, createSign } = await import('node:crypto');
  // Since we don't have the private key for the public key, we'll create a certificate
  // signed by a dummy CA key. For testing, we just need a cert with the right public key.
  // Use a fixed dummy CA key to sign the certificate.
  const caKeyPem = `-----BEGIN EC PRIVATE KEY-----
MHQCAQEEIL14JV+5nr/sE8Sppaf2IySovrhVBtt8+yz+g4NRKyz8oAcGBSuBBAAKoUQDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeA==
-----END EC PRIVATE KEY-----`;
  
  const caKey = createPrivateKey(caKeyPem);
  
  function derLen(len) {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    let v = len;
    while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  function derSeq(...items) { const b = Buffer.concat(items); return Buffer.concat([Buffer.from([0x30]), derLen(b.length), b]); }
  function derSet(...items) { const b = Buffer.concat(items); return Buffer.concat([Buffer.from([0x31]), derLen(b.length), b]); }
  function derOid(oid) {
    const parts = oid.split('.').map(Number);
    const bytes = [40 * parts[0] + parts[1]];
    for (let i = 2; i < parts.length; i++) {
      let v = parts[i], enc = [v & 0x7f]; v >>= 7;
      while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v >>= 7; }
      bytes.push(...enc);
    }
    return Buffer.concat([Buffer.from([0x06, bytes.length]), Buffer.from(bytes)]);
  }
  function derUtf8(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([0x0c]), derLen(b.length), b]); }
  function derPrintable(s) { const b = Buffer.from(s, 'ascii'); return Buffer.concat([Buffer.from([0x13]), derLen(b.length), b]); }
  function derInt(n) {
    let hex = n.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    let b = Buffer.from(hex, 'hex');
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
    return Buffer.concat([Buffer.from([0x02]), derLen(b.length), b]);
  }
  function derTime(d) {
    const pad = n => String(n).padStart(2, '0');
    const s = pad(d.getUTCFullYear() % 100) + pad(d.getUTCMonth()+1) + pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';
    return Buffer.concat([Buffer.from([0x17]), derLen(s.length), Buffer.from(s, 'ascii')]);
  }
  function derBitString(b) { return Buffer.concat([Buffer.from([0x03]), derLen(b.length + 1), Buffer.from([0x00]), b]); }
  function derExplicit(tag, value) { return Buffer.concat([Buffer.from([0xA0 | tag]), derLen(value.length), value]); }
  
  const now = new Date();
  if (!notBefore) notBefore = new Date(now.getTime() - 60000);
  if (!notAfter) notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
  
  // Version: EXPLICIT [0] INTEGER (v3 = 2)
  const version = derExplicit(0, derInt(2));
  const serial = derInt(BigInt('0x' + crypto.randomBytes(16).toString('hex')));
  const sigAlgo = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const issuer = derSeq(
    derSet(derSeq(derOid('2.5.4.6'), derPrintable('SA'))),
    derSet(derSeq(derOid('2.5.4.10'), derUtf8('Test CA'))),
    derSet(derSeq(derOid('2.5.4.3'), derUtf8('Test CA')))
  );
  const validity = derSeq(derTime(notBefore), derTime(notAfter));
  const subject = derSeq(
    derSet(derSeq(derOid('2.5.4.6'), derPrintable('SA'))),
    derSet(derSeq(derOid('2.5.4.10'), derUtf8('Test Entity'))),
    derSet(derSeq(derOid('2.5.4.3'), derUtf8('Test Entity')))
  );
  // publicKeyDer is already SPKI DER from CSR (contains algorithm + public key BIT STRING)
  const subjectPublicKeyInfo = publicKeyDer;
  
  const tbs = derSeq(version, serial, sigAlgo, issuer, validity, subject, subjectPublicKeyInfo);
  
  // Sign with CA key
  const sign = createSign('SHA256');
  sign.update(tbs);
  const signature = sign.sign(caKey);
  
  const cert = derSeq(tbs, sigAlgo, derBitString(signature));
  console.error('[Test Mock] Cert first 10 bytes:', Array.from(cert.subarray(0, 10)).map(b => b.toString(16).padStart(2, '0')).join(' '));
  return cert;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-recovery-'));
let storedCredentials = null;
const complianceSecretStore = {
  has: () => Boolean(storedCredentials),
  async save(value) { 
    console.error('[Mock Store] Save:', Object.keys(value), value.renewal_key_pem ? 'HAS renewal_key_pem' : 'NO renewal_key_pem');
    storedCredentials = { ...value }; 
  },
  async load() { 
    const loaded = storedCredentials ? { ...storedCredentials } : null;
    console.error('[Mock Store] Load:', loaded ? Object.keys(loaded) : 'null', loaded?.renewal_key_pem ? 'HAS renewal_key_pem' : 'NO renewal_key_pem');
    return loaded;
  },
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
    business_activity: 'Retail',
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
  assert.equal(stored.certificate_revoked === true, false);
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
  assert.equal(issueAfterRestart.st, 200);
  assert.equal(db2.prepare('SELECT status FROM invoices WHERE id=?').get(draftId).status,'issued');
  ok('إصدار محلي بعد إعادة التشغيل مع حفظ الاعتماد والفاتورة');

  // 14. التحقق من سجل التدقيق - يجب أن يحتوي على عمليات الإنشاء فقط، لا إعادة تهيئة
  const audit = db2.prepare("SELECT * FROM audit_events WHERE event IN ('compliance.certificate_revoked', 'compliance.issuer_reinitialized', 'compliance.certificate_renewed') ORDER BY created_at DESC").all();
  assert.equal(audit.length, 0, 'لا يجب أن تكون هناك عمليات إلغاء/تجديد/إعادة تهيئة في السجل');
  ok('سجل التدقيق نظيف: لا توجد عمليات إلغاء أو تجديد أو إعادة تهيئة غير متوقعة');

  const originalFetch=globalThis.fetch;
  const {setSetting}=await import('../server/core.js');
  const currentToken=Buffer.from(sdkCertificatePem).toString('base64');
  setSetting(db2,'compliance',{mode:'simulation'});
  await complianceSecretStore.save({...stored,production_credential:{
    environment:'simulation',requestID:1,binarySecurityToken:currentToken,secret:'original-test-secret',
  }});
  globalThis.fetch=async(url,options)=>{
    console.error('[Test Mock] Fetch called:', url, options?.method);
    if(!String(url).startsWith('https://gw-fatoora.zatca.gov.sa/'))return originalFetch(url,options);
    assert.equal(options.method,'PATCH');
    assert.equal(options.headers.currentCSID,currentToken);
    assert.equal(options.headers.OTP,'012345');
    try {
      // Extract CSR from request body and generate matching certificate
      const body = JSON.parse(options.body);
      const csrPem = Buffer.from(body.csr, 'base64').toString('utf8');
      console.error('[Test Mock] CSR PEM length:', csrPem.length);
      console.error('[Test Mock] CSR PEM first 200 chars:', csrPem.substring(0, 200));
      const { loadEcdsaCsr } = await import('../server/zatca/node-crypto.js');
      const csrObj = loadEcdsaCsr(csrPem);
      const renewalPublicKey = csrObj.publicKey.export({format:'der',type:'spki'});
      // Generate a certificate matching the renewal public key
      const now = new Date();
      const notBefore = new Date(now.getTime() - 60000);
      const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
      // Build a minimal cert with the renewal public key
      // For testing, we'll create a cert that matches the public key
      const cert = await createCertFromPublicKey(renewalPublicKey, notBefore, notAfter);
      const certB64 = Buffer.from(cert).toString('base64');
      console.error('[Test Mock] Returning renewal cert, length:', certB64.length);
      return Response.json({requestID:2,binarySecurityToken:certB64,secret:'renewed-test-secret'});
    } catch (mockError) {
      console.error('[Test Mock] Error:', mockError.message, mockError.stack);
      throw mockError;
    }
  };
  try{
    const renewed=await call2('POST','/api/compliance/csid/renew',{otp:'012345'},cookie2);
    assert.equal(renewed.st,200,JSON.stringify(renewed.j));
    assert.equal(renewed.j.csid.csid,'2');
    assert.equal((await complianceSecretStore.load()).production_credential.secret,'renewed-test-secret');
    const status=await call2('GET','/api/compliance/csid/renew/status',null,cookie2);
    assert.equal(status.j.renewal.status,'completed');
    assert.ok(!JSON.stringify(status.j).includes('renewed-test-secret'));
  }finally{
    globalThis.fetch=originalFetch;
    setSetting(db2,'compliance',{mode:'development'});
  }
  ok('تجديد اعتماد المحاكاة عبر عقد فاتورة وحفظ بياناته في مخزن الاعتماد');

  assert.equal((await call2('POST','/api/compliance/certificate/revoke/verify-official',{},cookie2)).st,501);
  const revoked=await call2('POST','/api/compliance/certificate/revoke',{},cookie2);
  assert.equal(revoked.st,200);
  assert.equal((await call2('GET','/api/compliance/certificate',null,cookie2)).j.revoked,true);
  // After renewal, certificate is replaced; just verify it exists and is not the original
  const certAfterRevoke = (await complianceSecretStore.load()).certificate_pem;
  assert.ok(certAfterRevoke && typeof certAfterRevoke === 'string' && certAfterRevoke.includes('BEGIN CERTIFICATE'));
  assert.notEqual(certAfterRevoke, sdkCertificatePem, 'الشهادة يجب أن تكون قد تجددت');
  assert.equal((await call2('POST','/api/compliance/issuer/reinitialize',{confirm:true})).st,401);
  assert.equal((await call2('POST','/api/compliance/issuer/reinitialize',{},cookie2)).st,400);
  const reset=(options={})=>call2('POST','/api/compliance/issuer/reinitialize',{confirm:true,...options},cookie2);
  const beforeReset=await complianceSecretStore.load();
  const putState=db2.prepare('INSERT OR REPLACE INTO compliance_state(key,value) VALUES(?,?)');
  const pendingKey='onboarding_request_production_sandbox';
  const pending={status:'pending',environment:'sandbox'};
  putState.run(pendingKey,JSON.stringify(pending));
  assert.match((await reset()).j.error,/غير محسوم/);
  assert.deepEqual(await complianceSecretStore.load(),beforeReset);
  db2.prepare('DELETE FROM compliance_state WHERE key=?').run(pendingKey);
  await complianceSecretStore.save({...beforeReset,onboarding_requests:{[pendingKey]:pending}});
  assert.match((await reset()).j.error,/غير محسوم/);
  await complianceSecretStore.save({...beforeReset,renewal:{status:'unknown_result'}});
  assert.match((await reset()).j.error,/غير محسوم/);
  await complianceSecretStore.save({...beforeReset,production_credential:{...beforeReset.production_credential,environment:'production'}});
  assert.match((await reset({closeSandbox:true})).j.error,/تسويته رسمياً/);
  await complianceSecretStore.save({...beforeReset,certificate_revoked:false});
  const csidBefore=db2.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get().value;
  putState.run('csid_production',JSON.stringify({status:'active',environment:'production'}));
  assert.match((await reset()).j.error,/تسويته رسمياً/);
  putState.run('csid_production',csidBefore);
  putState.run('compliance_batch_qa_simulation','{}');
  putState.run('acceptance_evidence_qa_simulation','{}');
  const accounting=()=>['invoices','invoice_documents','journal_entries','journal_lines','egs_environment_chain'].map(table=>db2.prepare(`SELECT * FROM ${table}`).all());
  const accountingBefore=accounting();
  assert.equal((await reset()).st,200);
  assert.deepEqual(accounting(),accountingBefore);
  assert.deepEqual(db2.prepare("SELECT key FROM compliance_state WHERE key GLOB 'compliance_batch_*' OR key GLOB 'acceptance_evidence_*' OR key GLOB 'csid_*' OR key GLOB 'csr_*'").all(),[]);
  assert.equal((await complianceSecretStore.load()).private_key_pem,undefined);
  assert.equal((await call2('GET','/api/compliance/flow/status',null,cookie2)).j.step,1);
  ok('Reinitialize blocks unresolved requests and production credentials, then clears eligible onboarding state without changing accounting or the chain');

  const archiveId='sandbox-qa-archive';
  const archives=[];
  complianceSecretStore.archiveSandboxOnboarding=async evidence=>{
    archives.push(evidence);
    return archiveId;
  };
  const operatingRequest={stage:'production',status:'pending',environment:'sandbox',requestId:'32'};
  const raw={requestID:'32',environment:'sandbox',binarySecurityToken:new crypto.X509Certificate(sdkCertificatePem).raw.toString('base64'),secret:'do-not-archive'};
  const sandboxStore={issuer_id:beforeReset.issuer_id,private_key_pem:beforeReset.private_key_pem,
    certificate_pem:certAfterRevoke,onboarding_requests:{[pendingKey]:operatingRequest},production_raw_response:raw,
    compliance_credential:{requestID:'21',environment:'sandbox',binarySecurityToken:new crypto.X509Certificate(certAfterRevoke).raw.toString('base64')}};
  putState.run('onboarding_environment','sandbox');
  putState.run('csid_compliance',JSON.stringify({csid:'21',status:'active',environment:'sandbox'}));
  putState.run(pendingKey,JSON.stringify(operatingRequest));
  putState.run('onboarding_request_production_production',JSON.stringify({stage:'production',status:'pending',environment:'production'}));
  await complianceSecretStore.save(sandboxStore);
  assert.equal((await reset({closeSandbox:true})).st,409);
  assert.equal(archives.length,0);
  db2.prepare("DELETE FROM compliance_state WHERE key='onboarding_request_production_production'").run();
  assert.deepEqual((await reset()).j,{sandboxClosureRequired:true});
  assert.equal(archives.length,0);
  assert.deepEqual(await complianceSecretStore.load(),sandboxStore);
  const archive=complianceSecretStore.archiveSandboxOnboarding;
  complianceSecretStore.archiveSandboxOnboarding=async()=>{throw new Error('QA archive unavailable');};
  assert.equal((await reset({closeSandbox:true})).st,503);
  assert.deepEqual(await complianceSecretStore.load(),sandboxStore);
  complianceSecretStore.archiveSandboxOnboarding=archive;
  const saveCredentials=complianceSecretStore.save;
  complianceSecretStore.save=async value=>{
    if(Object.keys(value).length===1)throw new Error('QA interrupted credential cleanup');
    return saveCredentials(value);
  };
  assert.notEqual((await reset({closeSandbox:true})).st,200);
  complianceSecretStore.save=saveCredentials;
  assert.equal((await reset({closeSandbox:true})).st,409);
  complianceSecretStore.loadSandboxOnboardingArchive=async id=>id===archiveId?archives[0]:null;
  assert.deepEqual((await reset({closeSandbox:true})).j,{ok:true,sandboxArchived:true});
  assert.equal(archives.length,1);
  assert.equal(archives[0].response.requestID,raw.requestID);
  assert.equal(Object.hasOwn(archives[0].response,'secret'),false);
  assert.deepEqual(await complianceSecretStore.load(),{issuer_id:sandboxStore.issuer_id});
  assert.deepEqual(accounting(),accountingBefore);
  assert.equal((await call2('GET','/api/compliance/flow/status',null,cookie2)).j.step,1);
  ok('Legacy Sandbox closes only with explicit confirmation and a successful archive; production remains blocked');

  const {computeCsrFingerprint}=await import('../server/zatca/node-crypto.js');
  const fixtureCsr='-----BEGIN CERTIFICATE REQUEST-----\nUUE=\n-----END CERTIFICATE REQUEST-----';
  const fixtureFingerprint=computeCsrFingerprint(fixtureCsr);
  const compliancePending='onboarding_request_compliance_sandbox';
  const unknownCompliance={stage:'compliance',environment:'sandbox',status:'pending',requestId:null,csrFingerprint:fixtureFingerprint};
  putState.run('onboarding_environment','sandbox');
  putState.run('csr_pem',fixtureCsr);
  putState.run('csr_fingerprint',fixtureFingerprint);
  putState.run(compliancePending,JSON.stringify(unknownCompliance));
  const pendingStore={issuer_id:sandboxStore.issuer_id,private_key_pem:sandboxStore.private_key_pem,
    onboarding_requests:{[compliancePending]:unknownCompliance}};
  await complianceSecretStore.save({...pendingStore,onboarding_requests:{
    [compliancePending]:{...unknownCompliance,csrFingerprint:'another-csr'},
  }});
  assert.equal((await reset({closeSandbox:true})).st,409);
  await complianceSecretStore.save(pendingStore);
  assert.deepEqual((await reset()).j,{sandboxClosureRequired:true,sandboxClosureReason:'unknown_compliance_result'});
  assert.equal(archives.length,1);
  assert.deepEqual(await complianceSecretStore.load(),pendingStore);
  assert.deepEqual((await reset({closeSandbox:true})).j,{ok:true,sandboxArchived:true});
  assert.equal(archives.length,2);
  assert.equal(archives[1].authorityOutcome,'unknown');
  assert.equal(archives[1].response,undefined);
  assert.deepEqual(archives[1].request,unknownCompliance);
  assert.equal(db2.prepare('SELECT value FROM compliance_state WHERE key=?').get(compliancePending),undefined);
  assert.deepEqual(await complianceSecretStore.load(),{issuer_id:sandboxStore.issuer_id});
  assert.deepEqual(accounting(),accountingBefore);
  assert.equal((await call2('GET','/api/compliance/flow/status',null,cookie2)).j.step,1);
  ok('An unresolved Sandbox compliance request with matching local evidence can be archived without claiming an authority outcome');

  server2.close();
  db2.close();

  // ===== اختبار إضافي: انقطاع الشبكة بعد قبول الهيئة (200) وقبل استلام الاستجابة =====
  // محاكاة: الخادم أرسل 200 CLEARED/REPORTED لكن العميل لم يستلم الاستجابة
  // يجب أن تتعافى عبر recoverInterruptedComplianceWork دون تكرار الإرسال

  // إعادة تعيين البيانات لسيناريو جديد
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-network-after-accept-'));
  let storedCredentials3 = null;
  const complianceSecretStore3 = {
    has: () => Boolean(storedCredentials3),
    async save(value) { storedCredentials3 = { ...value }; },
    async load() { return storedCredentials3 ? { ...storedCredentials3 } : null; },
  };
  const { server: server3, db: db3 } = createApp({
    dbFile: path.join(dir3, 'network-after-accept.db'),
    licensePath: path.join(dir3, 'license.json'),
    complianceSecretStore: complianceSecretStore3,
  });
  await new Promise(r => server3.listen(0, '127.0.0.1', r));
  const base3 = `http://127.0.0.1:${server3.address().port}`;
  const call3 = async (m, p, body, ck = '') => {
    const r = await fetch(base3 + p, {
      method: m,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(ck ? { cookie: ck } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text(); let j;
    try { j = JSON.parse(t); } catch { j = t; }
    return { st: r.status, j, r };
  };

  try {
    // إعداد سريع: منشأة، وحدة إصدار، اعتماد
    await call3('POST', '/api/setup', { username: 'owner', password: 'password123', company_name: 'منشأة اختبار انقطاع بعد قبول' });
    const login3 = await call3('POST', '/api/login', { username: 'owner', password: 'password123' });
    const cookie3 = login3.r.headers.get('set-cookie').split(';')[0];

    const companySetup3 = await call3('PUT', '/api/settings/company', { business_activity: 'Retail', vat_number: '300000000000003', cr_number: '1234567890', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' }, cookie3);
    assert.equal(companySetup3.st, 200, `Company setup failed: ${companySetup3.st} ${JSON.stringify(companySetup3.j)}`);

    const issuer3 = await call3('PUT', '/api/compliance/issuer', { name: 'وحدة إصدار', scope: 'central_server' }, cookie3);
    assert.equal(issuer3.st, 200, `Issuer creation failed: ${issuer3.st} ${JSON.stringify(issuer3.j)}`);
    const issuerId3 = issuer3.j.profile.local_id;

    const sdkPrivateKeyPem3 = '-----BEGIN EC PRIVATE KEY-----\nMHQCAQEEIL14JV+5nr/sE8Sppaf2IySovrhVBtt8+yz+g4NRKyz8oAcGBSuBBAAKoUQDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeA==\n-----END EC PRIVATE KEY-----';
    const sdkCertificatePem3 = `-----BEGIN CERTIFICATE-----
MIID3jCCA4SgAwIBAgITEQAAOAPF90Ajs/xcXwABAAA4AzAKBggqhkjOPQQDAjBiMRUwEwYKCZImiZPyLGQBGRYFbG9jYWwxEzARBgoJkiaJk/IsZAEZFgNnb3YxFzAVBgoJkiaJk/IsZAEZFgdleHRnYXp0MRswGQYDVQQDExJQUlpFSU5WT0lDRVNDQTQtQ0EwHhcNMjQwMTExMDkxOTMwWhcNMjkwMTA5MDkxOTMwWjB1MQswCQYDVQQGEwJTQTEmMCQGA1UEChMdTWF4aW11bSBTcGVlZCBUZWNoIFN1cHBseSBMVEQxFjAUBgNVBAsTDVJpeWFkaCBCcmFuY2gxJjAkBgNVBAMTHVRTVC04ODY0MzExNDUtMzk5OTk5OTk5OTAwMDAzMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeKOCAgcwggIDMIGtBgNVHREEgaUwgaKkgZ8wgZwxOzA5BgNVBAQMMjEtVFNUfDItVFNUfDMtZWQyMmYxZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwPMzk5OTk5OTk5OTAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjkyOTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwHQYDVR0OBBYEFEX+YvmmtnYoDf9BGbKo7ocTKYK1MB8GA1UdIwQYMBaAFJvKqqLtmqwskIFzVvpP2PxT+9NnMHsGCCsGAQUFBwEBBG8wbTBrBggrBgEFBQcwAoZfaHR0cDovL2FpYTQuemF0Y2EuZ292LnNhL0NlcnRFbnJvbGwvUFJaRUludm9pY2VTQ0E0LmV4dGdhenQuZ292LmxvY2FsX1BSWkVJTlZPSUNFU0NBNC1DQSgxKS5jcnQwDgYDVR0PAQH/BAQDAgeAMDwGCSsGAQQBgjcVBwQvMC0GJSsGAQQBgjcVCIGGqB2E0PsShu2dJIfO+xnTwFVmh/qlZYXZhD4CAWQCARIwHQYDVR0lBBYwFAYIKwYBBQUHAwMGCCsGAQUFBwMCMCcGCSsGAQQBgjcVCgQaMBgwCgYIKwYBBQUHAwMwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDSAAwRQIhALE/ichmnWXCUKUbca3yci8oqwaLvFdHVjQrveI9uqAbAiA9hC4M8jgMBADPSzmd2uiPJA6gKR3LE03U75eqbC/rXA==
-----END CERTIFICATE-----`;

    await complianceSecretStore3.save({ issuer_id: issuerId3, private_key_pem: sdkPrivateKeyPem3 });
    const csrGen3 = await call3('POST', '/api/compliance/csr/generate', {}, cookie3);
    await call3('PUT', '/api/compliance/certificate', { certificate_pem: sdkCertificatePem3 }, cookie3);

    // ===== اختبار 16أ: انقطاع الشبكة بعد قبول الهيئة (200) وقبل استلام الاستجابة =====
    // محاكاة: الخادم أرسل 200 CLEARED/REPORTED لكن العميل لم يستلم الاستجابة
    // يجب أن تتعافى عبر recoverInterruptedComplianceWork دون تكرار الإرسال
    // والحفاظ على XML الموقع والبصمة وUUID

    // إنشاء فاتورة وإصدارها
    const party3 = (await call3('POST', '/api/parties', { name_ar: 'عميل', vat_number: '399999999800003', cr_number: '1234567890', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' }, cookie3)).j.id;
    const draft3 = await call3('POST', '/api/invoices', { draft: true, lines: [{ description: 'صنف', qty: 1, unit_price: 100, vat_rate: 15 }], party_id: party3, supply_date: '2024-01-15' }, cookie3);
    const draftId3 = draft3.j.id;

    // محاكاة: تم توقيع الفاتورة وجهزت للإرسال (XML موقع محفوظ في invoice_documents)
    const signedXml = '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:ID>TEST-001</cbc:ID><cbc:IssueDate>2024-01-15</cbc:IssueDate><cbc:InvoiceTypeCode>388</cbc:InvoiceTypeCode><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>base64qrdata</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>';
    const qr = 'base64qrdata';
    const crypto3 = await import('node:crypto');
    const invoiceHash = crypto3.createHash('sha256').update(signedXml, 'utf8').digest('base64');
    const uuid = crypto3.randomUUID();

    // حفظ XML الموقع والبصمة في قاعدة البيانات (كما يحدث بعد archiveSignedComplianceDocument)
    const nowIso = new Date().toISOString();
    db3.prepare('INSERT INTO invoice_documents VALUES(?,?,?,?,?,?)').run(draftId3, 'signed_xml', signedXml, invoiceHash, nowIso, nowIso);
    db3.prepare('UPDATE invoices SET qr=? WHERE id=?').run(qr, draftId3);

    // محاكاة حالة sending في الطابور (تم الإرسال للهيئة وقبل استلام الاستجابة)
    db3.prepare("INSERT INTO regulatory_queue(invoice_id,operation,state,attempts,updated_at) VALUES(?,?,?,?,?)").run(draftId3, 'clearance', 'sending', 1, new Date().toISOString());
    db3.prepare("INSERT INTO invoice_issue_requests(request_id,user_id,operation,request_hash,invoice_id,created_at) VALUES(?,?,?,?,?,?)").run(uuid, 1, 'invoice', 'a'.repeat(64), draftId3, new Date().toISOString());

    // استدعاء recoverInterruptedComplianceWork
    const { recoverInterruptedComplianceWork: recover3 } = await import('../server/core.js');
    const recovered = recover3(db3, { now: new Date().toISOString() });
    assert.equal(recovered, 1, 'يجب استرداد 1 عنصر من حالة sending');

    // التخليص المرسل دون نتيجة يبقى معلقًا للتسوية مع تسجيل محاولة
    const queueAfterRecovery = db3.prepare("SELECT state, attempts, last_error FROM regulatory_queue WHERE invoice_id=?").get(draftId3);
    assert.equal(queueAfterRecovery.state, 'blocked');
    assert.equal(queueAfterRecovery.attempts, 2, 'يجب زيادة عدد المحاولات');
    assert.match(queueAfterRecovery.last_error, /^transport: /);

    const attempt = db3.prepare("SELECT * FROM regulatory_attempts WHERE invoice_id=?").get(draftId3);
    assert.ok(attempt);
    assert.equal(attempt.outcome, 'blocked');
    assert.match(attempt.response_summary, /^transport: /);

    // التحقق الحاسم: XML الموقع والبصمة وUUID محفوظون ولم يتغيروا
    const savedDoc = db3.prepare("SELECT content, sha256 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(draftId3);
    assert.ok(savedDoc, 'يجب أن يكون XML الموقع محفوظاً');
    assert.equal(savedDoc.content, signedXml, 'XML الموقع يجب أن يكون محفوظاً دون تغيير');
    assert.equal(savedDoc.sha256, invoiceHash, 'بصمة XML يجب أن تطابق الأصل');

    const savedInvoice = db3.prepare("SELECT qr FROM invoices WHERE id=?").get(draftId3);
    assert.equal(savedInvoice.qr, qr, 'رمز QR يجب أن يكون محفوظاً');

    const savedRequest = db3.prepare("SELECT request_id FROM invoice_issue_requests WHERE invoice_id=?").get(draftId3);
    assert.equal(savedRequest.request_id, uuid, 'UUID طلب الإصدار يجب أن يكون محفوظاً دون تغيير');

    ok('يتوقف التخليص عند غياب نتيجة الهيئة مع الحفاظ على XML والبصمة وUUID');

    // ===== اختبار 16ب: سيناريو قبول الهيئة الفعلي (محاكاة استجابة 200 CLEARED) =====
    // محاكاة: الهيئة قبضت الفاتورة وأرجعت 200 CLEARED لكن العميل لم يستلم
    // البيانات تبقى محفوظة لتسوية رد الهيئة

    // إنشاء فاتورة جديدة للسيناريو الثاني
    const party3b = (await call3('POST', '/api/parties', { name_ar: 'عميل2', vat_number: '399999999800004', cr_number: '1234567891', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' }, cookie3)).j.id;
    const draft3b = await call3('POST', '/api/invoices', { draft: true, lines: [{ description: 'صنف2', qty: 1, unit_price: 200, vat_rate: 15 }], party_id: party3b, supply_date: '2024-01-15' }, cookie3);
    const draftId3b = draft3b.j.id;

    // محاكاة XML موقع وبصمة مختلفة
    const signedXml2 = '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:ID>TEST-002</cbc:ID><cbc:IssueDate>2024-01-15</cbc:IssueDate><cbc:InvoiceTypeCode>388</cbc:InvoiceTypeCode><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>base64qrdata2</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>';
    const qr2 = 'base64qrdata2';
    const invoiceHash2 = crypto3.createHash('sha256').update(signedXml2, 'utf8').digest('base64');
    const uuid2 = crypto3.randomUUID();

    // حفظ XML الموقع - محاكاة archiveSignedComplianceDocument
    db3.prepare('INSERT INTO invoice_documents VALUES(?,?,?,?,?,?)').run(draftId3b, 'signed_xml', signedXml2, invoiceHash2, nowIso, nowIso);
    db3.prepare('UPDATE invoices SET qr=? WHERE id=?').run(qr2, draftId3b);

    // محاكاة أن الهيئة قبضت الفاتورة (200 CLEARED) لكن العميل لم يستلم
    // الحالة في الطابور: sending (تم الإرسال، في انتظار الاستجابة)
    db3.prepare("INSERT INTO regulatory_queue(invoice_id,operation,state,attempts,updated_at) VALUES(?,?,?,?,?)").run(draftId3b, 'clearance', 'sending', 1, new Date().toISOString());
    db3.prepare("INSERT INTO invoice_issue_requests(request_id,user_id,operation,request_hash,invoice_id,created_at) VALUES(?,?,?,?,?,?)").run(uuid2, 1, 'invoice', 'b'.repeat(64), draftId3b, new Date().toISOString());

    // الاسترداد يوقف إعادة الإرسال إلى أن تتضح النتيجة
    const recovered2 = recover3(db3, { now: new Date().toISOString() });
    assert.equal(recovered2, 1, 'يجب استرداد العنصر الثاني');

    // التحقق من الحفاظ على البيانات
    const queueAfterRecovery2 = db3.prepare("SELECT state, attempts FROM regulatory_queue WHERE invoice_id=?").get(draftId3b);
    assert.equal(queueAfterRecovery2.state, 'blocked');
    assert.equal(queueAfterRecovery2.attempts, 2, 'يجب زيادة المحاولات');

    const savedDoc2 = db3.prepare("SELECT content, sha256 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(draftId3b);
    assert.equal(savedDoc2.content, signedXml2, 'XML الموقع الثاني محفوظ');
    assert.equal(savedDoc2.sha256, invoiceHash2, 'بصمة XML الثاني محفوظة');

    const savedRequest2 = db3.prepare("SELECT request_id FROM invoice_issue_requests WHERE invoice_id=?").get(draftId3b);
    assert.equal(savedRequest2.request_id, uuid2, 'UUID الثاني محفوظ');

    ok('اختبار قبول الهيئة قبل انقطاع الاتصال: البيانات محفوظة للتسوية');

    // ===== اختبار إضافي: استعادة DPAPI من نسخة احتياطية =====
    // محاكاة: نسخة احتياطية لمخزن DPAPI تُستعاد على جهاز/بيئة جديدة
    const dir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-dpapi-backup-restore-'));
    let storedCredentials4 = null;
    const complianceSecretStore4 = {
      has: () => Boolean(storedCredentials4),
      async save(value) { storedCredentials4 = { ...value }; },
      async load() { return storedCredentials4 ? { ...storedCredentials4 } : null; },
    };

    // 1. إنشاء البيانات الأصلية وحفظها في "النسخة الاحتياطية"
    const { server: server4a, db: db4a } = createApp({
      dbFile: path.join(dir4, 'original.db'),
      licensePath: path.join(dir4, 'license.json'),
      complianceSecretStore: complianceSecretStore4,
    });
    await new Promise(r => server4a.listen(0, '127.0.0.1', r));
    const base4a = `http://127.0.0.1:${server4a.address().port}`;
    const call4a = async (m, p, body, ck = '') => {
      const r = await fetch(base4a + p, { method: m, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(ck ? { cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await r.text(); let j;
      try { j = JSON.parse(t); } catch { j = t; }
      return { st: r.status, j, r };
    };

    await call4a('POST', '/api/setup', { username: 'owner', password: 'password123', company_name: 'منشأة أصلية' });
    const login4a = await call4a('POST', '/api/login', { username: 'owner', password: 'password123' });
    const cookie4a = login4a.r.headers.get('set-cookie').split(';')[0];

    const companySetup4a = await call4a('PUT', '/api/settings/company', { business_activity: 'Retail', vat_number: '300000000000003', cr_number: '1234567890', street: 'شارع', building_number: '1234', district: 'حي', city: 'الرياض', postal_code: '12345', country_code: 'SA' }, cookie4a);
    assert.equal(companySetup4a.st, 200, `Company setup failed: ${companySetup4a.st} ${JSON.stringify(companySetup4a.j)}`);
    const issuer4a = await call4a('PUT', '/api/compliance/issuer', { name: 'وحدة إصدار أصلية', scope: 'central_server' }, cookie4a);
    assert.equal(issuer4a.st, 200, `Issuer creation failed: ${issuer4a.st} ${JSON.stringify(issuer4a.j)}`);
    const issuerId4a = issuer4a.j.profile.local_id;

    const sdkPrivateKeyPem4 = '-----BEGIN EC PRIVATE KEY-----\nMHQCAQEEIL14JV+5nr/sE8Sppaf2IySovrhVBtt8+yz+g4NRKyz8oAcGBSuBBAAKoUQDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeA==\n-----END EC PRIVATE KEY-----';
    const sdkCertificatePem4 = `-----BEGIN CERTIFICATE-----
MIID3jCCA4SgAwIBAgITEQAAOAPF90Ajs/xcXwABAAA4AzAKBggqhkjOPQQDAjBiMRUwEwYKCZImiZPyLGQBGRYFbG9jYWwxEzARBgoJkiaJk/IsZAEZFgNnb3YxFzAVBgoJkiaJk/IsZAEZFgdleHRnYXp0MRswGQYDVQQDExJQUlpFSU5WT0lDRVNDQTQtQ0EwHhcNMjQwMTExMDkxOTMwWhcNMjkwMTA5MDkxOTMwWjB1MQswCQYDVQQGEwJTQTEmMCQGA1UEChMdTWF4aW11bSBTcGVlZCBUZWNoIFN1cHBseSBMVEQxFjAUBgNVBAsTDVJpeWFkaCBCcmFuY2gxJjAkBgNVBAMTHVRTVC04ODY0MzExNDUtMzk5OTk5OTk5OTAwMDAzMFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAEoWCKa0Sa9FIErTOv0uAkC1VIKXxU9nPpx2vlf4yhMejy8c02XJblDq7tPydo8mq0ahOMmNo8gwni7Xt1KT9UeKOCAgcwggIDMIGtBgNVHREEgaUwgaKkgZ8wgZwxOzA5BgNVBAQMMjEtVFNUfDItVFNUfDMtZWQyMmYxZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwPMzk5OTk5OTk5OTAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjkyOTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwHQYDVR0OBBYEFEX+YvmmtnYoDf9BGbKo7ocTKYK1MB8GA1UdIwQYMBaAFJvKqqLtmqwskIFzVvpP2PxT+9NnMHsGCCsGAQUFBwEBBG8wbTBrBggrBgEFBQcwAoZfaHR0cDovL2FpYTQuemF0Y2EuZ292LnNhL0NlcnRFbnJvbGwvUFJaRUludm9pY2VTQ0E0LmV4dGdhenQuZ292LmxvY2FsX1BSWkVJTlZPSUNFU0NBNC1DQSgxKS5jcnQwDgYDVR0PAQH/BAQDAgeAMDwGCSsGAQQBgjcVBwQvMC0GJSsGAQQBgjcVCIGGqB2E0PsShu2dJIfO+xnTwFVmh/qlZYXZhD4CAWQCARIwHQYDVR0lBBYwFAYIKwYBBQUHAwMGCCsGAQUFBwMCMCcGCSsGAQQBgjcVCgQaMBgwCgYIKwYBBQUHAwMwCgYIKwYBBQUHAwIwCgYIKoZIzj0EAwIDSAAwRQIhALE/ichmnWXCUKUbca3yci8oqwaLvFdHVjQrveI9uqAbAiA9hC4M8jgMBADPSzmd2uiPJA6gKR3LE03U75eqbC/rXA==
-----END CERTIFICATE-----`;

    await complianceSecretStore4.save({ issuer_id: issuerId4a, private_key_pem: sdkPrivateKeyPem4, certificate_pem: sdkCertificatePem4, certificate_revoked: false, revocation_type: null, revoked_at: null });
    const csrGen4a = await call4a('POST', '/api/compliance/csr/generate', {}, cookie4a);
    await call4a('PUT', '/api/compliance/certificate', { certificate_pem: sdkCertificatePem4 }, cookie4a);

    // التحقق من حالة الشهادة قبل "النسخة الاحتياطية"
    const certStatus4a = await call4a('GET', '/api/compliance/certificate', null, cookie4a);
    assert.equal(certStatus4a.j.has_certificate, true);
    assert.equal(certStatus4a.j.revoked, false);
    const expiresAt4a = certStatus4a.j.certificate_expires_at;

    // محاكاة "النسخة الاحتياطية" - نأخذ محتوى مخزن DPAPI
    const backupData = await complianceSecretStore4.load();
    assert.ok(backupData);
    assert.equal(backupData.issuer_id, issuerId4a);
    assert.ok(backupData.private_key_pem);
    assert.ok(backupData.certificate_pem);

    server4a.close();
    db4a.close();

    // 2. "استعادة" على بيئة جديدة - instance جديدة مع نفس قاعدة البيانات ومخزن DPAPI المستعاد
    const { server: server4b, db: db4b } = createApp({
      dbFile: path.join(dir4, 'original.db'), // نفس قاعدة البيانات
      licensePath: path.join(dir4, 'license.json'),
      complianceSecretStore: complianceSecretStore4, // نفس المخزن (محاكاة الاستعادة)
    });
    await new Promise(r => server4b.listen(0, '127.0.0.1', r));
    const base4b = `http://127.0.0.1:${server4b.address().port}`;
    const call4b = async (m, p, body, ck = '') => {
      const r = await fetch(base4b + p, { method: m, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(ck ? { cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await r.text(); let j;
      try { j = JSON.parse(t); } catch { j = t; }
      return { st: r.status, j, r };
    };

    const login4b = await call4b('POST', '/api/login', { username: 'owner', password: 'password123' });
    const cookie4b = login4b.r.headers.get('set-cookie').split(';')[0];

    // التحقق من أن الشهادة والمفتاح استُعيدا بشكل صحيح
    const certStatus4b = await call4b('GET', '/api/compliance/certificate', null, cookie4b);
    assert.equal(certStatus4b.st, 200);
    assert.equal(certStatus4b.j.configured, true);
    assert.equal(certStatus4b.j.has_certificate, true);
    assert.equal(certStatus4b.j.revoked, false);
    assert.equal(certStatus4b.j.certificate_expires_at, expiresAt4a, 'تاريخ انتهاء الصلاحية يجب أن يطابق النسخة الأصلية');

    const keyStatus4b = await call4b('GET', '/api/compliance/issuer/key', null, cookie4b);
    assert.equal(keyStatus4b.st, 200);
    assert.equal(keyStatus4b.j.configured, true);
    assert.equal(keyStatus4b.j.state, 'generated');

    // التحقق من سلامة البيانات في مخزن DPAPI المستعاد
    const restoredData = await complianceSecretStore4.load();
    assert.ok(restoredData);
    assert.equal(restoredData.issuer_id, issuerId4a);
    assert.equal(restoredData.private_key_pem, sdkPrivateKeyPem4, 'المفتاح الخاص يجب أن يطابق النسخة الاحتياطية');
    assert.equal(restoredData.certificate_pem, sdkCertificatePem4, 'الشهادة يجب أن تطابق النسخة الاحتياطية');
    assert.equal(restoredData.certificate_revoked, false);
    assert.equal(restoredData.revocation_type, null);
    assert.equal(restoredData.revoked_at, null);

    // التحقق من تطابق المفتاح العام المستخرج من المفتاح الخاص مع الشهادة
    const crypto = await import('node:crypto');
    const privatePublic = crypto.createPublicKey(crypto.createPrivateKey(restoredData.private_key_pem)).export({format:'der',type:'spki'});
    const { loadEcdsaCertificate } = await import('../server/zatca/node-crypto.js');
    const cert = loadEcdsaCertificate(restoredData.certificate_pem);
    const certificatePublic = cert.publicKey.export({format:'der',type:'spki'});
    assert.ok(privatePublic.equals(certificatePublic), 'المفتاح العام من المفتاح الخاص يجب أن يطابق الشهادة المستعادة');

    ok('اختبار استعادة DPAPI من نسخة احتياطية: المفتاح والشهادة والسلامة التشفيرية محفوظة');

    server4b.close();
    db4b.close();

  } finally {
    server3.close();
    db3.close();
  }

  console.log(`\nنجحت ${n} مجموعة اختبار استرداد الاعتماد المشفرة`);
} finally {
  server.close();
  db.close();
}
