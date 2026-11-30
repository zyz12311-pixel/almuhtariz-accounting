import crypto from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { requestOnboarding, OnboardingGatewayError } from './transport.js';
import { buildInvoiceXml, regulatoryCandidateHash } from '../zatca/xml.js';
import { nowRiyadh } from '../lib.js';
import { INIT_HASH } from '../core.js';
import { signWithOfficialSdk } from './runtime-sdk.js';
import { validateWithOfficialSdk } from './runtime-sdk.js';

export async function getOnboardingEnvironment(db, releaseEnvironment) {
  return ['simulation', 'production'].includes(releaseEnvironment)
    ? releaseEnvironment
    : (db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value || 'simulation');
}

export async function requestComplianceCsid({ profile, otp, csrPem, db, complianceSecretStore, releaseEnvironment, onboardingExclusive, saveNewOnboardingCredential }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  
  return onboardingExclusive(async () => {
    if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value) {
      throw new Error('شهادة الامتثال موجودة بالفعل');
    }
    
    const result = await requestOnboarding({
      environment,
      stage: 'compliance',
      otp,
      csr: csrPem,
      fetchImpl: globalThis.fetch,
    });
    
    return saveNewOnboardingCredential(profile, 'compliance', result, environment);
  });
}

export async function generateComplianceSamples({ profile, db, complianceSecretStore, releaseEnvironment, onboardingExclusive }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  
  return onboardingExclusive(async () => {
    const stored = await complianceSecretStore.load();
    const credential = stored.compliance_credential;
    
    if (stored.issuer_id !== profile.local_id || credential?.environment !== environment || !stored.private_key_pem || !stored.certificate_pem) {
      throw new Error('يلزم اعتماد الامتثال قبل توليد العينات');
    }
    
    if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
      throw new Error('اكتمل تسجيل الوحدة');
    }
    
    const company = getSetting(db, 'company');
    const errors = validateIdentity(company);
    if (errors.length) throw new Error(errors.join('؛ '));
    
    const { date, time } = nowRiyadh();
    const batch = crypto.randomUUID().slice(0, 8);
    const buyer = { name_ar: 'عميل عينة امتثال', vat_number: '300000000000003', street: 'شارع العينة', building_number: '1234', district: 'حي العينة', city: 'الرياض', postal_code: '12345', country_code: 'SA' };
    
    const documents = [];
    let pih = INIT_HASH;
    let icv = 0;
    
    for (const kind of ['standard', 'simplified']) {
      const original = 'COMPLIANCE-' + batch + '-' + kind + '-388';
      for (const code of ['388', '381', '383']) {
        const subtotal = code === '388' ? 10000 : 1000;
        const vat = subtotal * 15 / 100;
        const total = subtotal + vat;
        
        const invoice = {
          number: 'COMPLIANCE-' + batch + '-' + kind + '-' + code,
          uuid: crypto.randomUUID(),
          issue_date: date,
          issue_time: time,
          supply_date: date,
          invoice_kind: kind,
          document_code: code,
          icv: ++icv,
          pih,
          payment: 'cash',
          subtotal,
          vat,
          total,
          ref_number: code === '388' ? null : original,
          reason: code === '388' ? null : 'عينة اختبار الامتثال',
          lines: [{
            line_no: 1,
            description: 'عينة امتثال غير محاسبية',
            qty: 1,
            unit_price: subtotal,
            net: subtotal,
            vat,
            total,
            tax_category: 'S',
            vat_rate: 15,
            unit_code: 'PCE'
          }]
        };
        
        const xml = buildInvoiceXml({
          invoice,
          company,
          buyer: kind === 'standard' ? buyer : null,
          taxes: [{ tax_category: 'S', vat_rate: 15, taxable: subtotal, vat }],
          includeQr: false
        });
        
        pih = regulatoryCandidateHash({
          invoice,
          company,
          buyer: kind === 'standard' ? buyer : null,
          taxes: [{ tax_category: 'S', vat_rate: 15, taxable: subtotal, vat }]
        });
        
        documents.push({
          key: code + ':' + (kind === 'standard' ? '01' : '02'),
          number: invoice.number,
          xml
        });
      }
    }
    
    return { documents };
  });
}

export async function checkComplianceDocument({ profile, xml, db, complianceSecretStore, releaseEnvironment, onboardingExclusive }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  
  return onboardingExclusive(async () => {
    const stored = await complianceSecretStore.load();
    const credentials = stored.compliance_credential;
    
    if (stored.issuer_id !== profile.local_id || credentials?.environment !== environment) {
      throw new Error('بيانات الامتثال غير مطابقة');
    }
    
    if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
      throw new Error('اكتمل تسجيل الوحدة');
    }
    
    if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml) > 2000000) {
      throw new Error('ملف XML للامتثال مطلوب');
    }
    
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
      throw new Error('XML غير صالح');
    }
    
    const signed = await signWithOfficialSdk({
      invoiceXml: xml,
      privateKeyPem: stored.private_key_pem,
      certificatePem: stored.certificate_pem
    });
    
    const doc = new DOMParser().parseFromString(signed.xml, 'application/xml');
    const ns = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
    const type = doc.getElementsByTagNameNS(ns, 'InvoiceTypeCode').item(0);
    const uuid = doc.getElementsByTagNameNS(ns, 'UUID').item(0)?.textContent?.trim();
    const key = type?.textContent?.trim() + ':' + type?.getAttribute('name')?.slice(0, 2);
    
    if (!uuid || !['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].includes(key)) {
      throw new Error('نوع مستند الامتثال غير صالح');
    }
    
    const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
    const order = ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'];
    const previous = checks[order[order.indexOf(key) - 1]];
    const expectedPih = key === '388:01' ? INIT_HASH :
      previous?.passed && previous.requestID === credentials.requestID ? previous.invoiceHash : null;
    
    if (!expectedPih) {
      throw new Error('تحقق من العينة السابقة أولاً لإثبات تسلسل البصمات');
    }
    
    await validateWithOfficialSdk(signed.xml, { operation: 'onboarding-check', expectedPih });
    
    const result = await requestOnboarding({
      environment,
      stage: 'check',
      credentials,
      invoice: {
        uuid,
        invoiceHash: signed.invoiceHash,
        invoice: Buffer.from(signed.xml, 'utf8').toString('base64')
      },
      fetchImpl: globalThis.fetch,
    });
    
    const validation = result.validationResults;
    const passed = ['PASS', 'WARNING'].includes(validation?.status) &&
      Array.isArray(validation?.errorMessages) &&
      validation.errorMessages.length === 0 &&
      (key.endsWith(':01') ? result.clearanceStatus === 'CLEARED' : result.reportingStatus === 'REPORTED');
    
    if (checks[key]?.invoiceHash !== signed.invoiceHash) {
      for (const later of order.slice(order.indexOf(key) + 1)) delete checks[later];
    }
    
    checks[key] = {
      requestID: credentials.requestID,
      passed,
      invoiceHash: signed.invoiceHash,
      checked_at: new Date().toISOString(),
      status: validation?.status || 'UNKNOWN'
    };
    
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('onboarding_checks',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(checks));
    
    return { key, passed, checks };
  });
}

export async function requestProductionCsid({ profile, db, complianceSecretStore, releaseEnvironment, onboardingExclusive, saveNewOnboardingCredential }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  
  return onboardingExclusive(async () => {
    if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
      throw new Error('شهادة التشغيل موجودة بالفعل');
    }
    
    const stored = await complianceSecretStore.load();
    const credentials = stored.compliance_credential;
    
    if (stored.issuer_id !== profile.local_id || credentials?.environment !== environment) {
      throw new Error('بيانات الامتثال لا تطابق الوحدة والبيئة');
    }
    
    const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
    if (!['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].every(k => checks[k]?.requestID === credentials.requestID && checks[k]?.passed === true)) {
      throw new Error('أكمل فحوصات الامتثال الستة أولاً');
    }
    
    const result = await requestOnboarding({
      environment,
      stage: 'production',
      requestId: credentials.requestID,
      credentials,
      fetchImpl: globalThis.fetch,
    });
    
    return saveNewOnboardingCredential(profile, 'production', result, environment);
  });
}

export async function checkReadiness({ profile, db, complianceSecretStore, complianceIssuanceInstance, releaseEnvironment }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  const stored = await complianceSecretStore.load();
  const credentials = stored.production_credential;
  const acceptance = complianceAcceptance();
  const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
  const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  
  const checksList = [];
  
  checksList.push({
    name: 'بيئة التسجيل',
    passed: environment === 'production',
    message: environment === 'production' ? 'إنتاج' : 'محاكاة',
    required: true
  });
  
  checksList.push({
    name: 'بيانات المنشأة',
    passed: validateIdentity(getSetting(db, 'company')).length === 0,
    message: validateIdentity(getSetting(db, 'company')).length === 0 ? 'مكتملة' : validateIdentity(getSetting(db, 'company')).join('؛ '),
    required: true
  });
  
  checksList.push({
    name: 'وحدة الإصدار',
    passed: Boolean(profile && profile.company_vat_matches),
    message: profile && profile.company_vat_matches ? 'مطابق' : 'غير مهيأ أو غير مطابق',
    required: true
  });
  
  checksList.push({
    name: 'المفتاح والشهادة',
    passed: stored.issuer_matches && stored.has_private_key && stored.has_certificate,
    message: stored.issuer_matches && stored.has_private_key && stored.has_certificate ? 'مهيأة' : 'مفتاح/شهادة غير مهيأة أو غير مطابقة',
    required: true
  });
  
  checksList.push({
    name: 'CSID الامتثال',
    passed: complianceCsid && JSON.parse(complianceCsid).status === 'active',
    message: complianceCsid && JSON.parse(complianceCsid).status === 'active' ? 'نشط' : 'غير موجود أو غير نشط',
    required: true
  });
  
  checksList.push({
    name: 'CSID الإنتاج',
    passed: productionCsid && JSON.parse(productionCsid).status === 'active',
    message: productionCsid && JSON.parse(productionCsid).status === 'active' ? 'نشط' : 'غير موجود أو غير نشط',
    required: true
  });
  
  checksList.push({
    name: 'فحوصات الامتثال الستة',
    passed: ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].every(k => checks[k]?.passed === true && checks[k]?.requestID === stored.compliance_credential?.requestID),
    message: ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].every(k => checks[k]?.passed === true && checks[k]?.requestID === stored.compliance_credential?.requestID) ? 'مكتملة' : 'بعض الفحوصات غير مكتملة أو غير مطابقة',
    required: true
  });
  
  checksList.push({
    name: 'اختبارات القبول',
    passed: acceptance.pending === 0,
    message: acceptance.pending === 0 ? 'مكتملة' : acceptance.pending + ' اختبار معلق',
    required: true
  });
  
  checksList.push({
    name: 'محرك الإصدار',
    passed: Boolean(complianceIssuanceInstance),
    message: complianceIssuanceInstance ? 'مهيأ' : 'غير مهيأ',
    required: true
  });
  
  checksList.push({
    name: 'إعداد SDK الرسمي',
    passed: stored.certificate_pem && stored.private_key_pem,
    message: stored.certificate_pem && stored.private_key_pem ? 'جاهز' : 'غير جاهز',
    required: true
  });
  
  const allPassed = checksList.filter(c => c.required).every(c => c.passed);
  const productionReady = environment === 'production' && allPassed;
  
  return {
    ready: allPassed,
    productionReady,
    environment,
    checks: checksList,
    summary: allPassed ? 'النظام جاهز لتفعيل الإصدار الرسمي' : 'أكمل المتطلبات أعلاه قبل التفعيل',
    details: {
      complianceCsid: complianceCsid ? JSON.parse(complianceCsid) : null,
      productionCsid: productionCsid ? JSON.parse(productionCsid) : null,
      acceptance: { total: acceptance.total, passed: acceptance.passed, pending: acceptance.pending },
    }
  };
}

function validateIdentity(company) {
  const errors = [];
  if (!company.name_ar?.trim()) errors.push('اسم المنشأة بالعربية مطلوب');
  if (!company.vat_number?.trim()) errors.push('الرقم الضريبي مطلوب');
  else if (!/^3\d{13}3$/.test(company.vat_number)) errors.push('الرقم الضريبي يجب أن يكون 15 رقمًا يبدأ وينتهي بـ 3');
  if (!company.street?.trim()) errors.push('الشارع مطلوب');
  if (!company.building_number?.trim()) errors.push('رقم المبنى مطلوب');
  if (!company.district?.trim()) errors.push('الحي مطلوب');
  if (!company.city?.trim()) errors.push('المدينة مطلوبة');
  if (!company.postal_code?.trim()) errors.push('الرمز البريدي مطلوب');
  if (!company.country_code?.trim()) errors.push('رمز الدولة مطلوب');
  return errors;
}

function getSetting(db, key) {
  return db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ? JSON.parse(db.prepare("SELECT value FROM settings WHERE key=?").get(key).value) : {};
}

function complianceValue(key) {
  return db.prepare("SELECT value FROM compliance_state WHERE key=?").get(key)?.value;
}

function issuerProfile() {
  return JSON.parse(complianceValue('issuer_profile') || 'null');
}

import { complianceAcceptance } from '../compliance-acceptance.js';