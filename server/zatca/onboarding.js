import crypto from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { requestOnboarding, OnboardingGatewayError } from './transport.js';
import { buildInvoiceXml, regulatoryCandidateHash } from '../zatca/xml.js';
import { nowRiyadh } from '../lib.js';
import { INIT_HASH } from '../core.js';
import { signWithOfficialSdk } from './runtime-sdk.js';
import { validateWithOfficialSdk } from './runtime-sdk.js';
import { getOfficialSdkRuntime, checkOfficialSdkConfiguration } from './runtime-sdk.js';
import { decodeZatcaCertificate, computeCsrFingerprint } from './node-crypto.js';
import { getPublicKeySpki } from './windows-ksp.js';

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
  if (!invoiceType || typeof invoiceType !== 'string' || invoiceType.length !== 4) {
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
  const fingerprint = csrPem ? await computeCsrFingerprint(csrPem) : null;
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

export async function resolvePendingOnboardingRequest(db, complianceSecretStore, stage, environment) {
  const key = `onboarding_request_${stage}_${environment}`;
  
  // Mark as failed in SQLite
  db.prepare("UPDATE compliance_state SET value=? WHERE key=?")
    .run(JSON.stringify({ status: 'failed', resolvedAt: new Date().toISOString() }), key);
  
  // Mark as failed in DPAPI
  if (complianceSecretStore && complianceSecretStore.has()) {
    try {
      const stored = await complianceSecretStore.load();
      const requests = stored.onboarding_requests || {};
      if (requests[key]) {
        requests[key] = { ...requests[key], status: 'failed', resolvedAt: new Date().toISOString() };
        await complianceSecretStore.save({ ...stored, onboarding_requests: requests });
      }
    } catch {}
  }
}

export async function handleUnknownOnboardingResult({ profile, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential, stage, environment }) {
  // Check if we have a saved raw response for this stage
  if (typeof complianceSecretStore.loadRawResponse === 'function') {
    const rawResponse = await complianceSecretStore.loadRawResponse(stage);
    if (rawResponse && rawResponse.requestID) {
      // We have a response but didn't process it - attempt to complete
      try {
        const decoded = decodeZatcaCertificate(rawResponse.binarySecurityToken);
        const pem = decoded.pem;
        const cert = decoded.certificate;
        const stored = await complianceSecretStore.load();
        let pub;
        if (stored.key_id) {
          const { getPublicKeySpki } = await import('./windows-ksp.js');
          const pubKeySpki = await getPublicKeySpki(stored.key_id);
          pub = Buffer.from(pubKeySpki, 'base64');
        } else if (stored.private_key_pem) {
          pub = crypto.createPublicKey(stored.private_key_pem).export({ format: 'der', type: 'spki' });
        } else {
          throw new Error('No key material available');
        }
        const certPubKeyDer = cert.publicKey.export({ format: 'der', type: 'spki' });
        if (pub.equals(certPubKeyDer)) {
          // Valid certificate - complete the onboarding
          const result = { ...rawResponse };
          delete result.environment;
          delete result.received_at;
          return saveNewOnboardingCredential(profile, stage, result, environment);
        }
      } catch (error) {
        console.error("handleUnknownOnboardingResult error:", error?.message || error);
    }
  }
  }
  
  // No saved response - mark pending request as failed and require manual intervention
  await resolvePendingOnboardingRequest(db, complianceSecretStore, stage, environment);
  throw new Error(`نتيجة طلب ${stage} غير معروفة (انقطاع اتصال). راجع بوابة فاتورة قبل إعادة المحاولة.`);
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
        environment,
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
        environment,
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
        if (parsed.registration_status !== 'registered' && (complianceCsid || productionCsid)) {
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

  const environment = detection.environment;
  const stored = await complianceSecretStore.load();
  const credentials = stored.compliance_credential;

  // Accept both KSP-backed keys (key_id) and exportable keys (private_key_pem)
  if ((!stored.key_id && !stored.private_key_pem) || !stored.certificate_pem) {
    throw new Error('مفتاح أو شهادة وحدة الإصدار مفقودان؛ لا يمكن استئناف التسجيل');
  }

  if (stored.issuer_id !== profile.local_id) {
    throw new Error('هوية مخزن الاعتماد لا تطابق وحدة الإصدار الحالية');
  }

  if (credentials?.environment !== environment) {
    throw new Error('بيئة الاعتماد المحفوظة لا تطابق بيئة التسجيل الحالية');
  }

  if (typeof complianceSecretStore.loadRawResponse !== 'function') {
    throw new Error('مخزن الاعتماد لا يدعم استعادة الاستجابات الخام؛ لا يمكن استئناف التسجيل');
  }

  // Get current CSR and verify fingerprint matches pending request
  const csrPem = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
  if (!csrPem) {
    throw new Error('CSR الحالي مفقود؛ لا يمكن التحقق من بصمة CSR');
  }
  const currentFingerprint = await computeCsrFingerprint(csrPem);
  const pendingKey = `onboarding_request_${detection.stage}_${environment}`;
  let storedFingerprint = null;
  
  // Check SQLite for stored fingerprint
  const sqliteState = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(pendingKey);
  if (sqliteState?.value) {
    try {
      const parsed = JSON.parse(sqliteState.value);
      storedFingerprint = parsed.csrFingerprint;
    } catch {}
  }
  
  // Check DPAPI for stored fingerprint (fallback)
  if (!storedFingerprint && complianceSecretStore && complianceSecretStore.has()) {
    try {
      const dpapiStored = await complianceSecretStore.load();
      const requests = dpapiStored.onboarding_requests || {};
      if (requests[pendingKey]?.csrFingerprint) {
        storedFingerprint = requests[pendingKey].csrFingerprint;
      }
    } catch {}
  }
  
  if (storedFingerprint && storedFingerprint !== currentFingerprint) {
    throw new Error('بصمة CSR الحالية لا تطابق بصمة الطلب المعلق؛ تم تغيير CSR، لا يمكن استئناف التسجيل');
  }

  if (detection.stage === 'compliance') {
    if (!credentials?.requestID) {
      throw new Error('معرف طلب الامتثال مفقود؛ لا يمكن استئناف التسجيل');
    }
    const rawResponse = await complianceSecretStore.loadRawResponse('compliance');
    if (!rawResponse) {
      throw new Error('استجابة ZATCA الخام مفقودة؛ لا يمكن استئناف تسجيل الامتثال');
    }
    return { resumed: true, stage: 'compliance', environment, credentials, rawResponse, message: detection.message };
  }

  if (detection.stage === 'production') {
    if (!credentials?.requestID) {
      throw new Error('معرف طلب الامتثال مفقود؛ لا يمكن استئناف تسجيل الإنتاج');
    }
    const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
    const requiredKeys = ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'];
    const allPassed = requiredKeys.every(k => checks[k]?.requestID === credentials.requestID && checks[k]?.passed === true);
    if (!allPassed) {
      throw new Error('فحوصات الامتثال الستة غير مكتملة؛ لا يمكن استئناف تسجيل الإنتاج');
    }
    const rawResponse = await complianceSecretStore.loadRawResponse('production');
    if (!rawResponse) {
      throw new Error('استجابة ZATCA الخام للإنتاج مفقودة؛ لا يمكن استئناف تسجيل الإنتاج');
    }
    return { resumed: true, stage: 'production', environment, credentials, rawResponse, message: detection.message };
  }

  return { resumed: false };
}

export async function handleZatca409Error(error, stage, { profile, db, complianceSecretStore, releaseEnvironment, credentials }) {
  const zatcaDetails = error.details || {};
  const errorMessage = zatcaDetails.errorMessage || '';
  const errorCode = zatcaDetails.zatcaErrorCode || zatcaDetails.errorCode || '';

  const isExternal409 = /CSID.*already exists|requestID.*already|certificate.*already|duplicate/i.test(errorMessage) ||
                        /CSID.*already exists|requestID.*already|certificate.*already|duplicate/i.test(errorCode);

  if (!isExternal409) {
    throw error;
  }

  if (typeof complianceSecretStore.loadRawResponse !== 'function') {
    throw error;
  }

  if (stage === 'compliance') {
    if (!credentials?.requestID) {
      // For first certificate, we may not have credentials yet - try to recover from raw response
      const rawResponse = await complianceSecretStore.loadRawResponse('compliance');
      if (rawResponse?.requestID) {
        const decoded = decodeZatcaCertificate(rawResponse.binarySecurityToken);
        const pem = decoded.pem;
        const cert = decoded.certificate;
        // For first cert, we may not have stored private key yet - try to use stored private key if available
        const stored = await complianceSecretStore.load();
        if (stored.key_id) {
          const pubKeySpki = await getPublicKeySpki(stored.key_id);
          const storedPubKeyDer = Buffer.from(pubKeySpki, 'base64');
          const certPubKeyDer = cert.publicKey.export({ format: 'der', type: 'spki' });
          if (!storedPubKeyDer.equals(certPubKeyDer)) {
            throw new Error('الشهادة المستعادة لا تطابق مفتاح وحدة الإصدار');
          }
        } else if (stored.private_key_pem) {
          const pub = crypto.createPublicKey(stored.private_key_pem).export({ format: 'der', type: 'spki' });
          if (!pub.equals(cert.publicKey.export({ format: 'der', type: 'spki' }))) {
            throw new Error('الشهادة المستعادة لا تطابق مفتاح وحدة الإصدار');
          }
        } else {
          throw new Error('لا يمكن التحقق من مطابقة المفتاح: لا يوجد مفتاح مخزن');
        }
        const metadata = { csid: String(rawResponse.requestID), status: 'active', requested_at: rawResponse.received_at, environment: rawResponse.environment };
        await complianceSecretStore.save({
          ...stored,
          certificate_revoked: false,
          revocation_type: null,
          revoked_at: null,
          certificate_pem: pem,
          compliance_credential: {
            binarySecurityToken: rawResponse.binarySecurityToken,
            secret: rawResponse.secret,
            requestID: rawResponse.requestID,
            environment: rawResponse.environment,
          },
        });
        db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run('csid_compliance', JSON.stringify(metadata));
        return { recovered: true, csid: metadata, message: 'تم استعادة شهادة الامتثال الموجودة من استجابة ZATCA المحفوظة' };
      }
      throw new Error('معرف طلب الامتثال مفقود لاستعادة CSID الموجودة');
    }
  }

  if (stage === 'production') {
    if (!credentials?.requestID) {
      throw new Error('معرف طلب الامتثال مفقود لاستعادة CSID الإنتاج الموجودة');
    }
    const rawResponse = await complianceSecretStore.loadRawResponse('production');
    const stored = await complianceSecretStore.load();
    if (!rawResponse) {
      // Try to recover from compliance credential if production response lost
      const complianceCred = stored.compliance_credential;
      if (complianceCred?.requestID && complianceCred.requestID === credentials.requestID) {
        // We have compliance cred but lost production response - cannot auto-recover production
        throw new Error('استجابة ZATCA الخام للإنتاج مفقودة؛ لا يمكن استئناف تسجيل الإنتاج. يرجى إعادة طلب شهادة الإنتاج من بوابة فاتورة.');
      }
      throw new Error('استجابة ZATCA الخام للإنتاج مفقودة؛ لا يمكن استئناف تسجيل الإنتاج');
    }
      if (rawResponse?.requestID && rawResponse.requestID !== credentials.requestID) {
      const decoded = decodeZatcaCertificate(rawResponse.binarySecurityToken);
      const pem = decoded.pem;
      const cert = decoded.certificate;
      // Use key_id for KSP or private_key_pem for legacy keys
      let certPubKeyDer = cert.publicKey.export({ format: 'der', type: 'spki' });
      let storedPubKeyDer;
      if (stored.key_id) {
        const pubKeySpki = await getPublicKeySpki(stored.key_id);
        const pubKeyDer = Buffer.from(pubKeySpki, 'base64');
        // Convert to SPKI DER format for comparison
        const pubKeyObj = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
        storedPubKeyDer = pubKeyObj.export({ format: 'der', type: 'spki' });
      } else if (stored.private_key_pem) {
        storedPubKeyDer = crypto.createPublicKey(stored.private_key_pem).export({ format: 'der', type: 'spki' });
      } else {
        throw new Error('لا يمكن التحقق من مطابقة المفتاح: لا يوجد مفتاح مخزن');
      }
      if (!storedPubKeyDer.equals(certPubKeyDer)) {
        throw new Error('شهادة الإنتاج المستعادة لا تطابق مفتاح وحدة الإصدار');
      }
      const metadata = { csid: String(rawResponse.requestID), status: 'active', requested_at: rawResponse.received_at, environment: rawResponse.environment };
      await complianceSecretStore.save({
        ...stored,
        certificate_revoked: false,
        revocation_type: null,
        revoked_at: null,
        certificate_pem: pem,
        production_credential: {
          binarySecurityToken: rawResponse.binarySecurityToken,
          secret: rawResponse.secret,
          requestID: rawResponse.requestID,
          environment: rawResponse.environment,
        },
      });
      db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run('csid_production', JSON.stringify(metadata));
      return { recovered: true, csid: metadata, message: 'تم استعادة شهادة الإنتاج الموجودة من استجابة ZATCA المحفوظة' };
    }
  }

  throw error;
}

export async function requestComplianceCsid({ profile, otp, csrPem, db, complianceSecretStore, releaseEnvironment, saveNewOnboardingCredential }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value) {
    throw new Error('شهادة الامتثال موجودة بالفعل');
  }

  // Record request state BEFORE sending to ZATCA
  await recordOnboardingRequestState(db, complianceSecretStore, 'compliance', environment, csrPem, null);

  const result = await requestOnboarding({
    environment,
    stage: 'compliance',
    otp,
    csr: csrPem,
    fetchImpl: globalThis.fetch,
  });

  // Save raw ZATCA response BEFORE updating state (crash-safe)
  if (typeof complianceSecretStore.saveRawResponse === 'function') {
    await complianceSecretStore.saveRawResponse({ ...result, environment }, 'compliance');
  }

  // Update request state with ZATCA requestID
  await recordOnboardingRequestState(db, complianceSecretStore, 'compliance', environment, csrPem, result.requestID);

  return saveNewOnboardingCredential(profile, 'compliance', result, environment);
}

export async function generateComplianceSamples({ profile, db, complianceSecretStore, releaseEnvironment, getSetting, validateIdentity, regulatoryCandidateHash: customRegulatoryCandidateHash, buildInvoiceXml: customBuildInvoiceXml, signWithOfficialSdk: customSignWithOfficialSdk }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);

  const regulatoryCandidateHashFn = customRegulatoryCandidateHash || (await import('../zatca/xml.js')).regulatoryCandidateHash;
  const buildInvoiceXmlFn = customBuildInvoiceXml || (await import('../zatca/xml.js')).buildInvoiceXml;
  const signFn = customSignWithOfficialSdk || signWithOfficialSdk;

  const stored = await complianceSecretStore.load();
  const credential = stored.compliance_credential;

  // Accept both KSP-backed keys (key_id) and exportable keys (private_key_pem)
  if (stored.issuer_id !== profile.local_id || credential?.environment !== environment || (!stored.key_id && !stored.private_key_pem) || !stored.certificate_pem) {
    throw new Error('يلزم اعتماد الامتثال قبل توليد العينات');
  }

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
    throw new Error('اكتمل تسجيل الوحدة');
  }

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
  for (const doc of documents) {
    let signed;
    // Use KSP if key_id is available (non-exportable key in Windows KSP)
    if (stored.key_id) {
      const { signWithKsp } = await import('./runtime-sdk.js');
      signed = await signWithKsp({
        invoiceXml: doc.xml,
        keyName: stored.key_id,
        certificatePem: stored.certificate_pem
      });
    } else {
      // Fallback to SDK with private key PEM (for testing/legacy)
      const signFn = customSignWithOfficialSdk || signWithOfficialSdk;
      signed = await signFn({
        invoiceXml: doc.xml,
        privateKeyPem: stored.private_key_pem,
        certificatePem: stored.certificate_pem
      });
    }
    signedDocuments.push({
      ...doc,
      xml: signed.xml,
      invoiceHash: signed.invoiceHash,
    });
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

export async function checkComplianceDocument({ profile, xml, key, db, complianceSecretStore, releaseEnvironment, signWithOfficialSdk: customSignWithOfficialSdk, validateWithOfficialSdk: customValidateWithOfficialSdk }) {
  const environment = await getOnboardingEnvironment(db, releaseEnvironment);
  const signFn = customSignWithOfficialSdk || signWithOfficialSdk;
  const validateFn = customValidateWithOfficialSdk || validateWithOfficialSdk;

  const stored = await complianceSecretStore.load();
  const credentials = stored.compliance_credential;

  if (stored.issuer_id !== profile.local_id || credentials?.environment !== environment) {
    throw new Error('بيانات الامتثال غير مطابقة');
  }

  if (db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value) {
    throw new Error('اكتمل تسجيل الوحدة');
  }

  // Load batch to get requiredKeys and invoiceType for validation
  const batchKey = `compliance_batch_${credentials.requestID}_${environment}`;
  const batchRow = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(batchKey);
  const batch = batchRow ? JSON.parse(batchRow.value) : null;
  const requiredKeys = batch?.requiredKeys || getRequiredComplianceKeys(batch?.invoiceType);
  const order = requiredKeys.length > 0 ? requiredKeys : ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'];

  let signed;
  let uuid;
  let invoiceHash;

  // If key is provided, try to load from saved batch for resume capability
  if (key) {
    if (batch && batch.complianceRequestID === credentials.requestID) {
      const doc = batch.documents.find(d => d.key === key);
      if (doc) {
        signed = { xml: doc.xml, invoiceHash: doc.invoiceHash };
        uuid = doc.uuid;
        invoiceHash = doc.invoiceHash;
      }
    }
  }

    // Fallback: sign the provided XML (for custom documents or if no batch)
    if (!signed) {
      if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml) > 2000000) {
        throw new Error('ملف XML للامتثال مطلوب');
      }

      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
        throw new Error('XML غير صالح');
      }

      let signedResult;
      if (stored.key_id) {
        // Use KSP for signing (non-exportable key in Windows KSP)
        const { signWithKsp } = await import('./runtime-sdk.js');
        signedResult = await signWithKsp({
          invoiceXml: xml,
          keyName: stored.key_id,
          certificatePem: stored.certificate_pem
        });
      } else {
        // Fallback to SDK with private key PEM (for testing/legacy)
        signedResult = await signFn({
          invoiceXml: xml,
          privateKeyPem: stored.private_key_pem,
          certificatePem: stored.certificate_pem
        });
      }
      signed = { xml: signedResult.xml, invoiceHash: signedResult.invoiceHash };

      const doc = new DOMParser().parseFromString(signed.xml, 'application/xml');
    const ns = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
    const type = doc.getElementsByTagNameNS(ns, 'InvoiceTypeCode').item(0);
    uuid = doc.getElementsByTagNameNS(ns, 'UUID').item(0)?.textContent?.trim();
    invoiceHash = signed.invoiceHash;
  }

  const docKey = key || (() => {
    const doc = new DOMParser().parseFromString(signed.xml, 'application/xml');
    const ns = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
    const type = doc.getElementsByTagNameNS(ns, 'InvoiceTypeCode').item(0);
    return type?.textContent?.trim() + ':' + type?.getAttribute('name')?.slice(0, 2);
  })();

  if (!uuid || !order.includes(docKey)) {
    throw new Error('نوع مستند الامتثال غير صالح أو غير مطلوب لهذا الإصدار');
  }

  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  const previous = checks[order[order.indexOf(docKey) - 1]];
  const expectedPih = docKey === order[0] ? INIT_HASH :
    previous?.passed && previous.requestID === credentials.requestID ? previous.invoiceHash : null;

  if (!expectedPih) {
    throw new Error('تحقق من العينة السابقة أولاً لإثبات تسلسل البصمات');
  }

  await validateFn(signed.xml, {
    operation: 'onboarding-check', expectedPih, certificatePem: stored.certificate_pem,
  });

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

  if (checks[docKey]?.invoiceHash !== invoiceHash) {
    for (const later of order.slice(order.indexOf(docKey) + 1)) delete checks[later];
  }

  checks[docKey] = {
    requestID: credentials.requestID,
    passed,
    invoiceHash,
    uuid,
    checked_at: new Date().toISOString(),
    status: validation?.status || 'UNKNOWN'
  };

  db.prepare("INSERT INTO compliance_state(key,value) VALUES('onboarding_checks',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(checks));

  return { key: docKey, passed, uuid, invoiceHash, checks };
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
  const requiredKeys = batch?.requiredKeys || getRequiredComplianceKeys(batch?.invoiceType);
  if (requiredKeys.length === 0) {
    // Fallback to all 6 if no batch/config
    requiredKeys.push('388:01', '381:01', '383:01', '388:02', '381:02', '383:02');
  }
  
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value || '{}');
  if (!requiredKeys.every(k => checks[k]?.requestID === credentials.requestID && checks[k]?.passed === true)) {
    throw new Error('أكمل فحوصات الامتثال المطلوبة أولاً');
  }

  // Acceptance is a separate activation gate. The current acceptance catalog
  // is static (16 pending), so it cannot prove whether the authority approved
  // the six compliance documents; authoritative checks are validated above.
  // Do not block requesting the production CSID on the static catalog.

  // Record request state BEFORE sending to ZATCA
  // For production, we use the compliance requestID as the requestId
  await recordOnboardingRequestState(db, complianceSecretStore, 'production', environment, null, credentials.requestID);

  const result = await requestOnboarding({
    environment,
    stage: 'production',
    requestId: credentials.requestID,
    credentials,
    fetchImpl: globalThis.fetch,
  });

  // Save raw ZATCA response BEFORE updating state (crash-safe)
  if (typeof complianceSecretStore.saveRawResponse === 'function') {
    await complianceSecretStore.saveRawResponse({ ...result, environment }, 'production');
  }

  // Update request state with ZATCA production requestID (may differ from compliance requestID)
  await recordOnboardingRequestState(db, complianceSecretStore, 'production', environment, null, result.requestID);

  return saveNewOnboardingCredential(profile, 'production', result, environment);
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
    passed: cert.issuer_matches && cert.has_private_key && cert.has_certificate && !cert.revoked && (cert.certificate_expires_at ? Date.parse(cert.certificate_expires_at) > Date.now() : true),
    message: cert.issuer_matches && cert.has_private_key && cert.has_certificate && !cert.revoked && (cert.certificate_expires_at ? Date.parse(cert.certificate_expires_at) > Date.now() : true) ? 'مهيأة وسارية' : 'مفتاح/شهادة غير مهيأة أو منتهية أو ملغاة',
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
    passed: ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].every(k => checks[k]?.passed === true && checks[k]?.requestID === complianceCred?.requestID),
    message: ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02'].every(k => checks[k]?.passed === true && checks[k]?.requestID === complianceCred?.requestID) ? 'مكتملة' : 'بعض الفحوصات غير مكتملة أو غير مطابقة',
    required: true
  });

  checksList.push({
    name: 'اختبارات القبول',
    passed: acceptance.pending === 0,
    message: acceptance.pending === 0 ? 'مكتملة' : acceptance.pending + ' اختبار معلق',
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
      acceptance: { total: acceptance.total, passed: acceptance.passed, pending: acceptance.pending },
    }
  };
}
