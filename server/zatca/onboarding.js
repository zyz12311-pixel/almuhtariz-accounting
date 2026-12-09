import crypto from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { requestOnboarding, OnboardingGatewayError, redactLogText } from './transport.js';
import { tx } from '../db.js';
import { buildInvoiceXml, regulatoryCandidateHash } from '../zatca/xml.js';
import { nowRiyadh } from '../lib.js';
import { getSetting as readSetting, INIT_HASH } from '../core.js';
import { signWithOfficialSdk } from './runtime-sdk.js';
import { validateWithOfficialSdk } from './runtime-sdk.js';
import { getOfficialSdkRuntime, checkOfficialSdkConfiguration } from './runtime-sdk.js';
import { decodeZatcaCertificate, computeCsrFingerprint, loadEcdsaPrivateKey } from './node-crypto.js';
import { verifyZatcaCsr } from './csr.js';

export async function getOnboardingEnvironment(db, releaseEnvironment) {
  return ['simulation', 'production', 'sandbox'].includes(releaseEnvironment)
    ? releaseEnvironment
    : (db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value || 'simulation');
}

// Determine required compliance document keys from CSR invoiceType (4-bit TSCZ field)
// Bit 1 (T, MSB): Standard invoicing - enables 388:01, 381:01, 383:01
// Bit 2 (S): Simplified invoicing - enables 388:02, 381:02, 383:02
// Bit 3 (C): Reserved for future use - MUST be 0
// Bit 4 (Z, LSB): Reserved for future use - MUST be 0
// Valid combinations: 1000 (standard), 0100 (simplified), 1100 (both)
// Invalid: 0000, 1111, any with bits 3/4 set
export function getRequiredComplianceKeys(invoiceType) {
  if (!invoiceType || typeof invoiceType !== 'string' || !/^[01]{4}$/.test(invoiceType)) {
    throw new Error('invoiceType في CSR يجب أن يكون سلسلة من 4 أرقام (TSCZ)');
  }
  const bits = invoiceType.split('').map(b => b === '1');
  
  // Validate reserved bits (C and Z must be 0)
  if (bits[2] || bits[3]) {
    throw new Error('البتان الثالث والرابع (C, Z) في invoiceType محجوزان ويجب أن يكونا صفرًا');
  }
  
  const hasStandard = bits[0];  // T bit
  const hasSimplified = bits[1]; // S bit
  
  if (!hasStandard && !hasSimplified) {
    throw new Error('invoiceType في CSR لا يمكن أن يكون 0000 (جميعها صفر)؛ يجب تفعيل الفوترة القياسية و/أو المبسطة');
  }
  
  const keys = [];
  if (hasStandard) {
    keys.push('388:01', '381:01', '383:01'); // Standard: Invoice, Credit Note, Debit Note
  }
  if (hasSimplified) {
    keys.push('388:02', '381:02', '383:02'); // Simplified: Invoice, Credit Note, Debit Note
  }
  
  return keys;
}

export async function recordOnboardingRequestState(db, complianceSecretStore, stage, environment, csrPem, requestId) {
  const fingerprint = csrPem ? computeCsrFingerprint(csrPem) : null;
  const state = {
    stage,
    environment,
    csrFingerprint: fingerprint,
    requestId: requestId || null,
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const key = `onboarding_request_${stage}_${environment}`;
  db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(key, JSON.stringify(state));
  
  // Also save to DPAPI for cross-process recovery
  if (complianceSecretStore && typeof complianceSecretStore.saveRawResponse === 'function') {
    const stored = await complianceSecretStore.load();
    const existingRequests = stored.onboarding_requests || {};
    existingRequests[key] = state;
    await complianceSecretStore.save({ ...stored, onboarding_requests: existingRequests });
  }
  
  return state;
}

export async function checkPendingOnboardingRequests(db, complianceSecretStore) {
  const pendingRequests = [];
  
  // Check SQLite for pending requests
  const sqliteKeys = db.prepare("SELECT key, value FROM compliance_state WHERE key LIKE 'onboarding_request_%'").all();
  for (const row of sqliteKeys) {
    try {
      const state = JSON.parse(row.value);
      if (state.status === 'pending') {
        pendingRequests.push({ source: 'sqlite', key: row.key, ...state });
      }
    } catch {}
  }
  
  // Check DPAPI for pending requests
  if (complianceSecretStore && complianceSecretStore.has()) {
    try {
      const stored = await complianceSecretStore.load();
      const requests = stored.onboarding_requests || {};
      for (const [key, state] of Object.entries(requests)) {
        if (state.status === 'pending') {
          pendingRequests.push({ source: 'dpapi', key, ...state });
        }
      }
    } catch {}
  }
  
  return pendingRequests;
}

function readOnboardingState(db, key) {
  const row = db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key);
  return row ? JSON.parse(row.value) : null;
}

function certificatePublicKeyFingerprint(certificate) {
  return crypto.createHash('sha256').update(certificate.publicKey.export({ format: 'der', type: 'spki' })).digest('hex');
}

// SHA-256 of the public key in the documented Developer Portal Swagger response.
const sandboxExamplePublicKey = '54f60513569c656c93d0818103368442b6ff9b95d5d7078c0bceef3a45dd8682';

export function isSandboxOperatingExample({ profile, stored, csrPem }) {
  const response = stored?.production_raw_response;
  const compliance = stored?.compliance_credential;
  if (!profile?.company_vat_matches || !csrPem || stored?.issuer_id !== profile.local_id ||
      compliance?.environment !== 'sandbox' || response?.environment !== 'sandbox' ||
      !response.requestID || !response.secret || !compliance.requestID ||
      (response.httpStatus !== undefined && response.httpStatus !== 200) ||
      response.issuerId !== profile.local_id || response.vat !== profile.company_vat_number ||
      response.csrFingerprint !== computeCsrFingerprint(csrPem) ||
      String(response.complianceRequestId) !== String(compliance.requestID)) return false;
  try {
    return certificatePublicKeyFingerprint(decodeZatcaCertificate(response.binarySecurityToken).certificate) === sandboxExamplePublicKey;
  } catch {
    return false;
  }
}

async function verifyOperatingRequestLinkage(profile, stored, csr, environment) {
  let verified;
  let issuerKey;
  try {
    verified = verifyZatcaCsr(csr);
    if (stored.key_id) {
      const { getPublicKeySpki } = await import('./windows-ksp.js');
      issuerKey = await getPublicKeySpki(stored.key_id);
    } else {
      const key = loadEcdsaPrivateKey(stored.private_key_pem).nodeKey;
      issuerKey = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
    }
  } catch {
    throw new OnboardingGatewayError('تعذر التحقق من طلب CSR أو مفتاح وحدة الإصدار قبل طلب شهادة التشغيل', 409);
  }
  if (verified.config.organizationIdentifier !== profile.company_vat_number ||
      verified.publicKeyFingerprint !== crypto.createHash('sha256').update(issuerKey).digest('hex')) {
    throw new OnboardingGatewayError('طلب CSR لا يطابق هوية المنشأة أو مفتاح وحدة الإصدار', 409);
  }

  const compliance = stored.compliance_credential;
  const recorded = stored.compliance_raw_response;
  if (recorded?.csrFingerprint && (recorded.csrFingerprint !== computeCsrFingerprint(csr) ||
      recorded.environment !== environment || recorded.issuerId !== profile.local_id ||
      recorded.vat !== profile.company_vat_number || String(recorded.requestID) !== String(compliance.requestID))) {
    throw new OnboardingGatewayError('بيانات طلب شهادة الامتثال المحفوظة لا تطابق CSR الحالي ووحدة الإصدار', 409);
  }
  const certificate = decodeZatcaCertificate(compliance.binarySecurityToken).certificate;
  const now = Date.now();
  if (!(Date.parse(certificate.validFrom) <= now && now < Date.parse(certificate.validTo)) ||
      certificatePublicKeyFingerprint(certificate) !== verified.publicKeyFingerprint) {
    throw new OnboardingGatewayError('شهادة الامتثال خارج فترة صلاحيتها أو لا تطابق المفتاح العام في CSR', 409);
  }
  return verified.publicKeyFingerprint;
}

function verifyOperatingResponse(result, fingerprint, environment) {
  const certificate = decodeZatcaCertificate(result.binarySecurityToken).certificate;
  if (certificatePublicKeyFingerprint(certificate) !== fingerprint) {
    throw new OnboardingGatewayError(environment === 'sandbox'
      ? 'أعادت Sandbox شهادة تشغيل بمفتاح عام مختلف عن مفتاح الوحدة. رفض المحترز حفظها.'
      : 'شهادة التشغيل المستلمة لا تطابق المفتاح العام في CSR. راجع حالة الطلب في بوابة فاتورة.', 409);
  }
  const now = Date.now();
  if (!(Date.parse(certificate.validFrom) <= now && now < Date.parse(certificate.validTo))) {
    throw new OnboardingGatewayError('شهادة التشغيل المستلمة خارج فترة صلاحيتها', 409);
  }
}

async function resolvePendingOnboardingRequest(db, store, stage, environment, status = 'failed') {
  const key = 'onboarding_request_' + stage + '_' + environment;
  const state = readOnboardingState(db, key);
  const resolution = { status, resolvedAt: new Date().toISOString() };
  if (store?.has()) {
    const stored = await store.load();
    const pending = stored.onboarding_requests?.[key];
    if (pending?.status === 'pending') {
      await store.save({ ...stored, onboarding_requests: { ...stored.onboarding_requests, [key]: { ...pending, ...resolution } } });
    }
  }
  if (state?.status === 'pending') {
    db.prepare('UPDATE compliance_state SET value=? WHERE key=?').run(JSON.stringify({ ...state, ...resolution }), key);
  }
}

export async function handleUnknownOnboardingResult({ profile, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential, stage, environment }) {
  const stored = await complianceSecretStore.load();
  const raw = await complianceSecretStore.loadRawResponse?.(stage);
  const activeEnvironment = await getOnboardingEnvironment(db, releaseEnvironment);
  const csr = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
  const fingerprint = csr ? computeCsrFingerprint(csr) : null;
  const stateKey = 'onboarding_request_' + stage + '_' + environment;
  const pending = [readOnboardingState(db, stateKey), stored.onboarding_requests?.[stateKey]];
  const compliance = stored.compliance_credential;
  const matchingRequestIds = [String(raw?.requestID)];
  if (stage === 'production' && compliance?.environment === environment && raw?.complianceRequestId &&
      String(raw.complianceRequestId) === String(compliance.requestID)) {
    matchingRequestIds.push(String(compliance.requestID));
  }
  if (!raw?.requestID || environment !== activeEnvironment || raw.environment !== environment ||
      stored.issuer_id !== profile.local_id || raw.issuerId !== profile.local_id || !profile.company_vat_matches ||
      raw.vat !== profile.company_vat_number || !fingerprint || raw.csrFingerprint !== fingerprint ||
      (stage === 'production' && matchingRequestIds.length !== 2) ||
      pending.some(state => state?.status === 'pending' && (
        (state.csrFingerprint && state.csrFingerprint !== fingerprint) ||
        (state.requestId && !matchingRequestIds.includes(String(state.requestId)))
      ))) {
    throw new OnboardingGatewayError('تعذر التحقق من الاستجابة المحفوظة للطلب المعلق. راجع حالة الطلب في بوابة فاتورة قبل إعادة الطلب.', 409);
  }
  if (stage === 'production' && ['sandbox', 'production'].includes(environment)) {
    const publicKey = await verifyOperatingRequestLinkage(profile, stored, csr, environment);
    verifyOperatingResponse(raw, publicKey, environment);
  }
  const result = await saveNewOnboardingCredential(profile, stage, raw, environment);
  await resolvePendingOnboardingRequest(db, complianceSecretStore, stage, environment, 'resolved');
  return result;
}

export async function syncSqliteFromDpapi(db, complianceSecretStore, profile) {
  if (!complianceSecretStore || !complianceSecretStore.has()) return;
  
  try {
    const stored = await complianceSecretStore.load();
    if (!stored || stored.issuer_id !== profile.local_id) return;
    
    const environment = stored.compliance_credential?.environment || stored.production_credential?.environment;
    if (!environment) return;
    
    // Sync compliance CSID if missing in SQLite
    const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
    if (!complianceCsid && stored.compliance_credential?.requestID) {
      const metadata = {
        csid: String(stored.compliance_credential.requestID),
        status: 'active',
        requested_at: stored.compliance_credential.received_at || new Date().toISOString(),
        environment: stored.compliance_credential.environment,
      };
      db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run('csid_compliance', JSON.stringify(metadata));
    }
    
    // Sync production CSID if missing in SQLite
    const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
    if (!productionCsid && stored.production_credential?.requestID) {
      const metadata = {
        csid: String(stored.production_credential.requestID),
        status: 'active',
        requested_at: stored.production_credential.received_at || new Date().toISOString(),
        environment: stored.production_credential.environment,
      };
      db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run('csid_production', JSON.stringify(metadata));
    }
    
    // Sync onboarding environment if missing
    const onboardingEnv = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value;
    if (!onboardingEnv) {
      db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run('onboarding_environment', environment);
    }
    
    // Sync issuer profile registration status if needed
    const issuerProfile = db.prepare("SELECT value FROM compliance_state WHERE key='issuer_profile'").get()?.value;
    if (issuerProfile) {
      try {
        const parsed = JSON.parse(issuerProfile);
        if (parsed.registration_status !== 'registered' && (stored.compliance_credential?.requestID || stored.production_credential?.requestID)) {
          parsed.registration_status = 'registered';
          parsed.official_identifier = parsed.official_identifier || stored.compliance_credential?.requestID || stored.production_credential?.requestID;
          db.prepare("UPDATE compliance_state SET value=? WHERE key='issuer_profile'").run(JSON.stringify(parsed));
        }
      } catch {}
    }

    // Resolve pending onboarding requests if credentials exist
    if (stored.compliance_credential) {
      const key = `onboarding_request_compliance_${environment}`;
      // Resolve in SQLite (resolve both pending and failed)
      db.prepare("UPDATE compliance_state SET value=? WHERE key=?")
        .run(JSON.stringify({ status: 'resolved', resolvedAt: new Date().toISOString() }), key);
      // Resolve in DPAPI
      if (complianceSecretStore && complianceSecretStore.has()) {
        try {
          const stored2 = await complianceSecretStore.load();
          const requests = stored2.onboarding_requests || {};
          if (requests[key] && (requests[key].status === 'pending' || requests[key].status === 'failed')) {
            requests[key] = { ...requests[key], status: 'resolved', resolvedAt: new Date().toISOString() };
            await complianceSecretStore.save({ ...stored2, onboarding_requests: requests });
          }
        } catch {}
      }
    }
    if (stored.production_credential) {
      const key = `onboarding_request_production_${environment}`;
      // Resolve in SQLite (resolve both pending and failed)
      db.prepare("UPDATE compliance_state SET value=? WHERE key=?")
        .run(JSON.stringify({ status: 'resolved', resolvedAt: new Date().toISOString() }), key);
      // Resolve in DPAPI
      if (complianceSecretStore && complianceSecretStore.has()) {
        try {
          const stored2 = await complianceSecretStore.load();
          const requests = stored2.onboarding_requests || {};
          if (requests[key] && (requests[key].status === 'pending' || requests[key].status === 'failed')) {
            requests[key] = { ...requests[key], status: 'resolved', resolvedAt: new Date().toISOString() };
            await complianceSecretStore.save({ ...stored2, onboarding_requests: requests });
          }
        } catch {}
      }
    }
  } catch (error) {
    console.warn('[SQLite Sync from DPAPI] Failed:', error.message);
  }
}

export function detectIncompleteOnboarding(db) {
  const csrPem = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
  const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
  const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
  const onboardingEnvironment = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value || 'simulation';

  if (csrPem && !complianceCsid) {
    return { incomplete: true, stage: 'compliance', environment: onboardingEnvironment, message: 'استئناف تسجيل الامتثال: CSR موجود لكن شهادة الامتثال مفقودة' };
  }
  if (complianceCsid && !productionCsid) {
    try {
      const parsed = JSON.parse(complianceCsid);
      if (parsed.status === 'active') {
        return { incomplete: true, stage: 'production', environment: onboardingEnvironment, message: 'استئناف تسجيل الإنتاج: شهادة امتثال نشطة لكن شهادة الإنتاج مفقودة' };
      }
    } catch {}
  }
  return { incomplete: false };
}

export async function resumeOnboarding({ profile, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential }) {
  const detection = detectIncompleteOnboarding(db);
  if (!detection.incomplete) return { resumed: false };

  const { stage, message } = detection;
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  if (stage === 'production') {
    const stored = await complianceSecretStore.load();
    const credentials = stored.compliance_credential;
    if ((!stored.key_id && !stored.private_key_pem) || !stored.certificate_pem || !credentials?.requestID) {
      throw new Error('مفتاح الوحدة أو شهادة الامتثال مفقودان؛ لا يمكن استئناف التسجيل');
    }
    const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
    const config = readOnboardingState(db, 'csr_config');
    const requiredKeys = getRequiredComplianceKeys(config?.invoiceType || '1100');
    if (!requiredKeys.every(key => checks[key]?.requestID === credentials.requestID && checks[key]?.passed === true)) {
      throw new Error('فحوصات الامتثال المطلوبة غير مكتملة؛ لا يمكن استئناف تسجيل الإنتاج');
    }
  }
  await handleUnknownOnboardingResult({ profile, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential, stage, environment });
  return { resumed: true, stage, environment, message };
}

async function submitCertificateRequest({ db, complianceSecretStore, environment, stage, csrPem, requestId, send }) {
  const key = "onboarding_request_" + stage + "_" + environment;
  const stored = await complianceSecretStore.load();
  if (readOnboardingState(db, key)?.status === 'pending' || stored.onboarding_requests?.[key]?.status === 'pending') {
    throw new OnboardingGatewayError(stage==='compliance'
      ?'يوجد طلب شهادة امتثال سابق لم تُحسم نتيجته. لم يُرسل طلب جديد إلى الهيئة'
      :'A previous authority request is unresolved',409);
  }
  await recordOnboardingRequestState(db,complianceSecretStore,stage,environment,csrPem,requestId);
  try { return await send(); }
  catch (error) {
    if (error instanceof OnboardingGatewayError && [400,401,403,422].includes(error.httpStatus)) {
      await resolvePendingOnboardingRequest(db,complianceSecretStore,stage,environment);
    }
    throw error;
  }
}

export async function requestComplianceCsid({ profile, otp, csrPem, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value) {
    throw new Error('شهادة الامتثال موجودة بالفعل');
  }

  const csrFingerprint = computeCsrFingerprint(csrPem);
  if (await complianceSecretStore.loadRawResponse?.('compliance')) {
    const currentCsr = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
    if (!currentCsr || csrFingerprint !== computeCsrFingerprint(currentCsr)) {
      throw new OnboardingGatewayError('طلب CSR لا يطابق طلب الوحدة الحالي', 409);
    }
    return handleUnknownOnboardingResult({ profile, db, complianceSecretStore, releaseEnvironment,
      saveNewOnboardingCredential, stage: 'compliance', environment });
  }

  const result = await submitCertificateRequest({ db,complianceSecretStore,environment,stage:'compliance', csrPem,
    send: () => requestOnboarding({
    environment,
    stage: 'compliance',
    otp,
    csr: csrPem,
    fetchImpl: globalThis.fetch,
  })
  });

  // Save raw ZATCA response BEFORE updating state (crash-safe)
  if (typeof complianceSecretStore.saveRawResponse === 'function') {
    await complianceSecretStore.saveRawResponse({ ...result, environment, issuerId: profile.local_id, vat: profile.company_vat_number, csrFingerprint }, 'compliance');
  }

  // Update request state with ZATCA requestID
  await recordOnboardingRequestState(db, complianceSecretStore, 'compliance', environment, csrPem, result.requestID);

  const credential = await saveNewOnboardingCredential(profile, 'compliance', result, environment);
  await resolvePendingOnboardingRequest(db, complianceSecretStore, 'compliance', environment, 'resolved');
  return credential;
}

export async function generateComplianceSamples({ profile, db, complianceSecretStore, releaseEnvironment, getSetting, validateIdentity, regulatoryCandidateHash: customRegulatoryCandidateHash, buildInvoiceXml: customBuildInvoiceXml, signWithOfficialSdk: customSignWithOfficialSdk }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);

  const regulatoryCandidateHashFn = customRegulatoryCandidateHash || (await import('../zatca/xml.js')).regulatoryCandidateHash;
  const buildInvoiceXmlFn = customBuildInvoiceXml || (await import('../zatca/xml.js')).buildInvoiceXml;
  const signFn = customSignWithOfficialSdk || signWithOfficialSdk;

  const stored = await complianceSecretStore.load();
  if (environment === 'production' && !stored.key_id) throw new Error('Production compliance samples require a protected issuer key');
  const credential = stored.compliance_credential;

  // Accept both KSP-backed keys (key_id) and exportable keys (private_key_pem)
  if (stored.issuer_id !== profile.local_id || credential?.environment !== environment || (!stored.key_id && !stored.private_key_pem) || stored.certificate_revoked) {
    throw new Error('يلزم اعتماد الامتثال قبل توليد العينات');
  }

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
    throw new Error('اكتمل تسجيل الوحدة');
  }
  const complianceCertificate = decodeZatcaCertificate(credential.binarySecurityToken).pem;

  const company = getSetting(db, 'company');
  const errors = validateIdentity(company);
  if (errors.length) throw new Error(errors.join('؛ '));

  // Read locked CSR config to determine required document types from invoiceType
  // The invoiceType is permanently bound to the CSR fingerprint
  const csrConfigRow = db.prepare("SELECT value FROM compliance_state WHERE key='csr_config'").get();
  const csrConfig = csrConfigRow ? JSON.parse(csrConfigRow.value) : null;
  if (!csrConfig || !csrConfig.locked) {
    throw new Error('تكوين CSR غير مقفل؛ يجب توليد CSR أولاً لربط نوع الفوترة');
  }
  const invoiceType = csrConfig.invoiceType;
  // Verify the CSR fingerprint matches the locked config
  const csrFingerprintRow = db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get();
  const currentFingerprint = csrFingerprintRow?.value;
  if (csrConfig.csrFingerprint && currentFingerprint && csrConfig.csrFingerprint !== currentFingerprint) {
    throw new Error('بصمة CSR لا تطابق التكوين المقفل؛ تم توليد CSR جديد دون إذن');
  }
  const requiredKeys = getRequiredComplianceKeys(invoiceType);

  // Reuse existing batch for the same compliance request to preserve PIH chain on resume
  const batchKey = `compliance_batch_${credential.requestID}_${environment}`;
  const existingBatchRow = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(batchKey);
  if (existingBatchRow) {
    try {
      const existingBatch = JSON.parse(existingBatchRow.value);
      const docs = Array.isArray(existingBatch?.documents) ? existingBatch.documents : [];
      const keys = docs.map(d => d?.key);
      const hasAllKeys = requiredKeys.every(k => keys.includes(k));
      const uniqueKeys = new Set(keys.filter(Boolean)).size === keys.length;
      const docsValid = docs.length === requiredKeys.length && hasAllKeys && uniqueKeys && docs.every(d =>
        requiredKeys.includes(d.key)
        && typeof d.xml === 'string' && d.xml.trim()
        && typeof d.invoiceHash === 'string' && d.invoiceHash.trim()
        && typeof d.uuid === 'string' && d.uuid.trim()
        && typeof d.number === 'string' && d.number.trim()
      );
      if (
        existingBatch?.complianceRequestID === credential.requestID
        && existingBatch?.environment === environment
        && docsValid
      ) {
        return { documents: docs, batchId: existingBatch.batchId || crypto.randomUUID(), batchKey, resumed: true };
      }
    } catch {}
  }

  const { date, time } = nowRiyadh();
  const batch = crypto.randomUUID().slice(0, 8);
  const buyer = { name_ar: 'عميل عينة امتثال', vat_number: '300000000000003', street: 'شارع العينة', building_number: '1234', district: 'حي العينة', city: 'الرياض', postal_code: '12345', country_code: 'SA' };

  const documents = [];
  let pih = INIT_HASH;
  let icv = 0;

  // Generate only required document types based on CSR invoiceType
  for (const key of requiredKeys) {
    const [code, kindSuffix] = key.split(':');
    const kind = kindSuffix === '01' ? 'standard' : 'simplified';
    const original = kind === 'standard' ? 'SIM-' + batch + '-standard-388' : 'SIM-' + batch + '-simplified-388';
    const subtotal = code === '388' ? 10000 : 1000;
    const vat = subtotal * 15 / 100;
    const total = subtotal + vat;

    const invoice = {
      number: 'SIM-' + batch + '-' + kind + '-' + code,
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

    const xml = buildInvoiceXmlFn({
      invoice,
      company,
      buyer: kind === 'standard' ? buyer : null,
      taxes: [{ tax_category: 'S', vat_rate: 15, taxable: subtotal, vat }],
      includeQr: false
    });

    pih = regulatoryCandidateHashFn({
      invoice,
      company,
      buyer: kind === 'standard' ? buyer : null,
      taxes: [{ tax_category: 'S', vat_rate: 15, taxable: subtotal, vat }]
    });

    documents.push({
      key,
      number: invoice.number,
      uuid: invoice.uuid,
      xml,
      invoiceHash: '', // Will be filled after signing
    });
  }

  // Sign all documents and store the batch for resume capability
  const signedDocuments = [];
  let expectedPih = INIT_HASH;
  for (const doc of documents) {
    let signed;
    // Use KSP if key_id is available (non-exportable key in Windows KSP)
    if (stored.key_id) {
      const { signWithKsp } = await import('./runtime-sdk.js');
      signed = await signWithKsp({
        invoiceXml: doc.xml,
        keyName: stored.key_id,
        certificatePem: complianceCertificate,
        environment,
        certificateScope: 'compliance',
        expectedPih,
      });
    } else {
      // Fallback to SDK with private key PEM (for testing/legacy)
      const signFn = customSignWithOfficialSdk || signWithOfficialSdk;
      signed = await signFn({
        invoiceXml: doc.xml,
        privateKeyPem: stored.private_key_pem,
        certificatePem: complianceCertificate,
        environment,
        certificateScope: 'compliance',
      });
    }
    signedDocuments.push({
      ...doc,
      xml: signed.xml,
      invoiceHash: signed.invoiceHash,
    });
    expectedPih = signed.invoiceHash;
  }

  // Save the signed batch for resume capability
  const batchId = crypto.randomUUID();
  db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(batchKey, JSON.stringify({
    batchId,
    batchKey,
    complianceRequestID: credential.requestID,
    environment,
    createdAt: new Date().toISOString(),
    invoiceType,
    requiredKeys,
    documents: signedDocuments,
  }));

  return { documents: signedDocuments, batchId, batchKey, resumed: false };
}

export async function checkComplianceDocument(options) {
  const { db, key, profile } = options;
  const storageKey = `onboarding_check_attempt_${crypto.randomUUID()}`;
  const write = db.prepare('INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const attempt = { key: /^(388|381|383):0[12]$/.test(key) ? key : null, issuerId: profile.local_id,
    stage: 'prepare', outcome: 'in_progress', startedAt: new Date().toISOString() };
  const secrets = [];
  const safe = value => redactLogText(secrets.reduce((message, secret) => message.replaceAll(secret, '[REDACTED]'),
    String(value ?? '')).replace(/<[^>]*>/g, ''));
  const safeList = values => (Array.isArray(values) ? values : []).slice(0, 10)
    .map(value => safe(typeof value === 'string' ? value : [value?.code, value?.message].filter(Boolean).join(': '))).filter(Boolean);
  const persist = fields => {
    const next = { ...attempt, ...fields, updatedAt: new Date().toISOString() };
    write.run(storageKey, JSON.stringify(next));
    return Object.assign(attempt, next);
  };
  persist();
  try {
    return await performComplianceDocumentCheck(options, { persist, write, secrets, safeList });
  } catch (error) {
    const details = error instanceof OnboardingGatewayError ? error.details : {};
    const httpStatus = details.source !== 'transport' && Number.isInteger(error.httpStatus) ? error.httpStatus : attempt.httpStatus;
    const outcome = details.source === 'transport' ? 'connection_failed' :
      details.source === 'authority' && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 ? 'authority_rejected' :
      attempt.stage === 'authority' ? 'unknown' : 'local_failed';
    const errorCode = details.zatcaErrorCode ?? details.errorCode ?? error.code;
    persist({ outcome, httpStatus,
      errorCode: typeof errorCode === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(errorCode) ? errorCode : null,
      message: safe(details.zatcaErrorMessage || String(error.message || '').split(/\r?\n/, 1)[0]),
      errors: safeList(details.zatcaValidationErrors), warnings: safeList(details.zatcaWarningMessages) });
    return { key: attempt.key, passed: false, attempt };
  }
}

async function performComplianceDocumentCheck({ profile, xml, key, db, complianceSecretStore, releaseEnvironment, reuseAuthorityEvidence = false, signWithOfficialSdk: customSignWithOfficialSdk, validateWithOfficialSdk: customValidateWithOfficialSdk }, { persist, write, secrets, safeList }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  persist({ environment });
  const signFn = customSignWithOfficialSdk || signWithOfficialSdk;
  const validateFn = customValidateWithOfficialSdk || validateWithOfficialSdk;

  const stored = await complianceSecretStore.load();
  if (environment === 'production' && !stored.key_id) throw new Error('Production compliance samples require a protected issuer key');
  const credentials = stored.compliance_credential;

  if (stored.issuer_id !== profile.local_id || credentials?.environment !== environment) {
    throw new Error('بيانات الامتثال غير مطابقة');
  }
  persist({ requestID: credentials.requestID });
  if (!credentials.requestID || !credentials.binarySecurityToken || !credentials.secret) throw new Error('بيانات اعتماد الامتثال غير مكتملة');
  secrets.push(credentials.binarySecurityToken, credentials.secret);
  const complianceCertificate = decodeZatcaCertificate(credentials.binarySecurityToken).pem;

  const hasOperatingCredential = Boolean(db.prepare("SELECT 1 FROM compliance_state WHERE key='csid_production'").get());
  const requiresVerifiedEvidence = environment === 'production' || environment === 'simulation';
  // Load batch to get requiredKeys and invoiceType for validation
  const batchKey = `compliance_batch_${credentials.requestID}_${environment}`;
  const batchRow = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(batchKey);
  const batch = batchRow ? JSON.parse(batchRow.value) : null;
  const requiredKeys = batch?.requiredKeys || getRequiredComplianceKeys(batch?.invoiceType);
  const order = requiredKeys.length > 0 ? requiredKeys : ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'];
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  const pihFor = docKey => {
    const previous = checks[order[order.indexOf(docKey) - 1]];
    return docKey === order[0] ? INIT_HASH :
      previous?.passed && previous.requestID === credentials.requestID &&
      (!requiresVerifiedEvidence || previous.environment === environment) ? previous.invoiceHash : null;
  };
  const documentKey = source => {
    const doc = new DOMParser().parseFromString(source, 'application/xml');
    const ns = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
    const type = doc.getElementsByTagNameNS(ns, 'InvoiceTypeCode').item(0);
    return type?.textContent?.trim() + ':' + type?.getAttribute('name')?.slice(0, 2);
  };

  let signed;
  let uuid;
  let invoiceHash;

  // If key is provided, try to load from saved batch for resume capability
  if (key) {
    if (batch?.complianceRequestID === credentials.requestID && batch.environment === environment) {
      const doc = batch.documents.find(d => d.key === key);
      if (doc) {
        signed = { xml: doc.xml, invoiceHash: doc.invoiceHash };
        uuid = doc.uuid;
        invoiceHash = doc.invoiceHash;
      }
    }
  }

  if (hasOperatingCredential && (!signed || !requiresVerifiedEvidence || readSetting(db, 'compliance').mode !== 'development')) {
    throw new Error('اكتمل تسجيل الوحدة');
  }

    // Fallback: sign the provided XML (for custom documents or if no batch)
    if (!signed) {
      if (stored.certificate_revoked) throw new Error('الشهادة موقوفة محلياً');
      if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml) > 2000000) {
        throw new Error('ملف XML للامتثال مطلوب');
      }

      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
        throw new Error('XML غير صالح');
      }
      const candidateKey = documentKey(xml);
      if (!order.includes(candidateKey) || (key && key !== candidateKey)) throw new Error('نوع مستند الامتثال غير صالح أو غير مطلوب لهذا الإصدار');
      const expectedPih = pihFor(candidateKey);
      if (!expectedPih) throw new Error('تحقق من العينة السابقة أولاً لإثبات تسلسل البصمات');

      let signedResult;
      if (stored.key_id) {
        // Use KSP for signing (non-exportable key in Windows KSP)
        const { signWithKsp } = await import('./runtime-sdk.js');
        signedResult = await signWithKsp({
          invoiceXml: xml,
          keyName: stored.key_id,
          certificatePem: complianceCertificate,
          environment,
          certificateScope: 'compliance',
          expectedPih,
        });
      } else {
        // Fallback to SDK with private key PEM (for testing/legacy)
        signedResult = await signFn({
          invoiceXml: xml,
          privateKeyPem: stored.private_key_pem,
          certificatePem: complianceCertificate,
          environment,
          certificateScope: 'compliance',
        });
      }
      signed = { xml: signedResult.xml, invoiceHash: signedResult.invoiceHash };

      const doc = new DOMParser().parseFromString(signed.xml, 'application/xml');
    const ns = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
    const type = doc.getElementsByTagNameNS(ns, 'InvoiceTypeCode').item(0);
    uuid = doc.getElementsByTagNameNS(ns, 'UUID').item(0)?.textContent?.trim();
    invoiceHash = signed.invoiceHash;
  }

  const docKey = documentKey(signed.xml);

  if (!uuid || (key && key !== docKey) || !order.includes(docKey)) {
    throw new Error('نوع مستند الامتثال غير صالح أو غير مطلوب لهذا الإصدار');
  }

  const expectedPih = pihFor(docKey);

  if (!expectedPih) {
    throw new Error('تحقق من العينة السابقة أولاً لإثبات تسلسل البصمات');
  }

  persist({ key: docKey, uuid, invoiceHash, stage: 'sdk' });
  const sdk = await validateFn(signed.xml, {
    operation: 'onboarding-check', expectedPih,
    certificatePem: complianceCertificate,
    collectInvoiceHash: true,
  });
  const xmlSha256 = crypto.createHash('sha256').update(signed.xml,'utf8').digest('base64');
  if (!sdk?.passed || sdk.xmlSha256 !== xmlSha256 || sdk.invoiceHash !== invoiceHash ||
      (docKey.endsWith(':02') && !['QR','SIGNATURE'].every(name=>sdk.checks?.some(check=>check.check===name && check.result==='PASSED')))) {
    throw new Error('XML failed the official SDK hash, QR or signature evidence check');
  }

  const sdkEvidence = { xmlSha256, invoiceHash: sdk.invoiceHash, checks: sdk.checks, validatedAt: sdk.validatedAt, expectedPih };
  const previous = checks[docKey];
  if (reuseAuthorityEvidence && previous?.passed === true && ['PASS', 'WARNING'].includes(previous.status) &&
      previous.environment === environment && previous.requestID === credentials.requestID &&
      previous.uuid === uuid && previous.invoiceHash === invoiceHash && previous.sdk?.xmlSha256 === xmlSha256 &&
      Number.isFinite(Date.parse(previous.checked_at))) {
    const attempt = tx(db, () => {
      checks[docKey] = { ...previous, sdk: sdkEvidence };
      write.run('onboarding_checks', JSON.stringify(checks));
      return persist({ stage: 'save_result', outcome: 'passed', validationStatus: previous.status, reusedAuthorityResult: true });
    });
    return { key: docKey, passed: true, uuid, invoiceHash, attempt, checks };
  }

  persist({ stage: 'authority' });
  const result = await requestOnboarding({
    environment,
    stage: 'check',
    credentials,
    invoice: {
      uuid,
      invoiceHash,
      invoice: Buffer.from(signed.xml, 'utf8').toString('base64')
    },
    fetchImpl: globalThis.fetch,
  });

  const validation = result.validationResults;
  const passed = ['PASS', 'WARNING'].includes(validation?.status) &&
    Array.isArray(validation?.errorMessages) &&
    validation.errorMessages.length === 0 &&
    (docKey.endsWith(':01') ? result.clearanceStatus === 'CLEARED' : result.reportingStatus === 'REPORTED');
  const rejected = ['ERROR', 'FAIL'].includes(validation?.status) ||
    (Array.isArray(validation?.errorMessages) && validation.errorMessages.length > 0) ||
    ['NOT_CLEARED', 'REJECTED'].includes(result.clearanceStatus) || ['NOT_REPORTED', 'REJECTED'].includes(result.reportingStatus);
  const warnings = safeList(validation?.warningMessages);
  const errors = safeList(validation?.errorMessages);
  persist({ stage: 'save_result', httpStatus: result.httpStatus,
    validationStatus: ['PASS', 'WARNING', 'ERROR', 'FAIL'].includes(validation?.status) ? validation.status : 'UNKNOWN', errors, warnings });

  if (checks[docKey]?.invoiceHash !== invoiceHash) {
    for (const later of order.slice(order.indexOf(docKey) + 1)) delete checks[later];
  }

  checks[docKey] = {
    requestID: credentials.requestID,
    environment,
    passed,
    invoiceHash,
    uuid,
    checked_at: new Date().toISOString(),
    status: validation?.status || 'UNKNOWN',
    sdk: sdkEvidence,
    warnings,
    errors,
  };

  const attempt = tx(db, () => {
    if (passed || rejected) write.run('onboarding_checks', JSON.stringify(checks));
    return persist({ stage: 'authority', outcome: passed ? 'passed' : rejected ? 'authority_rejected' : 'unknown',
      message: passed ? null : errors[0] || (rejected ? 'رفضت الهيئة فحص المستند' : 'لم تتضمن استجابة الهيئة نتيجة مؤكدة لهذا المستند') });
  });

  return { key: docKey, passed, uuid, invoiceHash, attempt, ...(passed || rejected ? { checks } : {}) };
}

export async function requestProductionCsid({ profile, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
    throw new Error('شهادة التشغيل موجودة بالفعل');
  }

  // Verify compliance CSID exists and is valid (not expired/revoked)
  const complianceCsidRow = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
  if (!complianceCsidRow) {
    throw new Error('CSID الامتثال غير موجود');
  }
  let complianceCsid;
  try { complianceCsid = JSON.parse(complianceCsidRow); } catch { throw new Error('CSID الامتثال غير صالح'); }
  if (complianceCsid.status !== 'active') {
    throw new Error('CSID الامتثال غير نشط');
  }
  if (complianceCsid.environment !== environment) {
    throw new Error('CSID الامتثال لا يطابق بيئة التسجيل');
  }

  const stored = await complianceSecretStore.load();
  const credentials = stored.compliance_credential;

  if (stored.issuer_id !== profile.local_id || credentials?.environment !== environment) {
    throw new Error('بيانات الامتثال لا تطابق الوحدة والبيئة');
  }

  // Verify required compliance checks passed with matching requestID
  // Determine required keys from CSR invoiceType
  const batchKey = `compliance_batch_${credentials.requestID}_${environment}`;
  const batchRow = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(batchKey);
  const batch = batchRow ? JSON.parse(batchRow.value) : null;
  const config = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='csr_config'").get()?.value || "null");
  const requiredKeys = getRequiredComplianceKeys(config?.invoiceType ?? batch?.invoiceType);
  if (String(complianceCsid.csid) !== String(credentials.requestID) ||
    !(Date.parse(decodeZatcaCertificate(credentials.binarySecurityToken).certificate.validTo) > Date.now())) {
    throw new Error('Compliance certificate is expired or does not match the recorded request');
  }
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  if (!requiredKeys.every(k => checks[k]?.requestID === credentials.requestID && checks[k]?.passed === true)) {
    throw new Error('أكمل فحوصات الامتثال المطلوبة أولاً');
  }

  const csrPem = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
  const savedResponse = await complianceSecretStore.loadRawResponse?.('production');
  if (savedResponse) return handleUnknownOnboardingResult({profile,db,complianceSecretStore,releaseEnvironment,saveNewOnboardingCredential,stage:'production',environment});
  const publicKey = ['sandbox', 'production'].includes(environment)
    ? await verifyOperatingRequestLinkage(profile, stored, csrPem, environment) : null;

  const result = await submitCertificateRequest({ db,complianceSecretStore,environment,stage:'production', csrPem, requestId: credentials.requestID,
    send: () => requestOnboarding({
    environment,
    stage: 'production',
    requestId: credentials.requestID,
    credentials,
    fetchImpl: globalThis.fetch,
  })
  });

  // Save raw ZATCA response BEFORE updating state (crash-safe)
  if (typeof complianceSecretStore.saveRawResponse === 'function') {
    await complianceSecretStore.saveRawResponse({ ...result, environment, issuerId: profile.local_id, vat: profile.company_vat_number, csrFingerprint: csrPem ? computeCsrFingerprint(csrPem) : null, complianceRequestId: credentials.requestID }, 'production');
  }

  // Update request state with ZATCA production requestID (may differ from compliance requestID)
  await recordOnboardingRequestState(db, complianceSecretStore, 'production', environment, csrPem, result.requestID);

  if (publicKey) verifyOperatingResponse(result, publicKey, environment);
  const credential = await saveNewOnboardingCredential(profile, 'production', result, environment);
  await resolvePendingOnboardingRequest(db, complianceSecretStore, 'production', environment, 'resolved');
  return credential;
}

export async function checkReadiness({ profile, db, complianceSecretStore, releaseEnvironment, storedCredentialState, getSetting, validateIdentity, issuerProfile, complianceValue, complianceAcceptance, getOfficialSdkRuntime: customGetOfficialSdkRuntime, checkOfficialSdkConfiguration: customCheckOfficialSdkConfiguration }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  const stored = await complianceSecretStore.load();
  const credentials = stored.production_credential;
  const acceptance = await complianceAcceptance();
  const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
  const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  const complianceCred = stored.compliance_credential;

  const cert = await storedCredentialState(profile?.local_id);

  const checksList = [];

  checksList.push({
    name: 'بيئة التسجيل',
    passed: environment === 'production' || environment === 'simulation' || environment === 'sandbox',
    message: environment === 'production' ? 'إنتاج' : environment === 'simulation' ? 'محاكاة' : environment === 'sandbox' ? 'مطوّرون (Sandbox)' : 'غير محددة',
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
    passed: cert.issuer_matches && cert.has_private_key && cert.has_certificate && !cert.revoked && (Date.parse(cert.certificate_expires_at) > Date.now()),
    message: cert.issuer_matches && cert.has_private_key && cert.has_certificate && !cert.revoked && (Date.parse(cert.certificate_expires_at) > Date.now()) ? 'مهيأة وسارية' : 'مفتاح/شهادة غير مهيأة أو منتهية أو ملغاة',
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

  const lockedCsr = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='csr_config'").get()?.value || 'null');
  const requiredChecksPassed = Boolean(lockedCsr && getRequiredComplianceKeys(lockedCsr.invoiceType).every(k => checks[k]?.passed === true && checks[k]?.requestID === complianceCred?.requestID));
  checksList.push({
    name: 'فحوصات الامتثال الستة',
    passed: requiredChecksPassed,
    message: requiredChecksPassed ? 'مكتملة' : 'بعض الفحوصات غير مكتملة أو غير مطابقة',
    required: true
  });

  checksList.push({
    name: 'اختبارات القبول',
    passed: acceptance.passed === acceptance.total,
    message: acceptance.passed === acceptance.total ? 'مكتملة' : acceptance.pending + ' اختبار معلق',
    required: true
  });

  // Real SDK readiness check using original mechanism (with optional overrides for testing)
  const getOfficialSdkRuntimeFn = customGetOfficialSdkRuntime || getOfficialSdkRuntime;
  const checkOfficialSdkConfigurationFn = customCheckOfficialSdkConfiguration || checkOfficialSdkConfiguration;

  let sdkReady = false;
  let sdkMessage = 'غير جاهز';
  try {
    await getOfficialSdkRuntimeFn();
    if (process.env.ZATCA_SDK_COMMAND_CONFIG) {
      await checkOfficialSdkConfigurationFn();
    }
    sdkReady = true;
    sdkMessage = 'جاهز للعمل';
  } catch (error) {
    sdkMessage = 'غير جاهز: ' + error.message;
  }

  checksList.push({
    name: 'إعداد SDK الرسمي',
    passed: sdkReady,
    message: sdkMessage,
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
      acceptance: { total: acceptance.total, passed: acceptance.passed, pending: acceptance.pending, failed: acceptance.failed },
    }
  };
}
