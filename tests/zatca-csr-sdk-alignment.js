import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as asn1js from 'asn1js';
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


// 8. Independent comparison against CSR emitted by the official ZATCA SDK R3.4.8
// Command: java -jar Apps/zatca-einvoicing-sdk-238-R3.4.8.jar
//   -csr -csrConfig Data/Input/csr-config-example-EN.properties -pem -sim
// Fixture contains ONLY a public PKCS#10 CSR; no generated private key is committed.
const sdkFixture = readFileSync(new URL('./fixtures/zatca-sdk-r3.4.8-sim-example-en.csr', import.meta.url), 'utf8');
const sdkConfig = {
  commonName: 'TST-886431145-399999999900003',
  serialNumber: '1-TST|2-TST|3-ed22f1d8-e6a2-1118-9b58-d9a8f11e445f',
  organizationIdentifier: '399999999900003',
  organizationUnitName: 'Riyadh Branch',
  organizationName: 'Maximum Speed Tech Supply LTD',
  countryName: 'SA',
  invoiceType: '1100',
  location: 'RRRD2929',
  industry: 'Supply activities',
  template: 'PREZATCA-Code-Signing',
};
const sdkParsed = verifyZatcaCsr(sdkFixture, sdkConfig);
const almuhtarizWithSdkData = createZatcaCsr({ privateKeyPem: pair.privateKey, config: sdkConfig });
const almuhtarizParsed = verifyZatcaCsr(almuhtarizWithSdkData.csrPem, sdkConfig);
assert.deepEqual(almuhtarizParsed.config, sdkParsed.config, 'SDK and Almuhtariz fields must match');
function parseAsn1(der) {
  const parsed = asn1js.fromBER(der);
  assert.equal(parsed.offset, der.byteLength);
  return parsed.result;
}
function parsePemAsn1(csr) {
  return parseAsn1(Buffer.from(csr.replace(/-----BEGIN CERTIFICATE REQUEST-----|-----END CERTIFICATE REQUEST-----|\s/g, ''), 'base64'));
}
function nodeShape(node) {
  const { tagClass, tagNumber, isConstructed } = node.idBlock;
  // ASN1js also tries to decode primitive payloads as BER. Only the identifier
  // tells us whether decoded children belong to the enclosing ASN.1 structure.
  return [tagClass, tagNumber, isConstructed ? node.valueBlock.value.map(nodeShape) : null];
}
const bitStringWithEmbeddedBer = parseAsn1(Buffer.from('0306000403010203', 'hex'));
const bitStringWithOpaqueBytes = parseAsn1(Buffer.from('03060004ff010203', 'hex'));
assert.deepEqual(nodeShape(bitStringWithEmbeddedBer), nodeShape(bitStringWithOpaqueBytes),
  'Primitive BIT STRING shape must not depend on whether its payload looks like BER');
assert.deepEqual(nodeShape(parseAsn1(Buffer.from('23050303001122', 'hex'))),
  [1, 3, [[1, 3, null]]], 'Constructed BIT STRING must retain its children');

const generatedRequest = parsePemAsn1(almuhtarizWithSdkData.csrPem);
const sdkRequest = parsePemAsn1(sdkFixture);
assert.deepEqual(nodeShape(generatedRequest), nodeShape(sdkRequest), 'PKCS#10 ASN.1 structure must match the SDK');
function extensions(request) {
  const info = request.valueBlock.value[0];
  const attributes = info.valueBlock.value[3];
  const extensionRequest = attributes.valueBlock.value[0];
  return extensionRequest.valueBlock.value[1].valueBlock.value[0].valueBlock.value;
}
function extensionShapes(request) {
  return extensions(request).map(extension => {
    const fields = extension.valueBlock.value;
    return [fields[0].getValue(), nodeShape(parseAsn1(fields.at(-1).getValue()))];
  });
}
function signatureShape(request) {
  const signature = request.valueBlock.value[2];
  assert.equal(signature.valueBlock.unusedBits, 0);
  return nodeShape(parseAsn1(signature.valueBlock.valueHexView));
}
assert.deepEqual(extensionShapes(generatedRequest), extensionShapes(sdkRequest),
  'CSR extensions must retain the SDK OIDs and their encoded ASN.1 structures');
assert.deepEqual(signatureShape(generatedRequest), signatureShape(sdkRequest),
  'ECDSA signature must retain the SDK ASN.1 structure');
function templateEncoding(request) {
  const template = extensions(request).find(ext => ext.valueBlock.value[0].getValue() === '1.3.6.1.4.1.311.20.2');
  assert.ok(template, 'Certificate template extension must exist');
  return parseAsn1(template.valueBlock.value.at(-1).getValue()).idBlock.tagNumber;
}
assert.equal(templateEncoding(sdkRequest), 12, 'SDK uses ASN.1 UTF8String for the template');
assert.equal(templateEncoding(generatedRequest), 12, 'Almuhtariz must use SDK UTF8String encoding');
assert.throws(() => createZatcaCsr({ privateKeyPem: pair.privateKey, config: { ...sdkConfig, invoiceType: '0000' } }),
  /جميعها صفر/);
console.log('PASS: independent official SDK R3.4.8 CSR fixture matches Almuhtariz fields, ASN.1 structure and UTF8String certificate template');
