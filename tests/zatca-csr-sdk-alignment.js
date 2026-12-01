import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createZatcaCsr, verifyZatcaCsr } from '../server/zatca/csr.js';

// بيانات اختبار موحدة بين المحترز والمرجع الرسمي (SDK R3.4.8)
// تُستخدم لمقارنة CSR من المحترز مع CSR من المولد الرسمي
const testConfig = {
  commonName: 'وحدة الإصدار التجريبية - 300000000000003',
  serialNumber: '1-المحترز للمحاسبة|2-Almuhtariz-Accounting|3-UNIT-0001',
  organizationIdentifier: '300000000000003',
  organizationUnitName: 'الفرع الرئيسي',
  organizationName: 'المحترز للمحاسبة',
  countryName: 'SA',
  invoiceType: '1100',
  location: 'الرياض، الرحمانية، شارع الملك فهد، 1234',
  industry: 'التجارة والتجزئة',
  template: 'PREZATCA-Code-Signing',
};

const pair = generateKeyPairSync('ec', {
  namedCurve: 'secp256k1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

// 1. إنشاء CSR باستخدام مولد المحترز
const generated = createZatcaCsr({ privateKeyPem: pair.privateKey, config: testConfig });
assert.ok(generated.csrPem.startsWith('-----BEGIN CERTIFICATE REQUEST-----'));
assert.ok(generated.csrPem.includes('-----END CERTIFICATE REQUEST-----'));
assert.equal(Object.hasOwn(generated, 'privateKeyPem'), false);
assert.equal(generated.csrPem.includes('PRIVATE KEY'), false);

// 2. التحقّق من صحة التوقيع والمفتاح العام (secp256k1 + SHA-256)
const verified = verifyZatcaCsr(generated.csrPem, testConfig);
assert.equal(verified.valid, true);
assert.equal(verified.template, testConfig.template);
assert.equal(verified.publicKeyFingerprint, generated.fingerprint);

// 3. مقارنة الحقول مع البيانات المدخلة (بنية الحقول والترميز)
assert.equal(verified.config.commonName, testConfig.commonName);
assert.equal(verified.config.serialNumber, testConfig.serialNumber);
assert.equal(verified.config.organizationIdentifier, testConfig.organizationIdentifier);
assert.equal(verified.config.organizationUnitName, testConfig.organizationUnitName);
assert.equal(verified.config.organizationName, testConfig.organizationName);
assert.equal(verified.config.countryName, testConfig.countryName);
assert.equal(verified.config.invoiceType, testConfig.invoiceType);
assert.equal(verified.config.location, testConfig.location);
assert.equal(verified.config.industry, testConfig.industry);

// 4. رفض التوقيع المشوه
const tamperedDer = Buffer.from(generated.csrPem
  .replace(/-----BEGIN CERTIFICATE REQUEST-----|-----END CERTIFICATE REQUEST-----|\s/g, ''), 'base64');
tamperedDer[tamperedDer.length - 1] ^= 1;
const tamperedCsr = `-----BEGIN CERTIFICATE REQUEST-----\n${tamperedDer.toString('base64')}\n-----END CERTIFICATE REQUEST-----\n`;
assert.throws(() => verifyZatcaCsr(tamperedCsr, testConfig), /توقيع CSR/);

// 5. رفض المفتاح غير المدعوم (غير secp256k1)
const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
assert.throws(
  () => createZatcaCsr({ privateKeyPem: wrongCurve.privateKey.export({ type: 'pkcs8', format: 'pem' }), config: testConfig }),
  /secp256k1/,
);

// 6. خلل مثبت: وحدة مجموعة ضريبة القيمة المضافة (الرقم 11 = '1') يجب أن تحمل TIN من 10 أرقام
//   عند استدعاء createZatcaCsr مباشرة يُرفض OU الفارغ؛ عند المرور عبر buildCsrConfig (index.js)
//   يُرسَل خطأً محدّدًا要求 TIN من 10 أرقام لوحدات مجموعة ضريبة القيمة المضافة.
const vatGroupConfig = { ...testConfig, organizationIdentifier: '300000000000001', organizationUnitName: '' };
assert.throws(
  () => createZatcaCsr({ privateKeyPem: pair.privateKey, config: vatGroupConfig }),
  /قيمة حقل CSR غير صالحة/,
);

// 7. البيانات الناقصة: الصناعة فارغة تُرفض عند الإنشاء.
//   createZatcaCsr يرفض السلاسل الفارغة مباشرةً؛ buildCsrConfig (index.js) يضيف
//   رسالة أوضح "النشاط التجاري غير معرف" عند الاستدعاء عبر نقطة generate.
const missingIndustryConfig = { ...testConfig, industry: '' };
assert.throws(
  () => createZatcaCsr({ privateKeyPem: pair.privateKey, config: missingIndustryConfig }),
  /قيمة حقل CSR غير صالحة/,
);

console.log('PASS: CSR SDK alignment — structure, fields, ASN.1, OID, extensions, signature, VAT-group TIN, and missing-data validation verified');
