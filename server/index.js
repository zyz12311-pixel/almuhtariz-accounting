import http from 'node:http';
import https from 'node:https';
import { releasePaths } from './release-paths.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { hashPass, checkPass, toCents, fromCents, nowRiyadh } from './lib.js';
import { getSetting, setSetting, seedCompany, createInvoice, createCreditNote, createDebitNote, createIdempotentIssueRequest, issueInvoice, getInvoice, recoverInterruptedComplianceWork, trialBalance, vatReport } from './core.js';
import { evaluate, verifyLicenseFile, PUB } from './license.js';
import { renderInvoice, sampleInvoice } from './render.js';
import { DEFAULTS } from './defaults.js';
import { profileKey, validatePrintSettings, validateCompany } from './printing.js';
import { tx } from './db.js';
import { validateIdentity } from './compliance.js';
import { createZatcaCsr, createZatcaCsrWithKsp, verifyZatcaCsr } from './zatca/csr.js';
import { calculateLines } from './money.js';
import { appendAudit } from './audit.js';
import {maintenance} from './maintenance.js';
import { createPosSale, posPricing } from './pos.js';
import { scaledInteger } from './money.js';
import { validateScaleSettings } from './pos-scale.js';
import {listItems,saveItem} from './items.js';
import {posCatalog,posBarcode,posSelection} from './pos-catalog.js';
import {catalogPoint,companyActivity,posPoint,validateActivity} from './activity.js';
import {recordStock} from './inventory.js';
import {createPurchase,listPurchases,purchaseDetails,createVoucher,partyLedger,postManualJournal,validDate,financialReport} from './commercial.js';
import {stockValuation} from './valuation.js';
import {openShift,closeShift,shiftSummary,posReturn,createStocktake,approveStocktake} from './operations.js';
import {syncInfo,configureSync,syncBranch} from './sync.js';
import {isLoopback,localAccess,localCookie,sessionDigest} from './local-session.js';
import {createQuotation,quotation,convertQuotation,cancelQuotation} from './quotations.js';
import {commercialPrint} from './commercial-print.js';
import {commercialList,shiftList,complianceList,posHistoryList} from './lists.js';
import {traceList} from './tracking.js';
import {correctLegacyCost} from './cost-correction.js';
import {allocateVoucher,voucherDetails,outstandingDocuments,reverseManualJournal} from './settlements.js';
import {listCostCenters,createCostCenter,updateCostCenter,deleteCostCenter,costCenterReport} from './cost-centers.js';
import {listPriceLevels,createPriceLevel,updatePriceLevel,deletePriceLevel,listItemPriceLevels,setItemPriceLevel,listPartyPriceLists,createPartyPriceList,deletePartyPriceList} from './price-levels.js';
import { complianceAcceptance } from './compliance-acceptance.js';
import { createWindowsDpapiStore } from './zatca/windows-dpapi.js';
import { generateAndStoreIssuerKey, getIssuerKeyStatus, IssuerKeyConflict, deleteIssuerKey } from './zatca/keys.js';
import { loadEcdsaCertificate, loadEcdsaPrivateKey, decodeZatcaCertificate, computeCsrFingerprint } from './zatca/node-crypto.js';
import { signInvoiceXml, signInvoiceXmlWithKsp } from './zatca/signature.js';
import { buildInvoiceXml, candidateHash, regulatoryCandidateHash } from './zatca/xml.js';
import { createComplianceIssuance } from './zatca/issuance.js';
import { createTransport, OnboardingGatewayError, requestOnboarding, redactLogText } from './zatca/transport.js';
import { extractZatcaQr } from './zatca/qr.js';
import {
  requestComplianceCsid,
  getRequiredComplianceKeys,
  generateComplianceSamples,
  checkComplianceDocument,
  requestProductionCsid,
  checkReadiness,
  getOnboardingEnvironment,
  detectIncompleteOnboarding,
  resumeOnboarding,
  checkPendingOnboardingRequests,
  handleUnknownOnboardingResult,
  isSandboxOperatingExample,
  syncSqliteFromDpapi,
} from './zatca/onboarding.js';
import { getOfficialSdkRuntime, checkOfficialSdkConfiguration, prepareLinkedOperatingStamp, productionIssuerMatches } from './zatca/runtime-sdk.js';
import { certificateRevocationEvidence } from './zatca/revocation.js';
import { preserveLegacyRevocation, recordProvenRevocation, revocationHistory, revocationScopeKey, verifyLegacyIndependence } from './zatca/revocation-history.js';
import { archivedSigningCertificate } from './zatca/runtime-sdk.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appVersion = JSON.parse(fs.readFileSync(path.join(here,'..','package.json'),'utf8').replace(/^\uFEFF/, '')).version;
const WEB = path.join(here, '..', 'web');
class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } }
class Raw { constructor(body, type = 'text/html; charset=utf-8', headers = {}) { Object.assign(this, { body, type, headers }); } }
class FileRaw {constructor(download,headers){Object.assign(this,{download,headers});}}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

const onboardingOperations = new Set();

const unresolvedRenewal = new Set(['pending_confirmation','unknown_result','save_failed']);

export function createApp({ dbFile, licensePath, tls, complianceIssuance = null, complianceSecretStore: suppliedComplianceSecretStore = null, reportingIntervalMs = 0, releaseEnvironment, complianceCredentialsPath, isolatedIssuanceTest = null }) {
  if(complianceIssuance&&['issue','reportReady','retryClearances','processQueue'].some(name=>typeof complianceIssuance[name]!=='function'))throw new TypeError('موفر إصدار الامتثال غير صالح');
  if (isolatedIssuanceTest && (!suppliedComplianceSecretStore || complianceIssuance ||
      typeof isolatedIssuanceTest.submit !== 'function')) throw new TypeError('Isolated issuance requires an explicit test store and transport');
  const complianceSecretStore=suppliedComplianceSecretStore??(
    process.platform==='win32'&&process.env.LOCALAPPDATA
      ?createWindowsDpapiStore(complianceCredentialsPath ?? path.join(process.env.LOCALAPPDATA,'Almuhtariz','zatca','credentials.dpapi'))
      :null
  );
  if(complianceSecretStore&&['has','save','load'].some(name=>typeof complianceSecretStore[name]!=='function'))throw new TypeError('مخزن أسرار الامتثال غير صالح');
  if(!Number.isSafeInteger(reportingIntervalMs)||reportingIntervalMs<0||reportingIntervalMs>2147483647)throw new TypeError('فاصل دفعات الإبلاغ غير صالح');

  const db = openDb(dbFile);
  const initialMode = getSetting(db,'compliance').mode;
  if (releaseEnvironment && initialMode !== 'development' && initialMode !== releaseEnvironment) {
    db.close();
    throw new Error('Database issuance mode does not match ALMUHTARIZ_RELEASE_ENV');
  }

  const recoveredComplianceWork=recoverInterruptedComplianceWork(db),loginFailures = new Map(), routes = [], jobs=maintenance(dbFile);
  // In-memory OTP store (not persisted to DB) - keyed by user ID, cleared after use
  const otpMemoryStore = new Map();
  if(recoveredComplianceWork)console.warn(`Recovered ${recoveredComplianceWork} interrupted compliance queue item(s).`);
  const lic = () => evaluate(licensePath, getSetting(db, 'company').vat_number);
  const legacyComplianceCredentials=()=>{const settings=getSetting(db,'compliance');return {certificatePem:settings.certificate_pem||'',privateKeyPem:settings.private_key_pem||''};};
  const legacyComplianceCredentialsExist=()=>{const credentials=legacyComplianceCredentials();return Boolean(credentials.certificatePem||credentials.privateKeyPem);};
  const hasIncompatibleIssuanceHistory = (mode) => Boolean(db.prepare(`SELECT 1 FROM invoices i
    LEFT JOIN regulatory_queue q ON q.invoice_id=i.id
    WHERE (i.status='issued' AND (?=0 OR i.environment NOT IN ('legacy','development')
          OR q.state IN ('ready','sending','retry') OR (q.state='blocked' AND
            (q.last_error LIKE 'auth:%' OR q.last_error LIKE 'credential:%'))))
       OR (i.status<>'issued' AND (NULLIF(i.number,'') IS NOT NULL OR i.icv IS NOT NULL OR i.hash IS NOT NULL
           OR q.invoice_id IS NOT NULL)) LIMIT 1`)
    .get(['simulation','production'].includes(mode) ? 1 : 0));
  const storedCredentialState=async issuerId=>{
    if(!complianceSecretStore)return{available:false,issuer_matches:false,has_private_key:false,has_certificate:false,certificate_expires_at:null,revoked:false,revocation_type:null,revoked_at:null};
    if(!complianceSecretStore.has())return{available:true,issuer_matches:false,has_private_key:false,has_certificate:false,certificate_expires_at:null};
    const stored=await complianceSecretStore.load();
    let certificate_expires_at = null, certificate_fingerprint = null;
    if(stored.certificate_pem){
      try{
        const cert = loadEcdsaCertificate(stored.certificate_pem);
        certificate_expires_at = cert.validTo;
        certificate_fingerprint = cert.fingerprint256;
      }catch{}
    }
    return{
      available:true,
      issuer_matches:Boolean(issuerId&&stored.issuer_id===issuerId),
      has_private_key:Boolean(stored.key_id || stored.private_key_pem),
      has_certificate:Boolean(stored.certificate_pem),
      has_onboarding_credential:Boolean(stored.compliance_credential || stored.production_credential),
      certificate_expires_at,
      certificate_fingerprint,
      revoked:stored.certificate_revoked===true,
      revocation_type:stored.revocation_type||null,
      revoked_at:stored.revoked_at||null,
    };
  };
  const route = (m, p, fn, o = {}) => routes.push({ m, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, ...o });
  let runCertificateDiagnostics;
  const localDiagnostic = { owner: true, localDiagnostic: true };
  const productionDiagnosticsAvailable = () => getSetting(db, 'compliance').mode === 'production' &&
    Boolean(db.prepare("SELECT 1 FROM audit_events WHERE event='compliance.production_activated' AND entity_type='compliance_flow' AND entity_id='production' LIMIT 1").get());
  function requireProductionDiagnostics() {
    if (!productionDiagnosticsAvailable()) {
      throw new HttpError(403, 'أداة التشخيص متاحة بعد التفعيل الناجح للإنتاج');
    }
  }
  route('POST', '/api/local-diagnostics/zatca', async ({ body }) => {
    requireProductionDiagnostics();
    const { createZatcaDiagnostics } = await import('./zatca/diagnostics.js');
    runCertificateDiagnostics ??= createZatcaDiagnostics({ store: complianceSecretStore });
    try { return await runCertificateDiagnostics(body); }
    catch (error) {
      const { DiagnosticFailure } = await import('./zatca/diagnostics-network.js');
      if (error instanceof DiagnosticFailure) throw new HttpError(error.code === 'BUSY' ? 409 : 400, error.message);
      throw new HttpError(400, 'تعذر حفظ التشخيص. تحقق من مساحة القرص وإذن الكتابة في مجلد النتائج.');
    }
  }, { ...localDiagnostic, maxBodyBytes: 23 * 1024 * 1024 });
  route('POST', '/api/local-diagnostics/zatca/folder', async ({ body }) => {
    requireProductionDiagnostics();
    const { openDiagnosticFolder } = await import('./zatca/diagnostics.js');
    try { await openDiagnosticFolder(body?.id); }
    catch { throw new HttpError(400, 'تعذر فتح مجلد نتائج التشخيص'); }
    return { ok: true };
  }, localDiagnostic);
  const need = (c, m) => { if (!c) throw new HttpError(400, m); };
  const isSetup = () => !!db.prepare('SELECT 1 FROM users').get();
  const complianceValue=key=>db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key)?.value||'';
  const issuerProfile=()=>{
    const raw=complianceValue('issuer_profile');
    if(!raw)return null;
    let profile;
    try{profile=JSON.parse(raw);}catch(error){throw new HttpError(500,'ملف وحدة الإصدار المحلي تالف؛ راجع قاعدة البيانات قبل المتابعة');}
    if(!profile||typeof profile!=='object'||Array.isArray(profile)||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(profile.local_id||'')||typeof profile.name!=='string'||!['central_server','independent_branch'].includes(profile.scope)||!/^3\d{13}3$/.test(profile.company_vat_number||'')||!['not_registered','registered'].includes(profile.registration_status)){
      throw new HttpError(500,'ملف وحدة الإصدار المحلي غير صالح؛ راجع قاعدة البيانات قبل المتابعة');
    }
    return {...profile,company_vat_matches:profile.company_vat_number===getSetting(db,'company').vat_number};
  };
  const unresolvedRevocationMessage='يوجد إلغاء مثبت سابقًا تعذر ربطه بشهادة محددة؛ يلزم إثبات استقلال الاعتماد الحالي وصحته';
  const readVerification = scope => {
    try {
      const verification = JSON.parse(complianceValue('credential_verification') || 'null');
      return verification && verification.scope === revocationScopeKey(scope) ? verification : null;
    } catch { return null; }
  };
  const storeVerification = db.prepare("INSERT INTO compliance_state(key,value) VALUES('credential_verification',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  let closed = false;
  function saveVerification(scope, proof) {
    const previous = readVerification(scope);
    const lastAttempt = proof.attemptedAt || proof.checkedAt || new Date().toISOString();
    storeVerification.run(JSON.stringify({ scope:revocationScopeKey(scope), state:proof.state,
      source:proof.source, code:proof.code, flags:proof.flags, last_attempt_at:lastAttempt,
      last_success_at:proof.state==='valid' ? proof.checkedAt || lastAttempt : previous?.last_success_at ?? null }));
  }
  const credentialStatus=(scope, currentExpiry)=>{
    let state=complianceValue('credential_status')||'unconfigured',expiresAt=complianceValue('credential_expires_at')||null;
    const history=scope&&revocationHistory(db,scope);
    if(history?.state==='revoked')return {state:'revoked',expires_at:currentExpiry,checked_at:null,message:'الشهادة ملغاة وفق دليل تحقق محفوظ'};
    if(history?.state==='legacy-unattributed')return {state:'unknown',expires_at:currentExpiry,checked_at:null,message:unresolvedRevocationMessage};
    if(scope&&(state==='revoked'||(complianceValue('credential_status_scope')&&complianceValue('credential_status_scope')!==revocationScopeKey(scope)))){
      return {state:'unknown',expires_at:currentExpiry,checked_at:null,message:''};
    }
    if(expiresAt){const remaining=Date.parse(expiresAt)-Date.now();if(remaining<=0)state='expired';else if(state==='valid'&&remaining<=30*86400000)state='expiring';}
    return {state,expires_at:expiresAt,checked_at:complianceValue('credential_checked_at')||null,message:complianceValue('credential_message')||'',
      verification:scope ? readVerification(scope) : null};
  };

  const syncStatus = () => ({ mode: 'local', cloud_configured:syncInfo(db).configured, ...syncInfo(db), pending: db.prepare('SELECT COUNT(*) n FROM sync_outbox o LEFT JOIN sync_receipts r ON r.event_id=o.event_id WHERE r.event_id IS NULL').get().n });

  // Phase 3: Startup onboarding recovery detection (after issuerProfile is defined)
  let onboardingRecovery = null;
  let startupOnboardingRecovery;
  if (complianceSecretStore?.has() && !complianceValue('issuer_reset_pending')) {
    startupOnboardingRecovery=(async () => {
      try {
        const profile = issuerProfile();
        if (profile) {
          onboardingRecovery = detectIncompleteOnboarding(db);
          if (onboardingRecovery?.incomplete) {
            console.warn(`[Onboarding Recovery] Detected incomplete ${onboardingRecovery.stage} onboarding: ${onboardingRecovery.message}`);
          }
          
          // Sync SQLite from DPAPI first (may resolve pending requests if credentials exist)
          await syncSqliteFromDpapi(db, complianceSecretStore, profile);
          
          // Check for pending requests (unknown results from network interruption)
          const pendingRequests = await checkPendingOnboardingRequests(db, complianceSecretStore);
          for (const req of pendingRequests) {
            console.warn(`[Onboarding Recovery] Found pending ${req.stage} request (${req.source}): ${req.key}`);
            // Attempt to resolve from saved raw response
            try {
              await handleUnknownOnboardingResult({
                profile,
                db,
                complianceSecretStore,
                releaseEnvironment,
                saveNewOnboardingCredential,
                stage: req.stage,
                environment: req.environment,
              });
              console.warn(`[Onboarding Recovery] Resolved pending ${req.stage} request from saved response`);
            } catch (resolveError) {
              console.warn(`[Onboarding Recovery] Could not resolve pending ${req.stage} request: ${resolveError.message}`);
            }
          }
        }
      } catch (recoveryError) {
        console.warn('[Onboarding Recovery] Detection failed:', recoveryError.message);
      }
    })();
  }

  // ---------- Compliance issuance wiring ----------
  async function evaluateRevocation(certificate, scope, stored, enrolledAt, online) {
    preserveLegacyRevocation(db);
    const history=revocationHistory(db,scope);
    if(history.state==='revoked'){
      if(history.legacy)recordProvenRevocation(db,scope,'legacy-fingerprint');
      return {state:'revoked'};
    }
    if(history.state==='unavailable')return {state:'unavailable',message:'تعذر تحديد هوية اعتماد التشغيل'};
    const checkedOnline = online || history.state === 'legacy-unattributed';
    const proof=await certificateRevocationEvidence(certificate,scope.environment,{online:checkedOnline,scopeKey:revocationScopeKey(scope)});
    if (closed) return {state:'unavailable',message:'الخادم مغلق'};
    if(proof.state==='revoked'){
      recordProvenRevocation(db,scope,proof.source);
      if(checkedOnline)saveVerification(scope,proof);
    }
    if(revocationHistory(db,scope).state==='revoked')return {state:'revoked'};
    if(history.state==='legacy-unattributed'){
      const independent=verifyLegacyIndependence(db,scope,{proof,validFrom:certificate.validFromDate.toISOString(),
        expiresAt:certificate.validToDate.toISOString(),enrolledAt,renewedKeyAt:stored.renewal?.status==='completed'&&stored.public_key_pem&&
          Date.parse(stored.renewal.completed_at)>=Date.parse(stored.key_generated_at)?stored.key_generated_at:null});
      if(!independent)return {state:'unavailable',message:unresolvedRevocationMessage};
    }
    if (checkedOnline) saveVerification(scope,proof);
    return proof;
  }

  let complianceIssuanceInstance = null;
  let refreshOperatingVerification;
  let operatingStatus;
  if (complianceIssuance) {
    // Use provided compliance issuance (e.g., for testing with mock transport)
    complianceIssuanceInstance = complianceIssuance;
  } else if (complianceSecretStore && getSetting(db, 'compliance').mode !== 'development') {
    const signer = async ({ invoiceXml, invoice, invoiceHash, stamp }) => {
      const signed = await stamp({ invoiceXml, invoice, expectedPih: invoice.pih });
      if (signed.invoiceHash !== invoiceHash) {
        throw new Error('بصمة الفاتورة الموقعة لا تطابق البصمة المحجوزة');
      }
      return { xml: signed.xml, qr: extractZatcaQr(signed.xml), invoiceHash: signed.invoiceHash, revocationAtStamp: signed.revocationAtStamp };
    };

    const validateXml = async (xml, options) => {
      const { validateWithOfficialSdk } = await import('./zatca/runtime-sdk.js');
      if (options?.operation === 'simplified-reporting') {
        return validateWithOfficialSdk(xml, { ...options, certificatePem: archivedSigningCertificate(xml) });
      }
      return validateWithOfficialSdk(xml, options);
    };
    async function operatingCredential() {
      const environment=getSetting(db,'compliance').mode;
      const profile=issuerProfile();
      const stored=await complianceSecretStore.load();
      const credentials=stored.production_credential;
      if(stored.certificate_revoked)return {state:'revoked',message:'الشهادة موقوفة محليًا'};
      if(complianceValue('issuer_reset_pending')||unresolvedRenewal.has(stored.renewal?.status)){
        return {state:'unavailable',message:'يوجد تغيير غير مكتمل في اعتماد وحدة الإصدار'};
      }
      if(!profile||!credentials?.binarySecurityToken||!credentials.secret||!stored.certificate_pem){
        return {state:'unavailable',message:'شهادة التشغيل أو بيانات المصادقة غير مهيأة'};
      }
      let certificate, saved, enrolled;
      try {
        certificate = decodeZatcaCertificate(credentials.binarySecurityToken).certificate;
        saved = new crypto.X509Certificate(stored.certificate_pem);
        enrolled = JSON.parse(complianceValue('csid_production') || 'null');
        if(!profile.company_vat_matches||stored.issuer_id!==profile.local_id||!['simulation','production','sandbox'].includes(environment)||credentials.environment!==environment||
            !certificate.raw.equals(saved.raw)||!credentials.requestID||enrolled?.status!=='active'||enrolled.environment!==environment||String(enrolled.csid)!==String(credentials.requestID)||
            (stored.public_key_pem && !certificate.publicKey.equals(crypto.createPublicKey(stored.public_key_pem)))) throw new Error();
      } catch {
        return {state:'mismatch',message:'لا يطابق اعتماد التشغيل الشهادة أو المفتاح العام أو وحدة الإصدار المسجلة'};
      }
      const { validFromDate, validToDate, fingerprint256: fingerprint } = certificate;
      const expiresAt=validToDate.toISOString();
      const scope={environment,issuerId:profile.local_id,fingerprint};
      preserveLegacyRevocation(db);
      const history=revocationHistory(db,scope);
      if(history.state==='revoked'){
        if(history.legacy)recordProvenRevocation(db,scope,'legacy-fingerprint');
        return {state:'revoked',scope,expiresAt};
      }
      if(validToDate<=new Date())return {state:'expired',scope,expiresAt};
      if(validFromDate>new Date())return {state:'not-yet-valid',scope,expiresAt,message:'لم تبدأ صلاحية شهادة التشغيل'};
      return {state:'authorized',environment,stored,credentials,certificate,scope,expiresAt,enrolledAt:enrolled.requested_at};
    }
    const transport = {async submit(request){
      const operating=await operatingCredential();
      if(operating.state!=='authorized')return {state:'blocked',reason:`credential:${operating.state}: ${operating.message||'اعتماد التشغيل غير صالح'}`};
      if(revocationHistory(db,operating.scope).state!=='clear')return {state:'blocked',reason:unresolvedRevocationMessage};
      if(request.environment&&request.environment!==operating.environment)return {state:'blocked',reason:'credential:mismatch: بيئة المستند تخالف اعتماد التشغيل'};
      const {environment,credentials}=operating;
      const result = isolatedIssuanceTest ? await isolatedIssuanceTest.submit(request) :
        await createTransport({environment,binarySecurityToken:credentials.binarySecurityToken,secret:credentials.secret}).submit(request);
      if (result?.credentialRevoked) recordProvenRevocation(db,operating.scope,'authority-auth-response',
        { code:result.errorCode, httpStatus:result.httpStatus });
      return result;
    }};
    const certificateStatus = async (purpose,invoice) => {
      const operating=await operatingCredential();
      if(operating.state!=='authorized')return operating;
      const {environment,stored,certificate,scope,expiresAt,enrolledAt}=operating;
      if(invoice?.hash&&(invoice.environment!==environment||(invoice.issuer_profile_id&&invoice.issuer_profile_id!==stored.issuer_id))){
        return {state:'mismatch',documentMismatch:true,message:'لا تطابق بيئة المستند أو وحدة إصداره اعتماد التشغيل المسجل',scope,expiresAt};
      }
      if(purpose==='stamp'){
        try {
          if(environment==='production')await assertProductionKey(stored);
          const key=stored.key_id ? crypto.createPublicKey({key:await (await import('./zatca/windows-ksp.js')).getPublicKeySpki(stored.key_id),format:'der',type:'spki'}) :
            stored.private_key_pem ? crypto.createPublicKey(stored.private_key_pem) : null;
          if(!key||!certificate.publicKey.equals(key))return {state:'mismatch',message:'مفتاح التوقيع الفعلي لا يطابق شهادة التشغيل',scope,expiresAt};
        } catch {
          return {state:'unavailable',message:'تعذر الوصول إلى مفتاح التوقيع أو التحقق من سياسة حمايته',scope,expiresAt};
        }
      }
      const verifyStatus = () => evaluateRevocation(certificate, scope, stored, enrolledAt, purpose === 'stamp');
      if (purpose !== 'stamp') {
        const proof = await verifyStatus();
        // These operations authenticate to the authority. Local CRL evidence is
        // required for creating a stamp, while known revocation still stops use.
        if (['revoked','expired','unavailable'].includes(proof.state)) return {...proof,scope,expiresAt};
        return {state:'authorized',scope,expiresAt};
      }
      const proof = await prepareLinkedOperatingStamp({
        keyName: stored.key_id, privateKeyPem: stored.private_key_pem, certificatePem: certificate.toString(), environment,
      }, verifyStatus, { activated:productionDiagnosticsAvailable() });
      const stamp = proof.stamp && (async args => {
        const current = await operatingCredential();
        if (current.state !== 'authorized' ||
            current.scope.environment !== scope.environment || current.scope.issuerId !== scope.issuerId ||
            current.scope.fingerprint !== scope.fingerprint || current.stored.key_id !== stored.key_id ||
            args.invoice.environment !== scope.environment ||
            (args.invoice.issuer_profile_id && args.invoice.issuer_profile_id !== scope.issuerId) ||
            revocationHistory(db, scope).state !== 'clear') {
          throw new HttpError(409, 'تغيّر اعتماد التشغيل أثناء إصدار الفاتورة');
        }
        const signed = await proof.stamp(args);
        if (revocationHistory(db,scope).state === 'revoked') {
          throw Object.assign(new Error('ثبت إلغاء الشهادة قبل اعتماد الختم'),{state:'revoked'});
        }
        return signed;
      });
      return {...proof,stamp,scope,expiresAt,message:proof.state==='verification-unavailable'?
        'تعذر الوصول إلى مصدر معلومات الإلغاء؛ حالة الإلغاء غير مؤكدة':
        proof.state==='unverified-offline-allowed'?'الختم المحلي متاح في وضع الاختبار؛ حالة الإلغاء غير مؤكدة':
        proof.state==='incomplete-chain'?'سلسلة الثقة غير مكتملة؛ يلزم دليل تحقق موثوق قبل الختم المحلي':
        ['unknown','invalid-evidence'].includes(proof.state)?'تعذر إثبات حالة الشهادة بدليل موثوق وسارٍ':proof.message};
    };
    complianceIssuanceInstance = createComplianceIssuance({ signer, validateXml, transport, certificateStatus });
    refreshOperatingVerification = async () => {
      const operating = await operatingCredential();
      if (closed || operating.state !== 'authorized' || operating.environment === 'sandbox') return;
      const { certificate, scope, stored, enrolledAt } = operating;
      await evaluateRevocation(certificate, scope, stored, enrolledAt, true);
    };
    operatingStatus = async issuerKey => {
      const operating = await operatingCredential();
      const verification = operating.scope ? readVerification(operating.scope) : null;
      let authentication = operating.state;
      if (authentication === 'authorized' && revocationHistory(db,operating.scope).state !== 'clear') authentication = 'unavailable';
      if (authentication !== 'authorized') return { clearance:authentication, stamp:authentication, reporting:authentication };
      let sdk = true;
      try { await checkOfficialSdkConfiguration(); } catch { sdk = false; }
      let stamp = 'unavailable';
      if (sdk && issuerKey?.configured) {
        // Evaluate readiness using local evidence and the bounded online cache
        // through the periodic worker. An owner status read never starts a network check.
        const last = verification?.state;
        stamp = operating.environment === 'production' && !productionIssuerMatches(operating.certificate) ? 'mismatch' :
          last === 'valid' ? 'check-at-stamp' : last || 'unknown';
        if (operating.environment === 'production' && productionDiagnosticsAvailable() && operating.stored.key_id &&
            ['verification-unavailable','incomplete-chain'].includes(stamp)) stamp = 'unverified-offline-allowed';
      }
      return { clearance:sdk?'authorized':'sdk-unavailable', stamp, reporting:sdk?'authorized':'sdk-unavailable' };
    };
  }

  // ---------- Official Compliance Document Checks (6 document types) ----------
  async function runOfficialComplianceChecks(db, issuance) {
    if (!issuance) return { allPassed: false, failed: [{name:'محرك الإصدار غير مهيأ'}], results: [] };

    const company = getSetting(db, 'company');
    const docTypes = [
      { type: 'standard', code: '388', name: 'فاتورة ضريبية (388)' },
      { type: 'standard', code: '381', name: 'إشعار دائن ضريبي (381)' },
      { type: 'standard', code: '383', name: 'إشعار مدين ضريبي (383)' },
      { type: 'simplified', code: '388', name: 'فاتورة مبسطة (388)' },
      { type: 'simplified', code: '381', name: 'إشعار دائن مبسط (381)' },
      { type: 'simplified', code: '383', name: 'إشعار مدين مبسط (383)' },
    ];

    const results = [];
    const failed = [];

    for (const doc of docTypes) {
      try {
        // Create a test invoice/document of this type
        let testInvoiceId;
        if (doc.type === 'standard') {
          testInvoiceId = await createTestStandardInvoice(db, doc.code, company);
        } else {
          testInvoiceId = await createTestSimplifiedInvoice(db, doc.code, company);
        }

        if (!testInvoiceId) {
          failed.push({name: doc.name, reason: 'فشل إنشاء مستند تجريبي'});
          results.push({type: doc.name, passed: false, reason: 'فشل إنشاء مستند تجريبي'});
          continue;
        }

        // Issue through compliance path (this validates XML, signs, sends to ZATCA)
        const result = await issuance.issue(db, testInvoiceId);

        const passed = result.state === 'accepted' || result.state === 'issued';
        results.push({type: doc.name, passed, state: result.state, reason: result.reason});

        if (!passed) {
          failed.push({name: doc.name, reason: result.reason || result.state});
        }

        // Clean up test invoice (mark as cancelled or delete)
        db.prepare("UPDATE invoices SET status='cancelled' WHERE id=?").run(testInvoiceId);

      } catch (error) {
        failed.push({name: doc.name, reason: error.message});
        results.push({type: doc.name, passed: false, reason: error.message});
      }
    }

    return { allPassed: failed.length === 0, failed, results };
  }

  async function createTestStandardInvoice(db, documentCode, company) {
    try {
      const party = db.prepare("SELECT * FROM parties WHERE kind IN ('customer','both') AND vat_number IS NOT NULL AND vat_number != '' LIMIT 1").get();
      if (!party) return null;

      const item = db.prepare("SELECT * FROM items WHERE track_stock=0 LIMIT 1").get();
      if (!item) return null;

      const pos = db.prepare("SELECT * FROM pos_points WHERE active=1 LIMIT 1").get();
      if (!pos) return null;

      const id = db.prepare(`INSERT INTO invoices(uuid,type,pos_id,branch_id,party_id,payment,subtotal,vat,total,ref_invoice_id,reason,notes,created_by,payment_terms_days,due_date,cost_center_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        crypto.randomUUID(), documentCode, pos.id, pos.branch_id, party.id, 'cash',
        10000, 1500, 11500, null, 'اختبار امتثال رسمي', 'مستند تجريبي لفحص الامتثال', 1, 0, null, null
      ).lastInsertRowid;

      db.prepare('UPDATE invoices SET invoice_kind=?,document_code=?,supply_date=?,environment=? WHERE id=?')
        .run('standard', documentCode, nowRiyadh().date, 'simulation', id);

      db.prepare('INSERT INTO invoice_lines(invoice_id,line_no,description,qty,unit_price,vat_rate,net,vat,total,tax_category,exemption_code,exemption_reason,unit_code,item_id,stock_qty_micro,unit_factor_micro,unit_name,warehouse_id,list_price,discount_rate,tracking_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, 1, 'بند اختبار', 1, 10000, 15, 10000, 1500, 11500, 'S', null, null, 'HUR', item.id, 0, 1000000, item.unit_name || 'قطعة', null, 10000, 0, '[]');

      db.prepare('INSERT INTO invoice_tax_totals VALUES(?,?,?,?,?,?,?)')
        .run(id, 'S', 15, null, null, 10000, 1500);

      return id;
    } catch {
      return null;
    }
  }

  async function createTestSimplifiedInvoice(db, documentCode, company) {
    try {
      const pos = db.prepare("SELECT * FROM pos_points WHERE active=1 LIMIT 1").get();
      if (!pos) return null;

      const item = db.prepare("SELECT * FROM items WHERE track_stock=0 LIMIT 1").get();
      if (!item) return null;

      const id = db.prepare(`INSERT INTO invoices(uuid,type,pos_id,branch_id,party_id,payment,subtotal,vat,total,ref_invoice_id,reason,notes,created_by,payment_terms_days,due_date,cost_center_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        crypto.randomUUID(), documentCode, pos.id, pos.branch_id, null, 'cash',
        10000, 1500, 11500, null, 'اختبار امتثال رسمي', 'مستند تجريبي لفحص الامتثال', 1, 0, null, null
      ).lastInsertRowid;

      db.prepare('UPDATE invoices SET invoice_kind=?,document_code=?,supply_date=?,environment=? WHERE id=?')
        .run('simplified', documentCode, nowRiyadh().date, 'simulation', id);

      db.prepare('INSERT INTO invoice_lines(invoice_id,line_no,description,qty,unit_price,vat_rate,net,vat,total,tax_category,exemption_code,exemption_reason,unit_code,item_id,stock_qty_micro,unit_factor_micro,unit_name,warehouse_id,list_price,discount_rate,tracking_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, 1, 'بند اختبار', 1, 10000, 15, 10000, 1500, 11500, 'S', null, null, 'HUR', item.id, 0, 1000000, item.unit_name || 'قطعة', null, 10000, 0, '[]');

      db.prepare('INSERT INTO invoice_tax_totals VALUES(?,?,?,?,?,?,?)')
        .run(id, 'S', 15, null, null, 10000, 1500);

      return id;
    } catch {
      return null;
    }
  }

  const savedBusinessActivity = company => typeof company.business_activity === 'string' ? company.business_activity.trim() : '';
  const businessActivityRequired = 'احفظ النشاط التجاري في الخطوة الثانية قبل متابعة الربط';
  const staleCsrMessage = 'نشاط CSR الحالي لا يطابق النشاط التجاري المحفوظ. احذف CSR وأعد إنشاءه قبل طلب الشهادة.';
  const hasIssuedCertificate = (profile, stored) => profile?.registration_status === 'registered' ||
    Boolean(stored.has_certificate || stored.has_onboarding_credential ||
      complianceValue('csid_compliance') || complianceValue('csid_production'));

  function csrNeedsRegeneration(csrPem, activity) {
    if (!csrPem || !activity) return false;
    try {
      return verifyZatcaCsr(csrPem).san['2.5.4.15'] !== activity;
    } catch {
      return true;
    }
  }

  function requireSavedCsrActivity(csrPem) {
    const activity = savedBusinessActivity(getSetting(db,'company'));
    if (!activity) throw new HttpError(409, businessActivityRequired);
    if (csrNeedsRegeneration(csrPem, activity)) throw new HttpError(409, staleCsrMessage);
  }

  // ---------- CSR configuration (unified field sources) ----------
  function buildCsrConfig(company, profile, overrides = {}) {
    const vat = String(company.vat_number || '');
    if (overrides.organizationIdentifier !== undefined && String(overrides.organizationIdentifier).trim() !== vat) {
      throw new HttpError(400, 'الرقم الضريبي في CSR يجب أن يطابق المنشأة');
    }
    const isVatGroup = vat.length >= 11 && vat[10] === '1';
    const organizationName = String(overrides.organizationName || company.name_ar || '').trim();
    if (!organizationName) {
      throw new HttpError(409, 'الاسم النظامي للمنشأة مطلوب قبل إنشاء CSR');
    }
    // The EGS unit must be uniquely identifiable even when one taxpayer has multiple units.
    const defaultCommonName = `EGS-${profile.local_id}`;
    const defaultSerialNumber = `1-Almuhtariz|2-Accounting|3-${profile.local_id}`;
    let defaultUnitName;
    if (isVatGroup) {
      defaultUnitName = overrides.organizationUnitName || company.group_tin || '';
      if (!/^\d{10}$/.test(defaultUnitName || '')) {
        throw new HttpError(409, 'وحدة المنشأة في مجموعة ضريبة القيمة المضافة يجب أن تكون رقم TIN من 10 أرقام (أرسل organizationUnitName أو حدّث بيانات المنشأة بحقل group_tin)');
      }
    } else {
      defaultUnitName = overrides.organizationUnitName || company.branch_name || company.name_ar || '';
    }
    const resolvedIndustry = savedBusinessActivity(company);
    if (!resolvedIndustry) throw new HttpError(409, businessActivityRequired);
    const defaultLocation = [company.city, company.district, company.street, company.building_number].filter(Boolean).join(', ');
    const environment = onboardingEnvironment();
    if (environment === 'production' && overrides.template !== undefined && overrides.template !== 'ZATCA-Code-Signing') {
      throw new HttpError(400, 'Production CSR requires ZATCA-Code-Signing');
    }
    const commonName = overrides.commonName || defaultCommonName;
    if (typeof commonName === 'string' && [...commonName.trim()].length > 64) {
      throw new HttpError(400, 'الاسم الشائع لوحدة الإصدار (CN) يجب ألا يتجاوز 64 حرفاً');
    }
    return {
      commonName,
      serialNumber: overrides.serialNumber || defaultSerialNumber,
      organizationIdentifier: vat,
      organizationUnitName: defaultUnitName,
      organizationName,
      countryName: overrides.countryName || 'SA',
      invoiceType: overrides.invoiceType || '1100',
      location: overrides.location || defaultLocation,
      industry: resolvedIndustry,
      template: overrides.template || (environment === 'production' ? 'ZATCA-Code-Signing' : 'PREZATCA-Code-Signing'),
    };
  }

  async function csrSignWithStoredKey(csrPem) {
    const profile = issuerProfile();
    if (!profile) throw new HttpError(409, 'أنشئ ملف وحدة الإصدار المحلي أولاً');
    const stored = await storedCredentialState(profile.local_id);
    if (!stored.has_private_key) throw new HttpError(409, 'لا يوجد مفتاح خاص في مخزن الوحدة');
    const keyPem = (await complianceSecretStore.load()).private_key_pem;
    return { keyPem, issuerId: profile.local_id };
  }

  // ---------- XAdES signing for /api/invoices/:id/sign ----------
  async function signInvoiceForCompliance(invoiceId) {
    if (!complianceSecretStore) throw new HttpError(503, 'مخزن أسرار Windows DPAPI غير مهيأ');
    const invoice = getInvoice(db, invoiceId);
    if (!invoice) throw new HttpError(404, 'الفاتورة غير موجودة');
    if (invoice.environment === 'production') throw new HttpError(409, 'Retrieve the original archived production XML');
    if (invoice.status !== 'issued') throw new HttpError(400, 'الفاتورة يجب أن تكون صادرة قبل التوقيع');
    const profile = issuerProfile();
    if (!profile) throw new HttpError(409, 'أنشئ ملف وحدة الإصدار المحلي أولاً');
    const stored = await storedCredentialState(profile.local_id);
    if (!stored.issuer_matches || !stored.has_certificate || !stored.has_private_key) {
      throw new HttpError(400, 'الشهادة والمفتاح المطابقان غير مهيأين لوحدة الإصدار المحلية');
    }
    const credentials = await complianceSecretStore.load();
    if(credentials.certificate_revoked||unresolvedRenewal.has(credentials.renewal?.status))throw new HttpError(409,'الاعتماد موقوف محلياً أو قيد التجديد');
    const certificatePem = credentials.certificate_pem;
    const certificateEnvironment = credentials.production_credential?.environment ||
      credentials.compliance_credential?.environment || getSetting(db,'compliance').mode;
    const certificate=new crypto.X509Certificate(certificatePem);
    const scope={environment:certificateEnvironment,issuerId:profile.local_id,fingerprint:certificate.fingerprint256};
    const proof=await evaluateRevocation(certificate,scope,credentials,null,true);
    if(proof.state!=='valid')throw new HttpError(409,proof.message||({revoked:'الشهادة ملغاة وفق دليل تحقق محفوظ',expired:'الشهادة منتهية الصلاحية'}[proof.state]||'تعذر إثبات حالة الشهادة بقائمة إلغاء موقعة وسارية'));

    // بناء XML المرشح من بيانات الفاتورة
    const company = getSetting(db, 'company');
    const party = invoice.party_id ? db.prepare('SELECT * FROM parties WHERE id=?').get(invoice.party_id) : null;
    const taxes = db.prepare('SELECT * FROM invoice_tax_totals WHERE invoice_id=?').all(invoiceId);
    const lines = db.prepare('SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY line_no').all(invoiceId);
    const invoiceData = {
      ...invoice,
      lines: lines.map(l => ({
        description: l.description,
        qty: l.qty,
        unit_price: l.unit_price / 100,
        vat_rate: l.vat_rate,
        net: l.net / 100,
        vat: l.vat / 100,
        total: l.total / 100,
        discount_rate: l.discount_rate || 0,
        list_price: l.list_price ? l.list_price / 100 : null,
        tax_category: l.tax_category,
        exemption_code: l.exemption_code,
        exemption_reason: l.exemption_reason,
        unit_code: l.unit_code,
        unit_name: l.unit_name,
        tracking: l.tracking_json ? JSON.parse(l.tracking_json) : [],
      })),
    };
    const xmlCandidate = buildInvoiceXml({ invoice: invoiceData, company, buyer: party, taxes, includeQr: false });
    const hash = candidateHash({ invoice: invoiceData, company, buyer: party, taxes });

    // توقيع XAdES - استخدام KSP إذا متاح، وإلا المفتاح القديم
    let signed;
    if (credentials.key_id) {
      // New KSP format
      signed = await signInvoiceXmlWithKsp({
        invoiceXml: xmlCandidate,
        keyName: credentials.key_id,
        certificatePem,
      });
    } else if (credentials.private_key_pem) {
      // Legacy format
      signed = await signInvoiceXml({
        invoiceXml: xmlCandidate,
        privateKeyPem: credentials.private_key_pem,
        certificatePem,
      });
    } else {
      throw new HttpError(409, 'مفتاح التوقيع غير متاح');
    }

    // استخراج QR من XML الموقع
    let qr = null;
    try { qr = extractZatcaQr(signed.xml); } catch { /* QR قد لا يوجد إذا لم يتم إدراجه بعد */ }

    // أرشفة XML الموقع
    const existing = db.prepare("SELECT 1 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoiceId);
    if (existing) {
      db.prepare("UPDATE invoice_documents SET content=?, sha256=?, updated_at=? WHERE invoice_id=? AND kind='signed_xml'")
        .run(signed.xml, crypto.createHash('sha256').update(signed.xml, 'utf8').digest('base64'), new Date().toISOString(), invoiceId);
    } else {
      db.prepare("INSERT INTO invoice_documents(invoice_id,kind,content,sha256,created_at,updated_at) VALUES(?,'signed_xml',?,?,?,?)")
        .run(invoiceId, signed.xml, crypto.createHash('sha256').update(signed.xml, 'utf8').digest('base64'), new Date().toISOString(), new Date().toISOString());
    }

    // إضافة إلى regulatory_queue للمعالجة (clearance)
    const queueRow = db.prepare("SELECT 1 FROM regulatory_queue WHERE invoice_id=?").get(invoiceId);
    if (!queueRow) {
      db.prepare("INSERT INTO regulatory_queue(invoice_id, operation, state, created_at, updated_at) VALUES(?, 'clearance', 'ready', ?, ?)")
        .run(invoiceId, new Date().toISOString(), new Date().toISOString());
    }

    return { invoiceId, xml: signed.xml, qr, hash, profile };
  }
  route('GET', '/api/sync/status', () => syncStatus());
  route('GET','/api/sync/config',()=>syncInfo(db),{owner:true});
  route('PUT','/api/sync/config',({body})=>configureSync(db,body),{owner:true});
  route('POST','/api/sync/run',()=>syncBranch(db),{owner:true,external:true});

  // ---------- الصحة ----------
  route('GET','/api/health',()=>({ok:true,db:true,version:appVersion,sync:syncStatus(),license:lic(),activity:getSetting(db,'company').activity||'trade',installation:db.prepare('SELECT id FROM installation LIMIT 1').get()?.id||null}),{open:true});

  // ---------- المصادقة ----------
  route('GET', '/api/state', ({ user }) => ({ setup_needed: !isSetup(), user, version:appVersion, compliance_mode:user?getSetting(db,'compliance').mode:null, production_diagnostics_available:user?.role==='owner'&&productionDiagnosticsAvailable(), license: lic(), today: nowRiyadh().date, sync: user && user.role!=='staff' ? syncStatus() : null, activity: user ? (user.role==='staff'?'trade':getSetting(db, 'company').activity) : '', installation_id: user ? db.prepare('SELECT id FROM installation LIMIT 1').get().id : null }), { open: true, cashier: true });
  route('POST', '/api/setup', ({ body }) => {
    if (isSetup()) throw new HttpError(403, 'تم الإعداد مسبقًا');
    need(body.username && String(body.password || '').length >= 8, 'اسم المستخدم مطلوب وكلمة المرور 8 أحرف على الأقل');
    need(body.company_name, 'اسم المنشأة مطلوب');
    const activity = validateCompany({activity:body.activity || ''}).activity;
    db.prepare("INSERT INTO users(username,pass,role) VALUES(?,?,'owner')").run(body.username, hashPass(body.password));
    seedCompany(db, body.company_name);
    if (activity) {
      setSetting(db,'company',{...getSetting(db,'company'),activity});
      db.prepare('UPDATE pos_points SET activity=?').run(activity);
    }
    return { ok: true };
  }, { open: true });
  route('POST', '/api/login', ({ body, ip, secure, token: previousToken }) => {
    const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(String(body.username || ''));
    const failureKey = u?.id ?? ip;
    const now = Date.now();
    const previous = loginFailures.get(failureKey);
    const failures = previous && now - previous.at < 3 * 60 * 1000 ? previous.count : 0;
    if (failures >= (u ? 20 : 5)) throw new HttpError(429, 'محاولات كثيرة، حاول بعد 3 دقائق');
    const portal = body.portal == null ? '' : String(body.portal);
    const portals = { owner: 'dashboard', accountant: 'dashboard', staff: 'pos' };
    if (portal && !portals[portal]) throw new HttpError(400, 'اختر بوابة الدخول الصحيحة');
    if (!u || !checkPass(String(body.password || ''), u.pass)) {
      loginFailures.set(failureKey, { count: failures + 1, at: Date.now() });
      throw new HttpError(401, 'بيانات الدخول غير صحيحة');
    }
    if (portal && u.role !== portal) throw new HttpError(403, 'هذا الحساب لا يطابق بوابة الدخول المختارة');
    loginFailures.delete(failureKey);
    if(previousToken)db.prepare('DELETE FROM sessions WHERE token=?').run(sessionDigest(previousToken));
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)').run(sessionDigest(token), u.id, new Date().toISOString());
    return new Raw(JSON.stringify({ ok: true, role: u.role, destination: portals[u.role] || 'dashboard' }), 'application/json', { 'Set-Cookie': localCookie(token, secure) });
  }, { open: true, cashier: true });
  route('POST', '/api/logout', ({ token, secure }) => {
    if(token)db.prepare('DELETE FROM sessions WHERE token=?').run(sessionDigest(token));
    return new Raw(JSON.stringify({ok:true}), 'application/json', {'Set-Cookie':localCookie('', secure, 0)});
  }, { cashier: true });
  route('GET','/api/preferences/ui',()=>getSetting(db,'ui'),{cashier:true});

  // ---------- الإعدادات ----------
  route('GET', '/api/settings/:g', ({ params }) => {
    need(DEFAULTS[params.g], 'مجموعة غير معروفة');
    const setting=getSetting(db,params.g);
    return params.g==='compliance'?{mode:setting.mode}:setting;
  });
  route('PUT', '/api/settings/:g', async ({ params, body, user }) => {
    need(DEFAULTS[params.g], 'مجموعة غير معروفة');
    if (params.g === 'invoice' && String(body.logo || '').length > 600000) throw new HttpError(400, 'الشعار كبير جدًا (الحد 400 كيلوبايت تقريبًا)');
    if (params.g === 'invoice' && body.logo && !/^data:image\/(png|jpeg|svg\+xml|webp);base64,/.test(body.logo)) throw new HttpError(400, 'صيغة الشعار غير مدعومة');
    if (params.g === 'company' && body.vat_number && !/^3\d{13}3$/.test(body.vat_number)) throw new HttpError(400, 'الرقم الضريبي يجب أن يكون 15 رقمًا يبدأ وينتهي بـ 3');
    if(params.g==='compliance'&&['certificate_pem','private_key_pem'].some(k=>Object.hasOwn(body,k)))throw new HttpError(400,'تدار الشهادة والمفتاح عبر مسار التهيئة المخصص فقط');
    if(params.g==='compliance'&&legacyComplianceCredentialsExist())throw new HttpError(409,'انقل بيانات الاعتماد القديمة إلى مخزن DPAPI قبل تعديل إعدادات الامتثال');
    if(params.g==='compliance'){
      const current=getSetting(db,'compliance').mode;
      if(!['development','simulation','production','sandbox'].includes(body.mode))throw new HttpError(400,'بيئة الإصدار غير صالحة');
      if(body.mode!==current){
        if((releaseEnvironment && body.mode!==releaseEnvironment) || body.mode!==onboardingEnvironment())throw new HttpError(409,'بيئة الإصدار لا تطابق مسار البيانات المحدد');
        if(current!=='development')throw new HttpError(409,'لا يمكن تبديل بيئة إصدار مفعلة');
        if(hasIncompatibleIssuanceHistory(body.mode))throw new HttpError(409,'تحتوي القاعدة على مستندات محجوزة أو سجل إصدار لا يتوافق مع البيئة المطلوبة');
        if(body.mode === 'production' && body.confirm !== true)throw new HttpError(400,'يجب تأكيد التفعيل بإرسال confirm: true');
        const profile=issuerProfile();
        const stored=await complianceSecretStore?.load();
        const credential=stored?.production_credential;
        const checks=JSON.parse(complianceValue('onboarding_checks')||'{}');
        const lockedCsr=JSON.parse(complianceValue('csr_config')||'null');
        if(!lockedCsr?.invoiceType)throw new HttpError(409,'The issuer CSR invoicing scope is missing');
        const requiredChecks=getRequiredComplianceKeys(lockedCsr.invoiceType);
        if(!profile?.company_vat_matches||stored?.issuer_id!==profile.local_id||credential?.environment!==body.mode||stored.compliance_credential?.environment!==body.mode||!credential?.binarySecurityToken||!credential?.secret||!requiredChecks.every(k=>checks[k]?.passed&&checks[k]?.requestID===stored.compliance_credential?.requestID))throw new HttpError(409,'أكمل تسجيل الوحدة وفحوصات الامتثال وشهادة التشغيل المطابقة');
        if (body.mode === 'production') {
          await assertProductionKey(stored);
          const productionCsid = JSON.parse(complianceValue('csid_production') || 'null');
          const complianceCsid = JSON.parse(complianceValue('csid_compliance') || 'null');
          const productionCertificate = decodeZatcaCertificate(credential.binarySecurityToken).certificate;
          const installedCertificate = loadEcdsaCertificate(stored.certificate_pem);
          if (profile.registration_status !== 'registered' || unresolvedRenewal.has(stored.renewal?.status) ||
              productionCsid?.status !== 'active' || productionCsid.environment !== 'production' ||
              String(productionCsid.csid) !== String(credential.requestID) ||
              complianceCsid?.status !== 'active' || complianceCsid.environment !== 'production' ||
              stored.compliance_credential?.environment !== 'production' ||
              String(complianceCsid.csid) !== String(stored.compliance_credential?.requestID) ||
              !productionCertificate.raw.equals(installedCertificate.raw) ||
              !await matchesOnboardingKey(stored,productionCertificate)) {
            throw new HttpError(409,'The production CSID, installed certificate and issuer key must match');
          }
        }
        const cert=await storedCredentialState(profile.local_id);
        if(cert.revoked||!cert.issuer_matches||!cert.has_certificate||!cert.has_private_key||!(Date.parse(cert.certificate_expires_at)>Date.now()))throw new HttpError(409,'الشهادة أو المفتاح أو إعداد SDK غير جاهز');
        const acceptance = await acceptanceForCurrentIssuer();
        if(acceptance.passed !== acceptance.total)throw new HttpError(409,`اختبارات القبول غير مكتملة: ${acceptance.total - acceptance.passed} معلق`);
        const {checkOfficialSdkConfiguration,getOfficialSdkRuntime}=await import('./zatca/runtime-sdk.js');
        try{await getOfficialSdkRuntime();if(process.env.ZATCA_SDK_COMMAND_CONFIG)await checkOfficialSdkConfiguration();}catch(error){throw new HttpError(409,'إعداد SDK غير جاهز: '+error.message);}
      }
    }
    if (params.g === 'company') {
      if (Object.hasOwn(body,'business_activity') && onboardingBusy()) throw new HttpError(409,'يوجد طلب ربط قيد التنفيذ');
      const old=getSetting(db,'company');if(Object.hasOwn(body,'vat_number')&&old.vat_number!==body.vat_number&&db.prepare("SELECT 1 FROM invoices WHERE status='issued' LIMIT 1").get())throw new HttpError(409,'لا يمكن تغيير هوية المنشأة الضريبية بعد إصدار المستندات');
      setSetting(db, 'company', { ...getSetting(db,'company'), ...validateCompany(body) });
    } else if (params.g === 'invoice' || params.g === 'invoice_pos') {
      const settings = validatePrintSettings(body, getSetting(db, params.g));
      tx(db, () => {
        setSetting(db, params.g, settings);
        if (Object.hasOwn(body,'logo')) setSetting(db,'company',{...getSetting(db,'company'),...validateCompany({logo:body.logo})});
      });
    } else if (params.g === 'pos_scale') {
      setSetting(db, params.g, validateScaleSettings({...getSetting(db,params.g),...body}));
    } else if(params.g==='compliance') {
      tx(db,()=>{
        const currentMode = getSetting(db,'compliance').mode;
        if(currentMode!=='development'&&body.mode!==currentMode)throw new HttpError(409,'لا يمكن تبديل بيئة إصدار مفعلة');
        if(body.mode!==currentMode&&hasIncompatibleIssuanceHistory(body.mode))throw new HttpError(409,'تغيرت بيانات الإصدار أثناء التهيئة');
        if(body.mode === 'production' && currentMode !== 'production') {
          if(body.confirm !== true)throw new HttpError(400,'يجب تأكيد التفعيل بإرسال confirm: true');
        }
        setSetting(db,params.g,{mode:body.mode});
        if(body.mode === 'production' && currentMode !== 'production') {
          appendAudit(db,{actor:user?.id,event:'compliance.production_activated',entity_type:'compliance_flow',entity_id:'production',details:{confirmed_by:user?.id}});
        }
      });
    } else setSetting(db, params.g, body);
    const setting=getSetting(db,params.g);
    return params.g==='compliance'?{mode:setting.mode,restart_required:setting.mode!=='development'&&!complianceIssuanceInstance}:setting;
  }, { owner: true,external:true });

  // ---------- العملاء والأصناف ----------
  route('GET', '/api/parties', () => db.prepare('SELECT * FROM parties ORDER BY name_ar').all());
  const partyData=body=>{
    const fields=['name_ar','vat_number','phone','address','kind','entity_type','street','building_number','district','city','postal_code','country_code','id_scheme','id_number'];const out={};for(const key of fields){out[key]=body[key]??(key==='kind'?'customer':key==='entity_type'?'individual':key==='country_code'?'SA':'');need(typeof out[key]==='string'&&out[key].length<=500,'بيانات عميل غير صالحة');}
    need(out.name_ar.trim()&&['customer','supplier','both'].includes(out.kind)&&['individual','business'].includes(out.entity_type),'بيانات العميل غير مكتملة');if(out.vat_number)need(/^3\d{13}3$/.test(out.vat_number),'الرقم الضريبي للعميل غير صالح');return out;
  };
  route('POST','/api/parties',({body})=>{const data=partyData(body),keys=Object.keys(data);return{id:db.prepare('INSERT INTO parties('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').run(...keys.map(k=>data[k])).lastInsertRowid};});
  route('PUT','/api/parties/:id',({params,body})=>{need(db.prepare('SELECT 1 FROM parties WHERE id=?').get(params.id),'العميل غير موجود');const data=partyData(body),keys=Object.keys(data);db.prepare('UPDATE parties SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>data[k]),params.id);return{ok:true};});
  const itemActivity = query => query.activity === undefined ? companyActivity(db) : validateActivity(query.activity);
  route('GET','/api/items',({query})=>listItems(db,itemActivity(query)));
  route('GET','/api/items/activity',()=>companyActivity(db));
  route('GET','/api/lists/:kind',({params,query})=>commercialList(db,params.kind,
    params.kind==='items'?{...query,activity:itemActivity(query)}:query),{accountant:true});
  route('GET','/api/purchases',()=>listPurchases(db),{accountant:true});
  route('GET','/api/purchases/:id/html',({params})=>{const p=purchaseDetails(db,params.id),snapshot=db.prepare('SELECT supplier FROM purchase_snapshots WHERE purchase_id=?').get(p.id);return new Raw(commercialPrint({title:p.kind==='return'?'مرتجع شراء':'سند تسجيل فاتورة مورد',number:p.number,date:p.document_date,company:getSetting(db,'company'),party:snapshot?JSON.parse(snapshot.supplier):null,headers:['الوصف','الوحدة','الكمية','سعر الوحدة','الصافي','الضريبة'],rows:p.lines.map(l=>[l.description,l.unit_name,l.qty,l.unit_price,l.net,l.vat]),totals:[['قبل الضريبة',p.subtotal],['الضريبة',p.vat],['الإجمالي',p.total]],notes:'مرجع المورد: '+p.supplier_reference+' · '+p.notes,settings:getSetting(db,'invoice')}));},{accountant:true});
  route('GET','/api/vouchers/:id/html',({params})=>{const v=voucherDetails(db,params.id);return new Raw(commercialPrint({title:v.kind==='receipt'?'سند قبض':'سند صرف',number:v.number,date:v.voucher_date,company:getSetting(db,'company'),party:v.party,headers:['الحساب','البيان','المبلغ'],rows:[[v.cash_account,v.notes,v.amount]],totals:[['قيمة السند',v.amount]],notes:v.legacy_snapshot?'بيانات الطرف محفوظة وقت ترقية السند القديم':'',settings:getSetting(db,'invoice')}));},{accountant:true});
  route('GET','/api/quotations',()=>db.prepare('SELECT id,number,document_date,valid_until,status,total,invoice_id FROM quotations ORDER BY id DESC').all(),{accountant:true});
  route('POST','/api/quotations',({body,user})=>createQuotation(db,user.id,body),{accountant:true});
  route('POST','/api/quotations/:id/convert',({params,user,body})=>convertQuotation(db,user.id,params.id,body),{accountant:true});
  route('POST','/api/quotations/:id/cancel',({params,user})=>cancelQuotation(db,user.id,params.id),{accountant:true});
  route('GET','/api/quotations/:id/html',({params})=>{const q=quotation(db,params.id);return new Raw(commercialPrint({title:'عرض سعر',number:q.number,date:q.document_date,company:q.company,party:q.party,headers:['الوصف','الكمية','سعر الوحدة الصافي','الخصم %','الصافي','الضريبة'],rows:q.lines.map(l=>[l.input.description,l.input.qty,l.calculated.unit_price/100,l.calculated.discount_rate/100,l.calculated.net/100,l.calculated.vat/100]),totals:[['قبل الضريبة',q.subtotal/100],['الضريبة',q.vat/100],['الإجمالي',q.total/100]],notes:'صالح حتى '+q.valid_until+' · '+q.notes,settings:getSetting(db,'invoice')}));},{accountant:true});
  route('GET','/api/purchases/:id',({params})=>purchaseDetails(db,params.id),{accountant:true});
  route('POST','/api/purchases',({body,user})=>createPurchase(db,user.id,body),{accountant:true});
  route('GET','/api/vouchers',()=>db.prepare('SELECT v.*,p.name_ar party FROM cash_vouchers v JOIN parties p ON p.id=v.party_id ORDER BY v.id DESC').all().map(v=>({...v,amount:v.amount/100})),{accountant:true});
  route('GET','/api/vouchers/:id',({params})=>voucherDetails(db,params.id),{accountant:true});
  route('POST','/api/vouchers/:id/allocations',({params,user,body})=>allocateVoucher(db,user.id,params.id,body),{accountant:true});
  route('GET','/api/parties/:id/outstanding',({params,query})=>outstandingDocuments(db,Number(params.id),query.account||'1201',query),{accountant:true});
  route('POST','/api/vouchers',({body,user})=>createVoucher(db,user.id,body),{accountant:true});
  route('GET','/api/parties/:id/ledger',({params})=>partyLedger(db,Number(params.id)),{accountant:true});
  route('GET','/api/accounts',()=>db.prepare('SELECT * FROM accounts ORDER BY code').all(),{accountant:true});
  route('GET','/api/journals',()=>db.prepare('SELECT e.*,l.account_code,a.name_ar account,l.debit,l.credit,x.party_id,p.name_ar party FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id JOIN accounts a ON a.code=l.account_code LEFT JOIN journal_party_links x ON x.line_id=l.id LEFT JOIN parties p ON p.id=x.party_id ORDER BY e.id DESC,l.id').all().map(l=>({...l,debit:l.debit/100,credit:l.credit/100})),{accountant:true});
  route('POST','/api/journals/:id/reverse',({params,user,body})=>reverseManualJournal(db,user.id,params.id,body),{accountant:true});
  route('POST','/api/journals',({body,user})=>postManualJournal(db,user.id,body),{accountant:true});
  route('GET','/api/accounting/lock',()=>db.prepare('SELECT * FROM accounting_locks WHERE id=1').get()||null,{owner:true});
  route('POST','/api/accounting/lock',({body,user})=>{const date=validDate(body.closed_through),old=db.prepare('SELECT closed_through FROM accounting_locks WHERE id=1').get();need(!old||date>old.closed_through,'الإقفال يتقدم فقط ولا يعيد فتح الفترات');db.prepare('INSERT INTO accounting_locks(id,closed_through,actor_id) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET closed_through=excluded.closed_through,actor_id=excluded.actor_id,created_at=CURRENT_TIMESTAMP').run(date,user.id);return{ok:true};},{owner:true});
  route('POST','/api/items',({body,user})=>saveItem(db,body,null,user.id,getSetting(db,'company').activity||'trade'));
  route('PUT','/api/items/:id',({params,body,user})=>saveItem(db,body,Number(params.id),user.id,getSetting(db,'company').activity||'trade'));
  route('GET','/api/warehouses',()=>db.prepare('SELECT * FROM warehouses ORDER BY id').all());
  route('POST','/api/inventory/cost-corrections',({body,user})=>correctLegacyCost(db,user,body),{owner:true});
  route('GET','/api/inventory/valuation',()=>jobs.report('valuation'),{accountant:true});
  route('POST','/api/warehouses',({body})=>{const name=String(body.name||'').trim();need(name&&name.length<=100,'اسم المستودع مطلوب');return {id:db.prepare('INSERT INTO warehouses(name) VALUES(?)').run(name).lastInsertRowid};},{owner:true});
  route('PUT','/api/pos/:id/warehouse',({params,body})=>{need(db.prepare('SELECT 1 FROM warehouses WHERE id=? AND active=1').get(body.warehouse_id),'اختر مستودعًا فعالًا');need(db.prepare('SELECT 1 FROM pos_points WHERE id=?').get(params.id),'نقطة البيع غير موجودة');db.prepare('UPDATE pos_points SET warehouse_id=? WHERE id=?').run(body.warehouse_id,params.id);return {ok:true};},{owner:true});
  route('GET','/api/inventory/balances',({query})=>db.prepare('SELECT i.id item_id,i.name_ar,i.base_unit,i.reorder_micro,w.id warehouse_id,w.name warehouse,COALESCE(m.qty_micro,0) qty_micro FROM items i CROSS JOIN warehouses w LEFT JOIN stock_positions m ON m.item_id=i.id AND m.warehouse_id=w.id WHERE i.track_stock=1 AND (? IS NULL OR i.id=?) ORDER BY i.name_ar,w.id').all(query.item_id?Number(query.item_id):null,query.item_id?Number(query.item_id):null).map(r=>({...r,qty:r.qty_micro/1000000,reorder_qty:r.reorder_micro/1000000})));
  route('GET','/api/inventory/movements',({query})=>{need(Number.isSafeInteger(Number(query.item_id))&&Number(query.item_id)>0,'اختر صنفًا');return db.prepare('SELECT m.*,w.name warehouse,i.number invoice_number FROM stock_movements m JOIN warehouses w ON w.id=m.warehouse_id LEFT JOIN invoices i ON i.id=m.invoice_id WHERE m.item_id=? ORDER BY m.id DESC').all(Number(query.item_id)).map(r=>({...r,qty:r.delta_micro/1000000}));});
  route('POST','/api/inventory/movements',({body,user})=>recordStock(db,body,user.id));
  route('GET','/api/inventory/traces',({query})=>traceList(db,query.item_id,query.warehouse_id,query),{accountant:true});
  route('GET','/api/pos/traces',({query,user})=>{
    const point=posPoint(db,user,query.pos_id);
    if (user.role==='staff') need(db.prepare('SELECT 1 FROM items WHERE id=? AND activity=?').get(query.item_id,point.activity),'الصنف لا ينتمي إلى نشاط نقطة البيع');
    return traceList(db,query.item_id,point.warehouse_id,query,true);
  },{cashier:true});
  route('GET','/api/pos/catalog',({query,user})=>posCatalog(db,query,catalogPoint(db,user,query.pos_id).activity),{cashier:true});
  route('GET','/api/pos/catalog/barcode',({query,user})=>({item:posBarcode(db,query.code,catalogPoint(db,user,query.pos_id).activity)}),{cashier:true});
  route('GET','/api/pos/catalog/selection',({query,user})=>({rows:posSelection(db,query.keys,catalogPoint(db,user,query.pos_id).activity)}),{cashier:true});
  route('GET','/api/pos/shifts',({user})=>db.prepare('SELECT * FROM pos_shifts '+(user.role==='staff'?'WHERE user_id=? ':'')+'ORDER BY id DESC').all(...(user.role==='staff'?[user.id]:[])).map(s=>shiftSummary(db,s)),{cashier:true});
  route('POST','/api/pos/shifts',({body,user})=>openShift(db,user,body),{cashier:true});
  route('POST','/api/pos/shifts/:id/close',({params,body,user})=>closeShift(db,user,params.id,body),{cashier:true});
  route('POST','/api/pos/returns',({body,user})=>{const result=posReturn(db,user,complianceIssuanceInstance?{...body,deferIssue:true}:body);return complianceIssuanceInstance?complianceIssuanceInstance.issue(db,result.id).then(issued=>({...issued,replayed:result.replayed})):result;},{cashier:true,external:Boolean(complianceIssuanceInstance)});
  route('GET','/api/pos/shifts/page',({user,query})=>shiftList(db,user,query),{cashier:true});
  route('GET','/api/pos/control',()=>getSetting(db,'pos_control'),{cashier:true});
  route('GET','/api/stocktakes',()=>db.prepare('SELECT s.*,w.name warehouse FROM stocktakes s JOIN warehouses w ON w.id=s.warehouse_id ORDER BY s.id DESC').all());
  route('GET','/api/stocktakes/:id',({params})=>{const row=db.prepare('SELECT * FROM stocktakes WHERE id=?').get(params.id);need(row,'الجرد غير موجود');return{...row,lines:db.prepare('SELECT l.*,i.name_ar FROM stocktake_lines l JOIN items i ON i.id=l.item_id WHERE l.stocktake_id=?').all(row.id)};});
  route('GET','/api/pos/history/page',({user,query})=>posHistoryList(db,user,query),{cashier:true});
  route('GET','/api/pos/history',({user})=>db.prepare("SELECT id,number,total,type,document_code FROM invoices WHERE status='issued' "+(user.role==='staff'?'AND created_by=? AND pos_id IN (SELECT pos_id FROM pos_user_access WHERE user_id=?) ':'')+'ORDER BY id DESC').all(...(user.role==='staff'?[user.id,user.id]:[])),{cashier:true});
  route('POST','/api/stocktakes',({body,user})=>createStocktake(db,user,body));
  route('POST','/api/stocktakes/:id/approve',({params,user})=>approveStocktake(db,user,params.id),{owner:true});
  route('GET','/api/pos/customers',()=>db.prepare("SELECT id,name_ar FROM parties WHERE kind IN ('customer','both') ORDER BY name_ar").all(),{cashier:true});
  route('GET','/api/pos/points',({user})=>user.role==='staff'?db.prepare('SELECT p.* FROM pos_points p JOIN pos_user_access a ON a.pos_id=p.id WHERE a.user_id=? AND p.active=1 ORDER BY p.id').all(user.id):db.prepare('SELECT * FROM pos_points WHERE active=1 ORDER BY id').all(),{cashier:true});
  route('GET','/api/pos/pricing',({user})=>posPricing(db,user),{cashier:true});
  route('POST','/api/pos/sales',({user,body})=>{const id=createPosSale(db,user,complianceIssuanceInstance?{...body,deferIssue:true}:body);return complianceIssuanceInstance?complianceIssuanceInstance.issue(db,id):{id};},{cashier:true,external:Boolean(complianceIssuanceInstance)});

  // ---------- الفروع ونقاط البيع (بحدود الترخيص) ----------
  route('GET', '/api/pos', () => db.prepare('SELECT * FROM pos_points ORDER BY id').all());
  route('POST', '/api/pos', ({ body }) => {
    const L = lic(), n = db.prepare('SELECT COUNT(*) n FROM pos_points WHERE active=1').get().n;
    if (L.max_pos !== null && n >= L.max_pos) throw new HttpError(403, `بلغت الحد المرخّص من نقاط البيع (${L.max_pos}). رقّ الترخيص لإضافة نقاط.`);
    const prefix = String(body.prefix || '').toUpperCase();
    need(/^[A-Z0-9]{1,6}$/.test(prefix) && body.name, 'الاسم مطلوب والبادئة 1-6 أحرف إنجليزية أو أرقام');
    const activity=body.activity===undefined?companyActivity(db):validateActivity(body.activity);
    return { id: db.prepare('INSERT INTO pos_points(branch_id,name,prefix,activity) VALUES(1,?,?,?)').run(body.name,prefix,activity).lastInsertRowid };
  }, { owner: true });
  route('PUT', '/api/pos/:id', ({ params, body }) => {
    const point=db.prepare('SELECT id,active,activity FROM pos_points WHERE id=?').get(params.id);
    if (!point) throw new HttpError(404,'نقطة البيع غير موجودة');
    const activity=body.activity===undefined?point.activity:validateActivity(body.activity);
    const active=body.active===undefined?point.active:Number(Boolean(body.active));
    if (activity!==point.activity && db.prepare('SELECT 1 FROM pos_shifts WHERE pos_id=? AND closed_at IS NULL').get(point.id)) {
      throw new HttpError(409,'أغلق وردية نقطة البيع قبل تغيير نشاطها');
    }
    if (active && !point.active) {
      const L = lic();
      if (L.max_pos !== null && db.prepare('SELECT COUNT(*) n FROM pos_points WHERE active=1').get().n >= L.max_pos) throw new HttpError(403, `بلغت الحد المرخّص من نقاط البيع (${L.max_pos})`);
    }
    db.prepare('UPDATE pos_points SET active=?,activity=? WHERE id=?').run(active,activity,point.id);
    return {ok:true};
  },{owner:true});

  // ---------- المستخدمون ----------
  route('GET', '/api/users', () => db.prepare('SELECT id,username,role,active,pos_discount_limit,pos_wholesale,pos_manual_price,pos_manual_price_cap,allowed_price_levels FROM users WHERE active=1').all().map(u=>({...u,allowed_price_levels:(()=>{try{return JSON.parse(u.allowed_price_levels||'[]');}catch{return [];}})(),pos_ids:db.prepare('SELECT pos_id FROM pos_user_access WHERE user_id=? ORDER BY pos_id').all(u.id).map(a=>a.pos_id)})), { owner: true });
  route('POST', '/api/users', ({ body }) => {
    // User accounts are independent of POS licensing.

    need(body.username && String(body.password || '').length >= 8 && ['owner', 'accountant', 'staff'].includes(body.role), 'بيانات المستخدم غير مكتملة');
    return tx(db,()=>{
      const point=body.role==='staff'?(body.pos_id?db.prepare('SELECT id FROM pos_points WHERE id=? AND active=1').get(body.pos_id):db.prepare('SELECT id FROM pos_points WHERE active=1 ORDER BY id LIMIT 1').get()):null;
      if(body.role==='staff')need(point,'اختر نقطة بيع مفعلة للعامل');
      const id=db.prepare('INSERT INTO users(username,pass,role) VALUES(?,?,?)').run(body.username,hashPass(body.password),body.role).lastInsertRowid;
      if(point)db.prepare('INSERT INTO pos_user_access(user_id,pos_id) VALUES(?,?)').run(id,point.id);return {id};
    });
  }, { owner: true });

  function managedUser(id) {
    const account = db.prepare('SELECT id,username,role FROM users WHERE id=? AND active=1').get(id);
    if (!account) throw new HttpError(404, 'المستخدم غير موجود');
    if (account.role === 'owner') throw new HttpError(403, 'حساب المالك محمي');
    return account;
  }

  route('PUT', '/api/users/:id', ({params,body,user}) => tx(db,()=>{
    const account = managedUser(params.id);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = body.password ?? '';
    need(username && typeof password === 'string' && (!password || password.length >= 8), 'أدخل اسم المستخدم وكلمة مرور من 8 أحرف على الأقل عند تغييرها');
    if (db.prepare('SELECT 1 FROM users WHERE username=? AND id<>?').get(username,account.id)) {
      throw new HttpError(409, 'اسم المستخدم مستخدم بالفعل');
    }
    db.prepare('UPDATE users SET username=? WHERE id=?').run(username,account.id);
    if (password) {
      db.prepare('UPDATE users SET pass=? WHERE id=?').run(hashPass(password),account.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(account.id);
    }
    appendAudit(db,{actor:user.id,event:'user.updated',entity_type:'user',entity_id:account.id,details:{username,password_changed:Boolean(password)}});
    return {ok:true};
  }), { owner: true });

  route('DELETE', '/api/users/:id', ({params,user}) => tx(db,()=>{
    const account = managedUser(params.id);
    if (db.prepare('SELECT 1 FROM pos_shifts WHERE user_id=? AND closed_at IS NULL').get(account.id)) {
      throw new HttpError(409, 'أغلق وردية المستخدم المفتوحة قبل حذف الحساب');
    }
    db.prepare('UPDATE users SET active=0 WHERE id=?').run(account.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(account.id);
    appendAudit(db,{actor:user.id,event:'user.deleted',entity_type:'user',entity_id:account.id,details:{username:account.username}});
    return {ok:true};
  }), { owner: true });

  route('PUT','/api/users/:id/pos-access',({params,body})=>tx(db,()=>{
    need(db.prepare("SELECT 1 FROM users WHERE id=? AND role='staff' AND active=1").get(params.id),'اختر مستخدم نقطة بيع');
    need(Array.isArray(body.pos_ids)&&body.pos_ids.length>0,'اختر نقطة بيع واحدة على الأقل');
    const ids=[...new Set(body.pos_ids.map(Number))];for(const id of ids)need(Number.isSafeInteger(id)&&db.prepare('SELECT 1 FROM pos_points WHERE id=? AND active=1').get(id),'نقطة بيع غير صالحة');
    db.prepare('DELETE FROM pos_user_access WHERE user_id=?').run(params.id);for(const id of ids)db.prepare('INSERT INTO pos_user_access VALUES(?,?)').run(params.id,id);return {ok:true};
  }),{owner:true});

  route('PUT','/api/users/:id/pos-pricing',({params,body})=>{
    const limit=Number(scaledInteger(body.discount_limit,2,'حد الخصم'));
    need(limit<=10000&&typeof body.wholesale==='boolean','أدخل حد خصم من 0 إلى 100% وحدد صلاحية سعر الجملة');
    const existing=db.prepare("SELECT pos_manual_price,pos_manual_price_cap FROM users WHERE id=? AND role='staff' AND active=1").get(params.id);
    need(existing,'اختر مستخدم نقطة بيع');
    const manualProvided=Object.hasOwn(body,'manual_price');
    if(manualProvided)need(typeof body.manual_price==='boolean','حدد تفويض السعر اليدوي بشكل صريح');
    const manual=manualProvided?body.manual_price:Boolean(existing.pos_manual_price);
    const capProvided=Object.hasOwn(body,'manual_price_cap');
    const cap=manual?(capProvided?Number(scaledInteger(body.manual_price_cap,2,'سقف السعر اليدوي')):Number(existing.pos_manual_price_cap||0)):0;
    need(Number.isSafeInteger(cap)&&cap>=0,'أدخل سقف سعر يدوي صالحًا للخدمة');
    const allowedProvided=Object.hasOwn(body,'allowed_price_levels');
    const allowed=allowedProvided?body.allowed_price_levels:[];
    need(Array.isArray(allowed),'قائمة المستويات المسموح بها يجب أن تكون مصفوفة');
    const cleanAllowed=[...new Set(allowed.map(x=>String(x).trim()).filter(Boolean))];
    for(const code of cleanAllowed)need(db.prepare('SELECT 1 FROM price_levels WHERE code=? AND active=1').get(code),'مستوى سعري غير صالح في قائمة المسموح');
    const updated=db.prepare("UPDATE users SET pos_discount_limit=?,pos_wholesale=?,pos_manual_price=?,pos_manual_price_cap=?,allowed_price_levels=? WHERE id=? AND role='staff'")
      .run(limit,Number(body.wholesale),Number(manual),cap,JSON.stringify(cleanAllowed),params.id);
    need(updated.changes,'اختر مستخدم نقطة بيع');
    return {ok:true};
  },{owner:true});

  // ---------- الفواتير ----------
  route('GET', '/api/invoices', () => db.prepare(`SELECT i.id,i.number,i.type,i.document_code,i.invoice_kind,i.environment,i.status,i.issue_date,i.total,p.name_ar party FROM invoices i
    LEFT JOIN parties p ON p.id=i.party_id ORDER BY i.id DESC`).all().map(r => ({ ...r, total: fromCents(r.total) })));
  route('POST', '/api/invoices', ({ body, user }) => {
    if(complianceIssuanceInstance&&!body.draft){
      const request=createIdempotentIssueRequest(db,user.id,'invoice',body.request_id,body,()=>createInvoice(db,user.id,{...body,draft:true}));
      return complianceIssuanceInstance.issue(db,request.id).then(result=>({...result,replayed:request.replayed||result.replayed}));
    }
    return {id:createInvoice(db,user.id,body)};
  },{external:Boolean(complianceIssuanceInstance)});
  route('GET', '/api/invoices/:id', ({ params,user }) => { const i = getInvoice(db, params.id); need(i, 'غير موجودة'); if(user.role==='staff'&&Number(i.created_by)!==user.id)throw new HttpError(403,'يمكنك عرض مبيعاتك فقط');return i; },{cashier:true});
  route('POST', '/api/invoices/:id/issue', ({ params }) => complianceIssuanceInstance?complianceIssuanceInstance.issue(db,Number(params.id)):{id:issueInvoice(db,Number(params.id))},{external:Boolean(complianceIssuanceInstance)});
  route('POST', '/api/invoices/:id/credit-note', ({ params, body, user }) => {
    if(complianceIssuanceInstance){
      const requestId = body.request_id || crypto.randomUUID();
      const request=createIdempotentIssueRequest(db,user.id,'credit_note',requestId,{original_id:Number(params.id),...body},()=>createCreditNote(db,user.id,Number(params.id),{...body,deferIssue:true}));
      return complianceIssuanceInstance.issue(db,request.id).then(result=>({...result,replayed:request.replayed||result.replayed}));
    }
    return {id:createCreditNote(db,user.id,Number(params.id),body)};
  }, { accountant: true,external:Boolean(complianceIssuanceInstance) });
  route('GET', '/api/cost-centers', () => listCostCenters(db), { accountant: true });
  route('POST', '/api/cost-centers', ({ body, user }) => createCostCenter(db, body), { accountant: true });
  route('PUT', '/api/cost-centers/:id', ({ params, body }) => updateCostCenter(db, Number(params.id), body), { accountant: true });
  route('DELETE', '/api/cost-centers/:id', ({ params }) => deleteCostCenter(db, Number(params.id)), { owner: true });
  route('GET', '/api/price-levels', () => listPriceLevels(db), { accountant: true });
  route('POST', '/api/price-levels', ({ body }) => createPriceLevel(db, body), { accountant: true });
  route('PUT', '/api/price-levels/:id', ({ params, body }) => updatePriceLevel(db, Number(params.id), body), { accountant: true });
  route('DELETE', '/api/price-levels/:id', ({ params }) => deletePriceLevel(db, Number(params.id)), { owner: true });
  route('GET', '/api/items/:id/price-levels', ({ params }) => listItemPriceLevels(db, Number(params.id)), { accountant: true });
  route('POST', '/api/items/:id/price-levels', ({ params, body }) => setItemPriceLevel(db, Number(params.id), body), { accountant: true });
  route('GET', '/api/parties/:id/price-lists', ({ params }) => listPartyPriceLists(db, Number(params.id)), { accountant: true });
  route('POST', '/api/parties/:id/price-lists', ({ params, body }) => createPartyPriceList(db, Number(params.id), body), { accountant: true });
  route('DELETE', '/api/price-lists/:id', ({ params }) => deletePartyPriceList(db, Number(params.id)), { accountant: true });
  route('GET', '/api/invoices/:id/html', ({ params, query, user }) => { const i = getInvoice(db, params.id); need(i, 'غير موجودة');
    if(user.role==='staff'&&(Number(i.created_by)!==user.id||(query.profile&&query.profile!=='pos')))throw new HttpError(403,'يمكنك طباعة مبيعاتك بقالب نقطة البيع فقط');
    return new Raw(renderInvoice({ inv: i, company: i.company_snapshot || getSetting(db, 'company'), s: validatePrintSettings({}, getSetting(db, profileKey(query.profile || (user.role==='staff'?'pos':'accountant')))) })); },{cashier:true});
  route('POST', '/api/invoice-preview', ({ body }) => {
    const settings = validatePrintSettings(body.settings || {}, getSetting(db, profileKey(body.profile)));
    const company = { ...getSetting(db,'company'), ...validateCompany(body.company || {}) };
    if (!company.name_ar) company.name_ar = 'اسم المنشأة';
    return new Raw(renderInvoice({inv:sampleInvoice(company.activity),preview:true,company,s:settings}));
  }, { owner: true });


  route('GET','/api/compliance/status',async()=>{
    const company=getSetting(db,'company');
    const issuer=issuerProfile();
    const stored=await storedCredentialState(issuer?.local_id);
    const issuerKey=await getIssuerKeyStatus(complianceSecretStore,issuer?.local_id);
    const csrPem=db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
    const csrFingerprint=db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get()?.value;
    const counts=db.prepare(`SELECT
      SUM(CASE WHEN operation='clearance' AND state='accepted' THEN 1 ELSE 0 END) cleared,
      SUM(CASE WHEN operation='reporting' AND state='accepted' THEN 1 ELSE 0 END) reported,
      SUM(CASE WHEN state IN ('ready','retry','sending') THEN 1 ELSE 0 END) pending,
      SUM(CASE WHEN state='rejected' THEN 1 ELSE 0 END) rejected,
      SUM(CASE WHEN state='blocked' THEN 1 ELSE 0 END) blocked
      FROM regulatory_queue`).get();
    return {
      mode:getSetting(db,'compliance').mode,
      seller_errors:validateIdentity(company),
      company:{name_ar:company.name_ar,vat_number:company.vat_number,business_activity:savedBusinessActivity(company)},
      ...jobs.auditStatus(db),
      production_diagnostics_available:productionDiagnosticsAvailable(),
      production_ready:false,
      operations:operatingStatus ? await operatingStatus(issuerKey).catch(() => null) : null,
      official_sdk_validated:false,
      issuer_configured:Boolean(issuer?.company_vat_matches&&issuer.registration_status==='registered'&&stored.issuer_matches&&stored.has_certificate&&stored.has_private_key),
      issuer_status:issuer?(issuer.registration_status==='registered'?'registered':'local_profile_unregistered'):'unconfigured',
      restart_required:getSetting(db,'compliance').mode!=='development'&&!complianceIssuanceInstance,
      issuer_profile:issuer,
      certificate_configured:stored.issuer_matches&&stored.has_certificate,
      key_configured:stored.issuer_matches&&stored.has_private_key,
      issuer_key:issuerKey,
      certificate_migration_required:legacyComplianceCredentialsExist(),
      credential:stored.revoked?{...credentialStatus(),state:'revoked',message:'الشهادة موقوفة محلياً'}:credentialStatus(
        stored.issuer_matches&&stored.certificate_fingerprint?{environment:getSetting(db,'compliance').mode,issuerId:issuer.local_id,fingerprint:stored.certificate_fingerprint}:null,stored.certificate_expires_at),
      issuance_flow_configured:Boolean(complianceIssuanceInstance),
      counts:{cleared:counts.cleared||0,reported:counts.reported||0,pending:counts.pending||0,rejected:counts.rejected||0,blocked:counts.blocked||0},
      reporting_ready:db.prepare("SELECT COUNT(*) n FROM regulatory_queue WHERE operation='reporting' AND state='ready'").get().n,
      retries:db.prepare("SELECT COUNT(*) n FROM regulatory_queue WHERE state='retry'").get().n,
      uncertain:db.prepare("SELECT COUNT(*) n FROM regulatory_queue WHERE state='sending'").get().n,
      blocked:counts.blocked||0,
      acceptance:await acceptanceForCurrentIssuer(),
      csr_generated:Boolean(csrPem),
      csr_regeneration_required:!hasIssuedCertificate(issuer, stored) && csrNeedsRegeneration(csrPem, savedBusinessActivity(company)),
      csr_pem:csrPem||null,
      csr_fingerprint:csrFingerprint||null,
      remaining:['تسجيل هوية EGS الرسمية والتحقق من قواعد الهيئة','إنشاء CSR وتهيئة الشهادة عبر مسار آمن','تشغيل اختبارات القبول الستة عشر وإرفاق أدلتها','اعتماد متطلبات الهيئة قبل تفعيل أي بيئة خارج التطوير'],
    };
  },{owner:true});
  route('GET','/api/compliance/acceptance',acceptanceForCurrentIssuer,{owner:true});
  route('GET','/api/compliance/lists/:kind',({params,query})=>complianceList(db,params.kind,query),{owner:true});
  route('GET','/api/compliance/audit',()=>db.prepare('SELECT id,actor_id,event,entity_type,entity_id,hash,created_at FROM audit_events ORDER BY id DESC').all(),{owner:true});
  route('GET','/api/invoices/:id/xml',({params})=>{const d=db.prepare("SELECT d.content FROM invoice_documents d JOIN invoices i ON i.id=d.invoice_id WHERE d.invoice_id=? AND i.status='issued' AND d.kind IN ('signed_xml','cleared_xml') ORDER BY CASE d.kind WHEN 'cleared_xml' THEN 0 ELSE 1 END LIMIT 1").get(params.id);need(d,'لا يوجد XML نهائي مؤرشف لهذا المستند');return {content:d.content};},{accountant:true});
  route('POST','/api/invoices/:id/debit-note',({params,user,body})=>{
    if(complianceIssuanceInstance){
      const requestId = body.request_id || crypto.randomUUID();
      const request=createIdempotentIssueRequest(db,user.id,'debit_note',requestId,{original_id:Number(params.id),...body},()=>createDebitNote(db,user.id,Number(params.id),{...body,deferIssue:true}));
      return complianceIssuanceInstance.issue(db,request.id).then(result=>({...result,replayed:request.replayed||result.replayed}));
    }
    return {id:createDebitNote(db,user.id,Number(params.id),body)};
  },{accountant:true,external:Boolean(complianceIssuanceInstance)});
  route('POST','/api/compliance/reporting/run',async({body})=>{if(!complianceIssuanceInstance)throw new HttpError(503,'مسار الامتثال غير مهيأ');return {results:await complianceIssuanceInstance.reportReady(db,{limit:body.limit??20})};},{owner:true,external:true});
  route('POST','/api/compliance/queue/run',async({body})=>{if(!complianceIssuanceInstance)throw new HttpError(503,'مسار الامتثال غير مهيأ');return complianceIssuanceInstance.processQueue(db,{limit:body.limit??20});},{owner:true,external:true});
  route('POST','/api/compliance/queue/:id/retry',({params})=>{
    if(!complianceIssuanceInstance)throw new HttpError(503,'مسار الامتثال غير مهيأ');
    const updated=tx(db,()=>{
      const queue=db.prepare('SELECT state,last_error FROM regulatory_queue WHERE invoice_id=?').get(params.id);
      if(!queue)throw new HttpError(404,'طلب الامتثال غير موجود');
      if(queue.state!=='blocked'||!queue.last_error.startsWith('auth:'))throw new HttpError(409,'لا يمكن إعادة المحاولة تلقائيًا لهذه الحالة؛ راجع سبب الإيقاف أولًا');
      db.prepare("UPDATE regulatory_queue SET state='retry',next_attempt_at=NULL,last_error='',updated_at=? WHERE invoice_id=? AND state='blocked'").run(new Date().toISOString(),params.id);
      return true;
    });
    return {id:Number(params.id),state:updated?'retry':'blocked',message:'أعيد الطلب نفسه إلى الطابور دون إنشاء فاتورة أو قيد جديد'};
  },{owner:true,external:true});
  function savedClearanceResponse(id){
    const saved=db.prepare('SELECT xml,xml_sha256,received_at FROM clearance_response_archive WHERE invoice_id=? ORDER BY rowid DESC LIMIT 1').get(id);
    if(!saved)return null;
    if(crypto.createHash('sha256').update(saved.xml,'utf8').digest('base64')!==saved.xml_sha256)throw new HttpError(409,'تعذر التحقق من سلامة رد الهيئة المحفوظ');
    return saved;
  }
  route('GET','/api/compliance/queue/:id/cleared-xml',({params})=>{
    const document=db.prepare("SELECT d.content,d.sha256 FROM invoice_documents d JOIN invoices i ON i.id=d.invoice_id WHERE d.invoice_id=? AND d.kind='cleared_xml' AND i.status='issued'").get(params.id);
    if(!document)throw new HttpError(404,'ملف التخليص المعتمد غير محفوظ');
    if(crypto.createHash('sha256').update(document.content,'utf8').digest('base64')!==document.sha256)throw new HttpError(409,'تعذر التحقق من سلامة ملف التخليص');
    return new Raw(document.content,'application/xml; charset=utf-8',{'Content-Disposition':'attachment; filename="cleared-invoice-'+Number(params.id)+'.xml"'});
  },{owner:true});
  route('GET','/api/compliance/queue/:id/clearance-details',({params})=>{
    const invoice=db.prepare("SELECT i.id,i.number,i.uuid,i.hash AS invoiceHash,i.environment,q.state,q.updated_at FROM invoices i JOIN regulatory_queue q ON q.invoice_id=i.id WHERE i.id=? AND q.operation='clearance'").get(params.id);
    if(!invoice)throw new HttpError(404,'طلب التخليص غير موجود');
    return new Raw(JSON.stringify(invoice,null,2),'application/json; charset=utf-8',{'Content-Disposition':'attachment; filename="clearance-details-'+invoice.id+'.json"'});
  },{owner:true});
  route('POST','/api/compliance/queue/:id/reconcile-clearance',async({params,body,user})=>{
    const id=Number(params.id);
    const saved=body.useSaved===true&&body.outcome==='cleared'?savedClearanceResponse(id):null;
    if(body.useSaved===true&&!saved)throw new HttpError(404,'رد التخليص غير محفوظ');
    const reference=saved?'saved-clearance-response '+saved.received_at:typeof body.reference==='string'?body.reference.trim():'';
    if(!Number.isSafeInteger(id)||id<1||!reference||reference.length>160)throw new HttpError(400,'مرجع تسوية الهيئة مطلوب');
    if(body.outcome==='cleared'){
      const clearedXml=saved?.xml ?? body.clearedXml;
      if(typeof clearedXml!=='string'||!clearedXml.trim()||/<!DOCTYPE|<!ENTITY/i.test(clearedXml))throw new HttpError(400,'أرفق XML المعتمد من الهيئة');
      if(!complianceIssuanceInstance?.reconcileClearance)throw new HttpError(503,'مسار تخليص الهيئة غير مهيأ');
      return complianceIssuanceInstance.reconcileClearance(db,id,{clearedXml,reference,userId:user.id});
    }
    if(body.outcome!=='not_received'||body.confirm!==true)throw new HttpError(400,'أكد نتيجة مطابقة الهيئة');
    return tx(db,()=>{
      const now=new Date().toISOString();
      const updated=db.prepare("UPDATE regulatory_queue SET state='retry',next_attempt_at=NULL,last_error='',updated_at=? WHERE invoice_id=? AND operation='clearance' AND state='blocked' AND last_error LIKE 'transport:%' AND EXISTS (SELECT 1 FROM invoices WHERE id=? AND status='draft')").run(now,id,id);
      if(!updated.changes)throw new HttpError(409,'لا يوجد طلب تخليص معلق للتسوية');
      appendAudit(db,{actor:user.id,event:'compliance.clearance_reconciled',entity_type:'invoice',entity_id:id,details:{outcome:body.outcome,reference}});
      return {id,state:'retry'};
    });
  },{owner:true,external:true});
  route('GET','/api/compliance/queue',()=>db.prepare("SELECT q.*,q.state regulatory_state,i.status accounting_status,i.number,i.invoice_kind,i.environment, EXISTS(SELECT 1 FROM invoice_documents d WHERE d.invoice_id=i.id AND d.kind='cleared_xml') has_cleared_xml, EXISTS(SELECT 1 FROM clearance_response_archive a WHERE a.invoice_id=i.id) has_clearance_response FROM regulatory_queue q JOIN invoices i ON i.id=q.invoice_id ORDER BY i.id DESC").all(),{owner:true});
  route('GET','/api/compliance/attempts',({query})=>complianceList(db,'attempts',query),{owner:true});
  // ---------- ZATCA Phase 2 signing ----------
  route('PUT','/api/compliance/issuer',({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة هوية وحدة الإصدار للمالك فقط');
    const name=typeof body.name==='string'?body.name.trim():'';
    const scope=body.scope;
    if(!name||name.length>100)throw new HttpError(400,'اسم وحدة الإصدار المحلي مطلوب وبحد أقصى 100 حرف');
    if(!['central_server','independent_branch'].includes(scope))throw new HttpError(400,'نطاق وحدة الإصدار المحلية غير صالح');
    const company=getSetting(db,'company');
    if(!/^3\d{13}3$/.test(company.vat_number||''))throw new HttpError(409,'أدخل الرقم الضريبي الصحيح للمنشأة قبل إنشاء ملف وحدة الإصدار');
    const current=issuerProfile();
    if(current){
      if(current.scope!==scope)throw new HttpError(409,'لا يمكن تغيير نطاق ملف الوحدة؛ أنشئ تثبيتاً محلياً مستقلاً للنطاق الجديد');
      if(current.company_vat_number!==company.vat_number&&(complianceSecretStore?.has()||legacyComplianceCredentialsExist()))throw new HttpError(409,'لا يمكن تغيير ربط الوحدة بمنشأة أخرى بعد حفظ بيانات اعتماد؛ راجع الشهادة قبل المتابعة');
      if(current.name!==name||current.company_vat_number!==company.vat_number){
        const updated={...current,name,company_vat_number:company.vat_number,company_vat_matches:true,updated_at:new Date().toISOString()};
        tx(db,()=>{
          db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({
            local_id:updated.local_id,name:updated.name,scope:updated.scope,company_vat_number:updated.company_vat_number,
            registration_status:updated.registration_status,official_identifier:updated.official_identifier,created_at:updated.created_at,updated_at:updated.updated_at,
          }));
          appendAudit(db,{actor:user.id,event:'compliance.issuer_profile_renamed',entity_type:'issuer_profile',entity_id:updated.local_id,details:{name:updated.name}});
        });
        return {created:false,profile:issuerProfile()};
      }
      return {created:false,profile:current};
    }
    if(complianceSecretStore?.has())throw new HttpError(409,'يوجد مخزن أسرار سابق غير مرتبط بهوية وحدة إصدار؛ لا يمكن ربطه تلقائياً');
    const now=new Date().toISOString();
    const profile={local_id:crypto.randomUUID(),name,scope,company_vat_number:company.vat_number,registration_status:'not_registered',official_identifier:null,created_at:now,updated_at:now};
    tx(db,()=>{
      db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?)").run(JSON.stringify(profile));
      appendAudit(db,{actor:user.id,event:'compliance.issuer_profile_created',entity_type:'issuer_profile',entity_id:profile.local_id,details:{scope:profile.scope,company_vat_number:profile.company_vat_number}});
    });
    return {created:true,profile:issuerProfile()};
  },{owner:true});
  route('GET','/api/compliance/issuer/key',async()=>{
    const profile=issuerProfile();
    return getIssuerKeyStatus(complianceSecretStore,profile?.local_id);
  },{owner:true});
  async function generateIssuerKey(user) {
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي قبل توليد المفتاح');
    if(!profile.company_vat_matches)throw new HttpError(409,'الرقم الضريبي لا يطابق ملف وحدة الإصدار؛ لم يُنشأ مفتاح');
    if(legacyComplianceCredentialsExist())throw new HttpError(409,'رحّل بيانات الاعتماد القديمة أو عالجها قبل توليد مفتاح جديد');
    if(!complianceSecretStore)throw new HttpError(503,'مخزن DPAPI غير متاح على هذا الخادم؛ لم يُنشأ المفتاح');
    let result;
    try {
      result=await generateAndStoreIssuerKey(complianceSecretStore,profile.local_id,onboardingEnvironment());
    } catch(error) {
      if(error instanceof IssuerKeyConflict)throw new HttpError(409,error.message);
      throw error;
    }
    appendAudit(db,{actor:user.id,event:'compliance.issuer_key_generated',entity_type:'issuer_key',entity_id:profile.local_id,details:{fingerprint:result.fingerprint,algorithm:result.algorithm}});
    return result;
  }
  route('POST','/api/compliance/issuer/key/generate',({user})=>onboardingExclusive(async()=>({
    generated:true,...await generateIssuerKey(user),
  }),{allowDevelopment:true}),{owner:true,external:true});
  route('GET','/api/compliance/certificate',async()=>{
    const profile=issuerProfile(),stored=await storedCredentialState(profile?.local_id);
    const configured=stored.issuer_matches&&stored.has_certificate;
    return {configured,has_certificate:configured,migration_required:legacyComplianceCredentialsExist(),revoked:stored.revoked,revocation_type:stored.revocation_type,revoked_at:stored.revoked_at};
  },{owner:true});
  route('PUT','/api/compliance/certificate',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للاللمك');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي قبل حفظ بيانات اعتمادها');
    if(!profile.company_vat_matches)throw new HttpError(409,'الرقم الضريبي الحالي لا يطابق هوية وحدة الإصدار؛ أوقف التهيئة وراجع بيانات المنشأة');
    const pem=String(body.certificate_pem||'');
    if(!pem.startsWith('-----BEGIN CERTIFICATE-----')||!pem.includes('-----END CERTIFICATE-----'))throw new HttpError(400,'الشهادة غير صالحة');
    let certificate;
    try{certificate=loadEcdsaCertificate(pem);}catch{throw new HttpError(400,'تعذر تحليل شهادة ECDSA؛ لم تُحفظ');}
    if(!complianceSecretStore)throw new HttpError(503,'مخزن أسرار Windows DPAPI غير مهيأ؛ لم تُحفظ بيانات الاعتماد');
    if(Object.hasOwn(body,'private_key_pem'))throw new HttpError(400,'لا ترسل المفتاح الخاص؛ يبقى داخل مخزن DPAPI');
    if(!complianceSecretStore.has())throw new HttpError(409,'ولّد مفتاح الوحدة داخل مخزن DPAPI قبل تثبيت الشهادة');
    const stored=await complianceSecretStore.load();
    if(stored.issuer_id!==profile.local_id)throw new HttpError(409,'مخزن المفتاح لا يطابق هوية هذه الوحدة');
    // Support both KSP-backed keys (key_id) and exportable keys (private_key_pem)
    if(stored.key_id){
      // KSP-backed key - verify certificate matches KSP key
      const { getPublicKeySpki } = await import('./zatca/windows-ksp.js');
      const pubKeySpki = await getPublicKeySpki(stored.key_id);
      const privatePublic = Buffer.from(pubKeySpki, 'base64');
      const certificatePublic = certificate.publicKey.export({format:'der',type:'spki'});
      if(!privatePublic.equals(certificatePublic))throw new HttpError(400,'Cert mismatch');
      if(stored.certificate_pem&&stored.certificate_pem!==pem)throw new HttpError(409,'Cert exists');
    } else if (typeof stored.private_key_pem === 'string' && stored.private_key_pem) {
      if(stored.certificate_pem&&stored.certificate_pem!==pem)throw new HttpError(409,'Cert exists');
      const privatePublic=crypto.createPublicKey(loadEcdsaPrivateKey(stored.private_key_pem).nodeKey).export({format:'der',type:'spki'});
      const certificatePublic=certificate.publicKey.export({format:'der',type:'spki'});
      if(!privatePublic.equals(certificatePublic))throw new HttpError(400,'Cert mismatch');
    } else {
      throw new HttpError(409,'No key material');
    }
    await complianceSecretStore.save({...stored,certificate_pem:pem});
    return {ok:true,configured:true};
  },{allowDevelopment:true}),{owner:true,external:true});
  route('POST','/api/compliance/certificate/migrate',()=>onboardingExclusive(async()=>{
    if(!complianceSecretStore)throw new HttpError(503,'مخزن أسرار Windows DPAPI غير مهيأ؛ لم تُنقل بيانات الاعتماد القديمة');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي قبل ترحيل بيانات اعتمادها');
    if(!profile.company_vat_matches)throw new HttpError(409,'الرقم الضريبي الحالي لا يطابق هوية وحدة الإصدار؛ لم تُنقل البيانات');
    const settings=getSetting(db,'compliance'),credentials=legacyComplianceCredentials();
    if(!credentials.certificatePem&&!credentials.privateKeyPem)return {migrated:false,configured:(await storedCredentialState(profile.local_id)).has_certificate};
    if(!credentials.certificatePem||!credentials.privateKeyPem)throw new HttpError(409,'بيانات الاعتماد القديمة غير مكتملة؛ لا يمكن نقلها بأمان');
    const migratedCredentials={issuer_id:profile.local_id,certificate_pem:credentials.certificatePem,private_key_pem:credentials.privateKeyPem};
    if(complianceSecretStore.has()){
      const current=await complianceSecretStore.load();
      if(current.certificate_pem!==credentials.certificatePem||current.private_key_pem!==credentials.privateKeyPem||current.issuer_id&&current.issuer_id!==profile.local_id)throw new HttpError(409,'يحتوي مخزن DPAPI على بيانات أو هوية مختلفة؛ لم تُستبدل أي بيانات');
      if(current.issuer_id!==profile.local_id)await complianceSecretStore.save(migratedCredentials);
    }else await complianceSecretStore.save(migratedCredentials);
    tx(db,()=>setSetting(db,'compliance',{mode:settings.mode}));
    return {migrated:true,configured:true};
  },{allowDevelopment:true}),{owner:true,external:true});

  // Onboarding credentials remain in the issuer-bound DPAPI store.
  const fixedOnboardingEnvironment=['simulation','production','sandbox'].includes(releaseEnvironment)?releaseEnvironment:null;
  const onboardingEnvironment=()=>fixedOnboardingEnvironment||complianceValue('onboarding_environment')||'simulation';
  async function acceptanceForCurrentIssuer(){
    const profile=issuerProfile();
    const stored=profile&&complianceSecretStore?.has()?await complianceSecretStore.load():null;
    const credential=stored?.issuer_id===profile?.local_id ? stored?.compliance_credential : null;
    return complianceAcceptance({ db, credential, environment:onboardingEnvironment() });
  }
  const onboardingKey=path.resolve(dbFile);
  const onboardingBusy=()=>onboardingOperations.has(onboardingKey);
  async function onboardingExclusive(fn,{reinitialize=false,allowDevelopment=false}={}){
    if(!allowDevelopment&&releaseEnvironment==='development')throw new HttpError(409,'الربط متاح في بيئة المحاكاة أو الإنتاج أو مطوّرون (Sandbox)');
    if(onboardingBusy())throw new HttpError(409,'يوجد طلب ربط قيد التنفيذ');
    if(!reinitialize&&complianceValue('issuer_reset_pending'))throw new HttpError(409,'أكمل إعادة الربط المعلقة أولاً');
    onboardingOperations.add(onboardingKey);try{return await fn();}finally{onboardingOperations.delete(onboardingKey);}
  }
  const sandboxCertificateMismatch='أعادت Sandbox شهادة تشغيل بمفتاح عام مختلف عن مفتاح الوحدة. رفض المحترز حفظها.';
  async function matchesOnboardingKey(stored, certificate){
    // Support both KSP-backed keys (key_id) and exportable keys (private_key_pem)
    let pub;
    if (stored.key_id) {
      // Use KSP to get public key
      const { getPublicKeySpki } = await import('./zatca/windows-ksp.js');
      const pubKeySpki = await getPublicKeySpki(stored.key_id);
      pub = Buffer.from(pubKeySpki, 'base64');
    } else if (stored.private_key_pem) {
      const privateKey = loadEcdsaPrivateKey(stored.private_key_pem);
      pub = crypto.createPublicKey(privateKey.nodeKey).export({format:'der',type:'spki'});
    } else {
      throw new Error('No key material available for certificate matching');
    }
    return pub.equals(certificate.publicKey.export({format:'der',type:'spki'}));
  }
  async function saveNewOnboardingCredential(profile,stage,result,environment){
    try {
      return await saveOnboardingCredential(profile,stage,result,environment);
    } catch(error) {
      if(error instanceof HttpError)throw error;
      if (error instanceof OnboardingGatewayError && error.isExternalConflict) {
        try {
          return await handleUnknownOnboardingResult({
            profile, db, complianceSecretStore, releaseEnvironment, stage, environment,
            saveNewOnboardingCredential: saveOnboardingCredential,
          });
        } catch (recoveryError) {
          // Recovery failed, throw original error
        }
      }
      throw new OnboardingGatewayError('تعذر التحقق من الشهادة المستلمة أو حفظها محلياً. راجع حالة الوحدة في بوابة فاتورة قبل إعادة الطلب',502);
    }
  }
  async function assertProductionKey(stored, keyId = stored?.key_id) {
    if (!keyId) throw new HttpError(409, 'Production requires a non-exportable secp256k1 key');
    const { getKeyMetadata, isKeyExportable } = await import('./zatca/windows-ksp.js');
    let metadata;
    try {
      metadata = await getKeyMetadata(keyId);
      if (metadata.keyCurve === 'secp256k1' && !await isKeyExportable(keyId)) return;
    } catch { /* A provider failure prevents production use. */ }
    throw new HttpError(409, 'Unable to verify the production key curve and export policy');
  }
  async function saveOnboardingCredential(profile,stage,result,environment,renewal){
    const stored=await complianceSecretStore.load();
    if (environment === 'production') await assertProductionKey(stored,renewal ? stored.renewal_key_id : stored.key_id);
    if(stored.issuer_id!==profile.local_id)throw new HttpError(409,'هوية مخزن الاعتماد غير مطابقة');
    // ZATCA issues a distinct production requestID; the compliance requestID is
    // supplied as compliance_request_id to /production/csids.
    if(stage==='production'&&!renewal&&!stored.compliance_credential?.requestID)
      throw new HttpError(409,'معرف طلب الامتثال مفقود');
    let decoded;
    try {
      decoded = decodeZatcaCertificate(result.binarySecurityToken);
    } catch (error) {
      throw new HttpError(409, 'فشل فك ترميز الشهادة المستلمة: ' + error.message);
    }
    const pem = decoded.pem;
    const cert = decoded.certificate;
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    const now = Date.now();
    if (!(validFrom <= now && now < validTo)) throw new HttpError(409,'شهادة خارج فترة صلاحيتها');
    
    // For renewal, verify against the NEW renewal key and atomically replace private_key_pem
    let newStored;
    if (renewal) {
      // Support both KSP-backed renewal keys (renewal_key_id) and exportable keys (renewal_key_pem)
      let renewalPub;
      if (stored.renewal_key_id) {
        const { getPublicKeySpki } = await import('./zatca/windows-ksp.js');
        const pubKeySpki = await getPublicKeySpki(stored.renewal_key_id);
        renewalPub = Buffer.from(pubKeySpki, 'base64');
      } else if (stored.renewal_key_pem) {
        renewalPub = crypto.createPublicKey(loadEcdsaPrivateKey(stored.renewal_key_pem).nodeKey).export({format:'der',type:'spki'});
      } else {
        throw new HttpError(409, 'مفتاح التجديد غير موجود في المخزن');
      }
      if(!renewalPub.equals(cert.publicKey.export({format:'der',type:'spki'})))throw new HttpError(409,'شهادة التجديد لا تطابق مفتاح التجديد الجديد');
      
      // Atomic: replace private_key_pem with renewal_key and save certificate in single store.save()
      newStored = {
        ...stored,
        private_key_pem: stored.renewal_key_id ? undefined : stored.renewal_key_pem,
        key_id: stored.renewal_key_id ? stored.renewal_key_id : undefined,
        key_generated_at: stored.renewal_key_generated_at,
        key_provider: stored.renewal_key_provider,
        key_algorithm: stored.renewal_key_algorithm,
        key_curve: stored.renewal_key_curve,
        key_fingerprint: stored.renewal_key_fingerprint,
        public_key_pem: stored.renewal_public_key_pem,
        renewal_key_provider: undefined,
        renewal_key_algorithm: undefined,
        renewal_key_curve: undefined,
        renewal_key_fingerprint: undefined,
        renewal_public_key_pem: undefined,
        renewal_key_pem: undefined,
        renewal_key_id: undefined,
        renewal_key_generated_at: undefined,
        certificate_revoked: false,
        revocation_type: null,
        revoked_at: null,
        renewal: {...renewal, status: 'completed', completed_at: new Date().toISOString()},
        certificate_pem: pem,
        ['production_credential']: {binarySecurityToken: result.binarySecurityToken, secret: result.secret, requestID: result.requestID, environment}
      };
    } else {
      if(!await matchesOnboardingKey(stored,cert)){
        const message=environment==='sandbox' && stage==='production'
          ? sandboxCertificateMismatch : 'الشهادة المستلمة لا تطابق مفتاح الوحدة';
        throw new HttpError(409,message);
      }
      newStored = {
        ...stored,
        certificate_revoked: false,
        revocation_type: null,
        revoked_at: null,
        certificate_pem: pem,
        [stage+'_credential']: {binarySecurityToken: result.binarySecurityToken, secret: result.secret, requestID: result.requestID, environment}
      };
    }
    
    await complianceSecretStore.save(newStored);
    
    tx(db,()=>{
      db.prepare("INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run('csid_'+stage,JSON.stringify({csid:String(result.requestID),status:'active',requested_at:new Date().toISOString(),environment}));
      const updated={...profile,registration_status:'registered',official_identifier:String(result.requestID)};
      db.prepare("UPDATE compliance_state SET value=? WHERE key='issuer_profile'").run(JSON.stringify(updated));
    });
    return {ok:true,csid:{csid:String(result.requestID),status:'active',requested_at:new Date().toISOString(),environment}};
  }
  route('PUT','/api/compliance/onboarding/environment',({body})=>{
    if(!['simulation','production','sandbox'].includes(body.environment))throw new HttpError(400,'بيئة الربط غير صالحة');
    if(releaseEnvironment&&body.environment!==releaseEnvironment)throw new HttpError(409,'بيئة الربط لا تطابق مسار البيانات المحدد');
    if(onboardingBusy()||complianceValue('csid_compliance')||complianceValue('csr_pem'))throw new HttpError(409,'اختر البيئة قبل إنشاء CSR');
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('onboarding_environment',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(body.environment);
    return {environment:body.environment};
  },{owner:true});

  // Phase 3: Onboarding recovery status and resume endpoint
  route('GET','/api/compliance/onboarding/recovery',async()=>{
    const profile = issuerProfile();
    if (!profile) return { incomplete: false, message: 'لا يوجد ملف وحدة إصدار' };
    const detection = detectIncompleteOnboarding(db);
    if (!detection.incomplete) return { incomplete: false };
    return {
      incomplete: true,
      stage: detection.stage,
      environment: detection.environment,
      message: detection.message,
      can_resume: true,
    };
  },{owner:true});

  route('POST','/api/compliance/onboarding/resume',({user})=>onboardingExclusive(async()=>{
    if (user.role !== 'owner') throw new HttpError(403, 'استئناف التسجيل للمالك فقط');
    const profile = issuerProfile();
    if (!profile?.company_vat_matches) throw new HttpError(409, 'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if (!complianceSecretStore) throw new HttpError(503, 'مخزن DPAPI غير متاح');
    if (!complianceSecretStore.has()) throw new HttpError(409, 'لا توجد بيانات اعتماد محفوظة للاستئناف');

    const detection = detectIncompleteOnboarding(db);
    if (!detection.incomplete) {
      return { resumed: false, message: 'لا يوجد تسجيل غير مكتمل للاستئناف' };
    }

    try {
      const result = await resumeOnboarding({
        profile,
        db,
        complianceSecretStore,
        releaseEnvironment,
        saveNewOnboardingCredential,
      });
      if (!result.resumed) {
        return { resumed: false, message: 'لا يمكن استئناف التسجيل في هذه المرحلة' };
      }
      return { resumed: true, stage: result.stage, message: result.message };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, `فشل استئناف التسجيل: ${error.message}`);
    }
  }),{owner:true,external:true});

  // ---------- CSID Management (Task 08) ----------
  route('GET','/api/compliance/csid',async()=>{
    const profile=issuerProfile();
    if(!profile)return {compliance:null,production:null,certificate_configured:false,certificate_expires_at:null};
    const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
    const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
    const certStatus = await storedCredentialState(profile.local_id);
    const storedCreds = complianceSecretStore?.has()?await complianceSecretStore.load():null;
    const credential = storedCreds?.compliance_credential;
    const complianceCredRequestID = credential?.requestID;
    const environment = onboardingEnvironment();
    let samples = [];
    let checkAttempts = [];
    if (storedCreds?.issuer_id === profile.local_id && credential?.environment === environment && complianceCredRequestID) {
      const rawBatch = complianceValue(`compliance_batch_${complianceCredRequestID}_${environment}`);
      if (rawBatch) {
        try {
          const batch = JSON.parse(rawBatch);
          if (batch.environment === environment && batch.complianceRequestID === complianceCredRequestID && Array.isArray(batch.documents)) {
            samples = batch.documents.filter(doc => ['388:01','381:01','383:01','388:02','381:02','383:02'].includes(doc?.key) &&
              typeof doc.number === 'string' && doc.xml && doc.uuid && doc.invoiceHash).map(({key, number}) => ({key, number}));
            const records = db.prepare(`SELECT value FROM compliance_state WHERE key GLOB 'onboarding_check_attempt_*'
              AND json_valid(value) AND json_extract(value,'$.environment')=?
              AND json_extract(value,'$.issuerId')=? AND json_extract(value,'$.requestID')=? ORDER BY rowid DESC`)
              .all(environment, profile.local_id, complianceCredRequestID).map(row => JSON.parse(row.value));
            checkAttempts = batch.documents.map(doc => records.find(a => a.key === doc.key &&
              (!a.uuid || (a.uuid === doc.uuid && a.invoiceHash === doc.invoiceHash)))).filter(Boolean);
          }
        } catch { /* An unreadable batch cannot supply selectable samples. */ }
      }
    }
    const rawChecks = JSON.parse(complianceValue('onboarding_checks')||'{}');
    // Validate checks match current compliance credential requestID
    const checks = {};
    for (const [key, check] of Object.entries(rawChecks)) {
      checks[key] = {
        ...check,
        valid_for_current_credential: check.requestID === complianceCredRequestID
      };
    }
    return {
      environment,
      requiredKeys: currentComplianceDocumentKeys(),
      checks,
      samples,
      checkAttempts,
      compliance: complianceCsid ? (({csid,status,requested_at,environment})=>({csid,status,requested_at,environment}))(JSON.parse(complianceCsid)) : null,
      production: productionCsid ? (({csid,status,requested_at,environment})=>({csid,status,requested_at,environment}))(JSON.parse(productionCsid)) : null,
      certificate_configured: certStatus.has_certificate,
      certificate_revoked: certStatus.revoked,
      certificate_expires_at: certStatus.certificate_expires_at || null,
    };
  },{owner:true});

  function currentComplianceDocumentKeys() {
    try {
      const config=JSON.parse(complianceValue('csr_config')||'null');
      return getRequiredComplianceKeys(config?.invoiceType || '1100');
    } catch { return []; }
  }

  // Both onboarding entry points use the same context validation and certificate request.
  route('POST','/api/compliance/csid/compliance',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSID للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if(profile.registration_status==='registered')throw new HttpError(409,'الوحدة مسجلة بالفعل؛ لا يمكن طلب CSID الامتثال مجدداً');
    if(typeof body.otp!=='string'||!/^\d{6}$/.test(body.otp))throw new HttpError(400,'رمز الربط يجب أن يتكون من ستة أرقام');
    const csr=db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
    if(!csr)throw new HttpError(409,'أنشئ CSR قبل طلب شهادة الامتثال');
    const issuerKey=await getIssuerKeyStatus(complianceSecretStore,profile.local_id);
    if(issuerKey?.state!=='generated')throw new HttpError(409,'مفتاح وحدة الإصدار غير مهيأ');
    if(!profile.company_vat_matches||!complianceSecretStore)throw new HttpError(409,'بيانات الوحدة أو مخزن الاعتماد غير مهيأة');
    return onboardingExclusive(async()=>{
      if(complianceValue('csid_compliance'))throw new HttpError(409,'شهادة الامتثال موجودة بالفعل');
      const environment=await getOnboardingEnvironment(db,releaseEnvironment);
      const csrFingerprint=db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get()?.value||'';
      if(!csrFingerprint)throw new HttpError(409,'بصمة CSR غير متاحة؛ أعد التحقق من طلب CSR');
      otpMemoryStore.set(user.id,{code:body.otp,environment,entered_at:new Date().toISOString(),profileLocalId:profile.local_id,vat:profile.company_vat_number,csrFingerprint});
      return _requestComplianceCertificate({profile,user});
    });
  },{owner:true,external:true});

  route('POST','/api/compliance/csid/samples',async({user})=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSID للمالك فقط');
    const profile=issuerProfile();
    if(!profile?.company_vat_matches||!complianceSecretStore)throw new HttpError(409,'أكمل بيانات المنشأة ووحدة الإصدار');
    const company=getSetting(db,'company');
    const errors=validateIdentity(company);
    if(errors.length)throw new HttpError(400,errors.join('؛ '));
    return onboardingExclusive(async()=>{
      // Use shared function
      return generateComplianceSamples({
        profile,
        db,
        complianceSecretStore,
        releaseEnvironment,
        getSetting,
        validateIdentity
      });
    });
  },{owner:true,external:true});

  route('POST','/api/compliance/csid/check',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSID للمالك فقط');
    const profile=issuerProfile();
    if(!profile?.company_vat_matches||!complianceSecretStore)throw new HttpError(409,'وحدة الإصدار غير مهيأة');
    return onboardingExclusive(async()=>{
      // Use shared function
      return checkComplianceDocument({
        profile,
        xml: body.xml,
        key: body.key, // optional key for retry
        db,
        complianceSecretStore,
        releaseEnvironment
      });
    });
  },{owner:true,external:true});

  route('POST','/api/compliance/csid/production',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSID للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if(profile.registration_status !== 'registered')throw new HttpError(409,'يجب الحصول على CSID الامتثال أولاً');
    const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
    if(!complianceCsid)throw new HttpError(409,'CSID الامتثال غير موجود');

    return onboardingExclusive(async()=>{
      if(complianceValue('csid_production'))throw new HttpError(409,'شهادة التشغيل موجودة بالفعل');
      // Use shared function
      return requestProductionCsid({
        profile,
        db,
        complianceSecretStore,
        releaseEnvironment,
        saveNewOnboardingCredential
      });
    });
  },{owner:true,external:true});

  const lifecycleCredential=async()=>{
    const profile=issuerProfile();
    if(!profile||!complianceSecretStore?.has())throw new HttpError(409,'بيانات وحدة الإصدار غير مهيأة');
    const stored=await complianceSecretStore.load();
    if(stored.issuer_id!==profile.local_id)throw new HttpError(409,'مخزن الاعتماد لا يطابق الوحدة');
    return {profile,stored};
  };

  route('POST','/api/compliance/certificate/revoke',({body,user})=>onboardingExclusive(async()=>{
    if(body.revocation_type!==undefined&&body.revocation_type!=='local_revoked')throw new HttpError(409,'يتم الإلغاء الرسمي من بوابة فاتورة');
    const {profile,stored}=await lifecycleCredential();
    if(stored.certificate_revoked)return {ok:true,revocation_type:'local_revoked'};
    if(!stored.certificate_pem)throw new HttpError(409,'لا توجد شهادة لإيقافها');
    await complianceSecretStore.save({...stored,certificate_revoked:true,revocation_type:'local_revoked',revoked_at:new Date().toISOString()});
    appendAudit(db,{actor:user.id,event:'compliance.certificate_revoked',entity_type:'certificate',entity_id:profile.local_id,details:{revocation_type:'local_revoked'}});
    return {ok:true,revocation_type:'local_revoked'};
  }),{owner:true,external:true});

  route('POST','/api/compliance/issuer/reinitialize',({body,user})=>onboardingExclusive(async()=>{
    if(body.confirm!==true)throw new HttpError(400,'يلزم تأكيد إعادة تهيئة الاعتماد');
    await startupOnboardingRecovery;
    if(!complianceSecretStore)throw new HttpError(503,'مخزن اعتماد الوحدة غير متاح');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'ملف وحدة الإصدار غير موجود');
    const stored=complianceSecretStore.has()?await complianceSecretStore.load():null;
    if(stored&&stored.issuer_id!==profile.local_id)throw new HttpError(409,'مخزن الاعتماد لا يطابق الوحدة');
    const requestRows=db.prepare("SELECT key,value FROM compliance_state WHERE key GLOB 'onboarding_request_*'").all();
    const isUnsettled=request=>!['resolved','failed'].includes(request?.status);
    const parseResetState=value=>{
      try{return JSON.parse(value);}catch{throw new HttpError(409,'تعذر التحقق من سجلات الربط القديمة. يلزم مراجعتها قبل إعادة الربط');}
    };
    const requests=[...requestRows.map(({key,value})=>[key,parseResetState(value)]),...Object.entries(stored?.onboarding_requests||{})];
    const csid=complianceValue('csid_production');
    const savedOperatingCsid=csid?parseResetState(csid):null;
    const hasProductionCredential=credential=>credential&&!['simulation','sandbox'].includes(credential.environment);
    // A local stop does not establish that a production certificate was retired at ZATCA.
    if((csid&&(!savedOperatingCsid||hasProductionCredential(savedOperatingCsid)))||hasProductionCredential(stored?.production_credential)||
      hasProductionCredential(stored?.production_raw_response)||hasProductionCredential(stored?.renewal_raw_response)||
      (stored?.certificate_pem&&!stored.production_credential&&!stored.compliance_credential)||
      legacyComplianceCredentials().certificatePem){
      throw new HttpError(409,'يوجد اعتماد تشغيلي إنتاجي أو اعتماد لا يمكن تحديد بيئته. يلزم تسويته رسمياً قبل إعادة الربط');
    }
    const pendingReset=complianceValue('issuer_reset_pending');
    const previousClosure=pendingReset.startsWith('{')?parseResetState(pendingReset):null;
    const sandboxRequest='onboarding_request_production_sandbox';
    const sandboxComplianceRequest='onboarding_request_compliance_sandbox';
    const raw=stored?.production_raw_response;
    const compliance=stored?.compliance_credential;
    const pendingRequests=requests.filter(([,request])=>isUnsettled(request));
    const hasOtherResponses=(stored?.compliance_raw_response&&!compliance)||
      (stored?.renewal_raw_response&&stored.renewal?.status!=='completed');
    // In development mode an unresolved Sandbox request is archived as unknown
    // and cleared locally; it must not force an operator to resolve it in Fatoora.
    const sandboxMode=getSetting(db,'compliance').mode;
    const sandboxEnvironmentActive=onboardingEnvironment()==='sandbox'&&['development','sandbox'].includes(sandboxMode);
    const sandboxOnly=sandboxEnvironmentActive&&sandboxMode==='development';
    const matchesSandboxRequest=(key,request,requestId)=>key===sandboxRequest&&request?.status==='pending'&&
      request.stage==='production'&&request.environment==='sandbox'&&String(request.requestId)===String(requestId);
    const matchesSandboxCompliance=(key,request,fingerprint)=>key===sandboxComplianceRequest&&
      request?.status==='pending'&&request.stage==='compliance'&&request.environment==='sandbox'&&
      request.requestId==null&&request.csrFingerprint===fingerprint;
    const sandboxComplianceOnly=sandboxEnvironmentActive&&
      !raw&&!stored?.compliance_raw_response&&!compliance&&
      !stored?.certificate_pem&&!complianceValue('csid_compliance')&&profile.company_vat_matches&&
      profile.registration_status==='not_registered'&&!profile.official_identifier;
    const csr=complianceValue('csr_pem');
    const csrFingerprint=csr?computeCsrFingerprint(csr):null;
    let closure=sandboxOnly?null:previousClosure;
    let sandboxEvidence;
    if(closure&&!sandboxOnly){
      let archive;
      try{archive=await complianceSecretStore.loadSandboxOnboardingArchive?.(closure.archiveId);}catch{}
      const matchesArchivedRequest=closure.stage==='compliance'
        ?sandboxComplianceOnly&&csrFingerprint&&closure.csrFingerprint===csrFingerprint&&
          archive?.authorityOutcome==='unknown'&&!archive.response&&
          matchesSandboxCompliance(sandboxComplianceRequest,archive.request,csrFingerprint)&&
          pendingRequests.every(([key,request])=>matchesSandboxCompliance(key,request,csrFingerprint))
        :String(archive?.response?.requestID)===String(closure.requestId)&&
          pendingRequests.every(([key,request])=>matchesSandboxRequest(key,request,closure.requestId))&&
          (!raw||(raw.environment==='sandbox'&&String(raw.requestID)===String(closure.requestId)));
      if(!sandboxEnvironmentActive||hasOtherResponses||closure.issuerId!==profile.local_id||archive?.environment!=='sandbox'||
        archive.issuerId!==closure.issuerId||!matchesArchivedRequest){
        throw new HttpError(409,'تعذر مطابقة أرشيف دورة Sandbox مع بيانات الربط الحالية');
      }
    }else if(!sandboxOnly&&sandboxComplianceOnly&&csrFingerprint&&csrFingerprint===complianceValue('csr_fingerprint')&&
      pendingRequests.length===2&&pendingRequests.every(([key,request])=>matchesSandboxCompliance(key,request,csrFingerprint))&&
      requestRows.some(({key})=>key===sandboxComplianceRequest)&&stored?.onboarding_requests?.[sandboxComplianceRequest]){
      if(!complianceSecretStore.archiveSandboxOnboarding)throw new HttpError(503,'أرشيف DPAPI غير متاح');
      if(body.closeSandbox!==true)return {sandboxClosureRequired:true,sandboxClosureReason:'unknown_compliance_result'};
      sandboxEvidence={
        environment:'sandbox',issuerId:profile.local_id,closedAt:new Date().toISOString(),actorId:user.id,
        reason:'no_saved_sandbox_compliance_response',authorityOutcome:'unknown',
        request:stored.onboarding_requests[sandboxComplianceRequest],
        state:db.prepare("SELECT key,value FROM compliance_state WHERE key IN ('csr_pem','csr_fingerprint','csr_config',?)").all(sandboxComplianceRequest),
      };
    }
    if(sandboxOnly){
      const requestSummary=requests.map(([key,request])=>({
        key,stage:request?.stage||null,status:request?.status||'unreadable',
        environment:request?.environment||'sandbox',requestId:request?.requestId||null,
        csrFingerprint:request?.csrFingerprint||null,
      }));
      sandboxEvidence={
        environment:'sandbox',issuerId:profile.local_id,closedAt:new Date().toISOString(),actorId:user.id,
        reason:'development_sandbox_reinitialized_with_unresolved_requests',authorityOutcome:'unknown',
        requests:requestSummary,
        responses:{
          compliance:stored?.compliance_raw_response?{requestID:stored.compliance_raw_response.requestID,environment:stored.compliance_raw_response.environment,received_at:stored.compliance_raw_response.received_at}:null,
          production:raw?{requestID:raw.requestID,environment:raw.environment,received_at:raw.received_at}:null,
        },
        state:db.prepare(`SELECT key,value FROM compliance_state
          WHERE key IN ('csr_pem','csr_fingerprint','csr_config','onboarding_checks','csid_compliance','csid_production')
          OR key GLOB 'onboarding_request_*' OR key GLOB 'compliance_batch_*'
          OR key GLOB 'acceptance_evidence_*'`).all(),
      };
    }
    if(!sandboxOnly&&!closure&&!sandboxEvidence){
      if(pendingRequests.length||unresolvedRenewal.has(stored?.renewal?.status)){
        throw new HttpError(409,'يوجد طلب شهادة غير محسوم. سوِّ نتيجة الطلب عبر بوابة فاتورة قبل إعادة الربط');
      }
      if(hasOtherResponses||(raw&&!stored?.production_credential)){
        throw new HttpError(409,'توجد استجابة شهادة لم تُسترد بعد. استردها وسوِّ الطلب قبل إعادة الربط');
      }
      if(body.closeSandbox===true)throw new HttpError(409,'لا توجد دورة Sandbox مطابقة للتأكيد');
    }
    const requireEmptyQueue=()=>{
      if(db.prepare("SELECT 1 FROM regulatory_queue q JOIN invoices i ON i.id=q.invoice_id WHERE i.environment<>'development' AND q.state IN ('ready','sending','retry','blocked') LIMIT 1").get()){
        throw new HttpError(409,'توجد مستندات تنظيمية معلقة؛ بقيت السجلات والاعتماد محفوظة');
      }
    };
    if(!sandboxOnly)requireEmptyQueue();
    let sandboxArchiveId=null;
    let sandboxArchiveUnavailable=false;
    if(sandboxEvidence){
      try{
        if(!complianceSecretStore.archiveSandboxOnboarding)throw new Error('أرشيف DPAPI غير متاح');
        sandboxArchiveId=await complianceSecretStore.archiveSandboxOnboarding(sandboxEvidence);
      }catch{sandboxArchiveUnavailable=true;}
    }
    tx(db,()=>{
      if(!sandboxOnly)requireEmptyQueue();
      db.prepare("INSERT OR REPLACE INTO compliance_state(key,value) VALUES('issuer_reset_pending',?)")
        .run(closure?JSON.stringify(closure):profile.local_id);
    });
    if(stored){
      await complianceSecretStore.save({...stored,certificate_revoked:true});
      const {deleteKey}=await import('./zatca/windows-ksp.js');
      for(const keyId of new Set([stored.key_id,stored.renewal_key_id].filter(Boolean)))await deleteKey(keyId);
      await complianceSecretStore.save({issuer_id:profile.local_id});
    }
    tx(db,()=>{
      const updated={...profile,registration_status:'not_registered',official_identifier:null};
      delete updated.company_vat_matches;
      db.prepare("UPDATE compliance_state SET value=? WHERE key='issuer_profile'").run(JSON.stringify(updated));
      db.prepare(`DELETE FROM compliance_state
        WHERE key IN ('csid_compliance','csid_production','csr_pem','csr_fingerprint','csr_config','otp','otp_verified','onboarding_checks','issuer_reset_pending')
        OR key GLOB 'credential_*'
        OR ((key GLOB 'onboarding_request_*' OR key GLOB 'compliance_batch_*' OR key GLOB 'acceptance_evidence_*')
            AND (?=0 OR key GLOB '*_sandbox'))`).run(closure?1:0);
      // The next cycle starts at environment confirmation, including on a fixed deployment.
      db.prepare("INSERT OR REPLACE INTO compliance_state(key,value) VALUES('onboarding_environment','')").run();
      if(legacyComplianceCredentials().privateKeyPem){
        const {private_key_pem,...settings}=getSetting(db,'compliance');
        setSetting(db,'compliance',settings);
      }
      appendAudit(db,{actor:user.id,event:'compliance.issuer_reinitialized',entity_type:'issuer_profile',entity_id:profile.local_id,
        details:sandboxOnly?{environment:'sandbox',unresolved_requests:pendingRequests.length,
          ...(sandboxArchiveId?{sandbox_archive_id:sandboxArchiveId}:{}),
          ...(sandboxArchiveUnavailable?{sandbox_archive_unavailable:true}:{})}:closure?{environment:'sandbox',sandbox_archive_id:closure.archiveId}:{}});
    });
    for(const [userId,otp] of otpMemoryStore)if(otp.profileLocalId===profile.local_id)otpMemoryStore.delete(userId);
    return sandboxOnly?{ok:true,sandboxArchived:Boolean(sandboxArchiveId),sandboxArchiveUnavailable}:{ok:true};
  },{reinitialize:true,allowDevelopment:true}),{owner:true,external:true});

  route('POST','/api/compliance/certificate/revoke/verify-official',()=>{
    throw new HttpError(501,'تحقق من إلغاء الشهادة في قائمة الوحدات ببوابة فاتورة');
  },{owner:true});

  route('POST','/api/compliance/csid/renew',({body,user})=>onboardingExclusive(async()=>{
    const {profile,stored}=await lifecycleCredential();
    const environment=getSetting(db,'compliance').mode;
    const credentials=stored.production_credential;
    if(!profile.company_vat_matches||stored.certificate_revoked||!credentials||
      !['simulation','production','sandbox'].includes(environment)||credentials.environment!==environment||
      !credentials.binarySecurityToken||!credentials.secret)throw new HttpError(409,'شهادة تشغيل الوحدة غير مهيأة للبيئة الحالية');
    if (unresolvedRenewal.has(stored.renewal?.status)) {
      const previous = await complianceSecretStore.loadRawResponse?.('renewal');
      if (previous?.requestID && previous.environment === environment && previous.issuerId === profile.local_id &&
          previous.vat === profile.company_vat_number && stored.renewal.csrFingerprint && previous.csrFingerprint === stored.renewal.csrFingerprint) {
        const saved = await saveOnboardingCredential(profile,'production',previous,environment,stored.renewal);
        appendAudit(db,{actor:user.id,event:'compliance.certificate_renewed',entity_type:'certificate',entity_id:profile.local_id,details:{environment,recovered:true}});
        return saved;
      }
      throw new HttpError(409,'نتيجة المحاولة السابقة غير مؤكدة؛ راجع حالة الوحدة في بوابة فاتورة');
    }
    if(!/^\d{6}$/.test(body.otp||''))throw new HttpError(400,'أدخل رمز التجديد من بوابة فاتورة');

    // Generate a NEW key pair for renewal
    const { generateAndStoreRenewalKey } = await import('./zatca/keys.js');
    const renewalKeyResult = await generateAndStoreRenewalKey(complianceSecretStore, profile.local_id, environment);
    
    // Reload stored credentials to get the renewal key
    const storedAfterKeyGen = await complianceSecretStore.load();
    
    // Create CSR from the NEW renewal key (KSP or PEM)
    const company=getSetting(db,'company');
    const savedConfig=JSON.parse(complianceValue('csr_config')||'null');
    const config=buildCsrConfig(company, profile, savedConfig || {});
    let csrResult;
    if (storedAfterKeyGen.renewal_key_id) {
      const { createZatcaCsrWithKsp } = await import('./zatca/csr.js');
      csrResult = await createZatcaCsrWithKsp({ keyName: storedAfterKeyGen.renewal_key_id, config });
    } else {
      const { createZatcaCsr } = await import('./zatca/csr.js');
      const renewalKeyPem = storedAfterKeyGen.renewal_key_pem;
      csrResult = createZatcaCsr({ privateKeyPem: renewalKeyPem, config });
    }
    const csr = csrResult.csrPem;
    
    const renewal={status:'pending_confirmation',requested_at:new Date().toISOString(),csrFingerprint:computeCsrFingerprint(csr)};
    await complianceSecretStore.save({...storedAfterKeyGen,renewal});
    let result;
    try {
      result=await requestOnboarding({environment,stage:'renewal',otp:body.otp,csr,credentials});
    } catch(error) {
      const errStatus = error.httpStatus ?? error.status;
      
      // Classify error: do NOT delete renewal key for unknown external results
      // (timeout 504, 5xx, network errors) - ZATCA might have processed the request
      const isUnknownExternalResult = ![400,401,403,409,422].includes(errStatus);
      
      if (isUnknownExternalResult) {
        // Preserve renewal key; mark status for manual verification via ZATCA portal
        await complianceSecretStore.save({
          ...storedAfterKeyGen,
          renewal: {...renewal, status: 'unknown_result', http_status: errStatus, error_at: new Date().toISOString()}
          // DO NOT clear renewal_key_pem and renewal_key_generated_at
        });
        throw new OnboardingGatewayError('نتيجة طلب التجديد غير مؤكدة (مهلة/خطأ شبكة/خطأ هيئة). راجع بوابة فاتورة وتحقق من حالة الوحدة قبل إعادة المحاولة', errStatus===504?504:502);
      }
      
      // For definitive rejections (400,401,403,409,422), clean up renewal key
      await complianceSecretStore.save({...storedAfterKeyGen,renewal:{...renewal,status:'rejected',http_status:errStatus},renewal_key_pem:undefined,renewal_key_id:undefined,renewal_key_generated_at:undefined,renewal_key_provider:undefined,renewal_key_algorithm:undefined,renewal_key_curve:undefined,renewal_key_fingerprint:undefined,renewal_public_key_pem:undefined});
      if (storedAfterKeyGen.renewal_key_id) {
        const { deleteKey } = await import('./zatca/windows-ksp.js');
        await deleteKey(storedAfterKeyGen.renewal_key_id).catch(() => {});
      }
      throw error;
    }
    try {
      await complianceSecretStore.saveRawResponse?.({ ...result, environment, issuerId: profile.local_id, vat: profile.company_vat_number, csrFingerprint: computeCsrFingerprint(csr) }, 'renewal');
      const saved=await saveOnboardingCredential(profile,'production',result,environment,renewal);
      appendAudit(db,{actor:user.id,event:'compliance.certificate_renewed',entity_type:'certificate',entity_id:profile.local_id,details:{environment}});
      return saved;
    } catch (saveError) {
      console.error('[Renewal] Save error:', saveError.message, saveError.status, saveError.httpStatus);
      // External success (200 from ZATCA) but local save failed - PRESERVE renewal key
      // Mark status as save_failed so user can retry save without regenerating key
      const currentStored = await complianceSecretStore.load();
      if (currentStored.renewal_key_pem || currentStored.renewal_key_id) {
        await complianceSecretStore.save({
          ...currentStored,
          renewal: {...currentStored.renewal, status: 'save_failed', error_at: new Date().toISOString(), error_message: saveError.message}
          // DO NOT clear renewal_key_pem and renewal_key_generated_at
        });
      }
      throw new OnboardingGatewayError('تعذر إكمال حفظ التجديد محلياً رغم نجاح الهيئة. مفتاح التجديد محفوظ؛ راجع حالة الاعتماد وأعد المحاولة', 502);
    }
  }),{owner:true,external:true});

  route('GET','/api/compliance/csid/renew/status',async()=>{
    if(!issuerProfile()||!complianceSecretStore?.has())return {ok:true,renewal:null};
    const {stored}=await lifecycleCredential();
    const {status,requested_at,completed_at,http_status}=stored.renewal||{};
    return {ok:true,renewal:status?{status,requested_at,completed_at,http_status}:null};
  },{owner:true});



  route('POST','/api/compliance/csr/generate',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSR للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409, 'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if(profile.registration_status !== 'not_registered')throw new HttpError(409, 'ملف الوحدة مسجل بالفعل؛ لا يمكن إنشاء CSR جديد');
    const stored = await storedCredentialState(profile.local_id);
    if(hasIssuedCertificate(profile, stored))throw new HttpError(409,'لا يمكن إنشاء CSR جديد بعد إصدار شهادة للوحدة');
    if(!stored.has_private_key)throw new HttpError(409, 'لم يُولّد مفتاح الوحدة بعد؛ وّلده أولاً عبر /api/compliance/key/generate');
    
    // Check if csr_config already exists and is locked
    const existingConfigRow = db.prepare("SELECT value FROM compliance_state WHERE key='csr_config'").get();
    const existingConfig = existingConfigRow ? JSON.parse(existingConfigRow.value) : null;
    if (existingConfig) {
      // csr_config is locked after first CSR generation - reject any modification attempt
      if (body && body.invoiceType !== undefined && body.invoiceType !== existingConfig.invoiceType) {
        throw new HttpError(409, 'نوع الفوترة (invoiceType) مربوط ببصمة CSR ولا يمكن تغييره بعد التوليد');
      }
      // Only invoiceType is security-bound to the CSR fingerprint; other fields (industry, commonName) may be regenerated.
    }
    
    const company=getSetting(db,'company');
    const config=buildCsrConfig(company, profile, { ...body, invoiceType: body?.invoiceType ?? existingConfig?.invoiceType });
    const storedCreds = await complianceSecretStore.load();
    if (onboardingEnvironment() === 'production') await assertProductionKey(storedCreds);

    let result;
    if (storedCreds.key_id) {
      // KSP-backed non-exportable key
      const keyName = storedCreds.key_id;
      result = await createZatcaCsrWithKsp({ keyName, config });
    } else if (storedCreds.private_key_pem && onboardingEnvironment() !== 'production') {
      // Development and simulation can use the protected software key.
      const { createZatcaCsr } = await import('./zatca/csr.js');
      result = createZatcaCsr({ privateKeyPem: storedCreds.private_key_pem, config });
    } else {
      throw new HttpError(409, 'مفتاح الوحدة غير متاح');
    }

    // Lock csr_config by storing it with the CSR fingerprint binding
    // The invoiceType is now permanently bound to this CSR fingerprint
    const csrFingerprint = computeCsrFingerprint(result.csrPem);
    const lockedConfig = {
      ...config,
      csrFingerprint,
      publicKeyFingerprint: result.fingerprint,
      lockedAt: new Date().toISOString(),
      locked: true
    };
    
    tx(db,()=>{
      db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_pem',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(result.csrPem);
      db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_fingerprint',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(csrFingerprint);
      db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(lockedConfig));
    });
    for (const [uid, otp] of otpMemoryStore) {
      if (otp.profileLocalId === profile.local_id) otpMemoryStore.delete(uid);
    }
    appendAudit(db,{actor:user.id,event:'compliance.csr_generated',entity_type:'csr',entity_id:profile.local_id,details:{template:config.template, invoiceType: config.invoiceType, csrFingerprint}});
    return { csrPem: result.csrPem, fingerprint: result.fingerprint, csrFingerprint, subject: result.subject, invoiceType: config.invoiceType };
  }),{owner:true,external:true});

  route('POST','/api/compliance/csr/delete',({user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'إدارة CSR للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'ملف وحدة الإصدار غير موجود');
    if(profile.registration_status!=='not_registered')throw new HttpError(409,'لا يمكن حذف CSR بعد تسجيل الوحدة');
    if(hasIssuedCertificate(profile, await storedCredentialState(profile.local_id)))throw new HttpError(409,'لا يمكن حذف CSR بعد إصدار شهادة للوحدة');
    const csrPem=complianceValue('csr_pem');
    if(!csrPem)throw new HttpError(409,'لا يوجد CSR لحذفه');
    // The configuration lock belongs to the CSR being discarded.
    tx(db,()=>{
      db.prepare("DELETE FROM compliance_state WHERE key IN ('csr_pem','csr_fingerprint','onboarding_checks','csr_config')").run();
    });
    for (const [uid, otp] of otpMemoryStore.entries()) {
      if (uid === user.id || otp?.profileLocalId === profile.local_id) otpMemoryStore.delete(uid);
    }
    appendAudit(db,{actor:user.id,event:'compliance.csr_deleted',entity_type:'csr',entity_id:profile.local_id,details:{}});
    return {ok:true,message:'تم حذف CSR وإبطال OTP المرتبط به. يمكنك إنشاء طلب جديد.'};
  }),{owner:true,external:true});

  route('POST','/api/compliance/csr/verify',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403, 'للمالك فقط');
    if(!body.csrPem)throw new HttpError(400, 'بيانات CSR مطلوبة');
    const company=getSetting(db,'company');
    const profile=issuerProfile();
    const issued = profile && hasIssuedCertificate(profile, await storedCredentialState(profile.local_id));
    // Use locked csr_config if available for invoiceType verification
    const csrConfigRow = db.prepare("SELECT value FROM compliance_state WHERE key='csr_config'").get();
    const lockedConfig = csrConfigRow ? JSON.parse(csrConfigRow.value) : null;
    // Verify honors only the commonName override (needed for CN length tests); identity fields
    // (serialNumber, organizationIdentifier, organizationName) always come from trusted company data.
    const expected = profile && !issued ? buildCsrConfig(company, profile, { commonName: body?.commonName, invoiceType: lockedConfig?.invoiceType }) : null;
    const result = verifyZatcaCsr(body.csrPem, expected || undefined);
    return { valid: result.valid, subject: result.subject, san: result.san, template: result.template, publicKeyFingerprint: result.publicKeyFingerprint };
  },{owner:true,external:true});

// ---------- Compliance Flow API (Guided Setup) ----------

  // Get current flow step and overall status
  route('GET','/api/compliance/flow/status',getComplianceFlowStatus,{owner:true});
  async function getComplianceFlowStatus({user}) {
    const company=getSetting(db,'company');
    const issuer=issuerProfile();
    const stored=await storedCredentialState(issuer?.local_id);
    const csrPem=db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
    const csrFingerprint=db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get()?.value;
    const complianceCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
    const productionCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_production'").get()?.value;
    // OTP is now stored in-memory only, not in database
    // Step 6 is complete if compliance CSID exists (proves OTP was used successfully)
    const otpData = complianceCsid ? {status: 'verified'} : (user ? (otpMemoryStore.get(user.id) ? {status: 'entered'} : {status: 'not_entered'}) : {status: 'unknown'});
    const complianceChecks = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value;
    const acceptance=await acceptanceForCurrentIssuer();
    const mode = getSetting(db,'compliance').mode;
    const onboardingEnvRow = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get();
    const onboardingEnvExplicit = onboardingEnvRow ? Boolean(onboardingEnvRow.value) : Boolean(fixedOnboardingEnvironment);
    const onboardingEnv = onboardingEnvironment();

    // Determine current step (1-10) - stop at first incomplete step
    let step = 1;
    let stepStatus = 'pending';
    const errors = [];
    const warnings = [];

    // Step 1: Registration environment selection
    // Only step 1 if environment NOT explicitly chosen yet
    if (!onboardingEnvExplicit) {
      step = 1; stepStatus = 'current';
      warnings.push('يجب اختيار بيئة التسجيل (محاكاة أو إنتاج).');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    // Environment explicitly chosen - step 1 completed
    step = 2; stepStatus = 'completed';
    if (onboardingEnv === 'simulation') {
      warnings.push('أنت في وضع المحاكاة. اختر "إنتاج" للمتابعة.');
    }

    // Step 2: Company data
    const sellerErrors = validateIdentity(company);
    const issued = hasIssuedCertificate(issuer, stored);
    if (!issued && !savedBusinessActivity(company)) sellerErrors.push(businessActivityRequired);
    if (sellerErrors.length > 0) {
      step = 2; stepStatus = 'current';
      errors.push(...sellerErrors.map(e => `بيانات المنشأة: ${e}`));
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 3; stepStatus = 'completed';

    // Step 3: Issuer profile
    if (!issuer) {
      step = 3; stepStatus = 'current';
      errors.push('يجب إنشاء ملف وحدة الإصدار المحلي.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    } else if (!issuer.company_vat_matches) {
      step = 3; stepStatus = 'current';
      errors.push('الرقم الضريبي لا يطابق ملف وحدة الإصدار.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 4; stepStatus = 'completed';

    // Step 4: Key generation
    const issuerKey = await getIssuerKeyStatus(complianceSecretStore, issuer?.local_id);
    if (!stored.has_private_key || !issuerKey?.configured) {
      step = 4; stepStatus = 'current';
      errors.push('يجب توليد مفتاح ECDSA داخل مخزن DPAPI.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 5; stepStatus = 'completed';

    // Step 5: CSR generation
    const staleCsr = !issued && csrNeedsRegeneration(csrPem, savedBusinessActivity(company));
    if (!csrPem || staleCsr) {
      step = 5; stepStatus = 'current';
      errors.push(staleCsr ? staleCsrMessage : 'يجب إنشاء CSR وتقديمه للهيئة.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 6; stepStatus = 'completed';

    // Step 6: OTP entry (manual from Fatoora portal)
    let otpStatus = 'not_entered';
    if (otpData && typeof otpData === 'object') {
      otpStatus = otpData.status || 'not_entered';
    } else if (otpData) {
      try { const otp = JSON.parse(otpData); otpStatus = otp.code ? 'entered' : 'not_entered'; } catch {}
    }
    if (otpStatus !== 'entered' && otpStatus !== 'verified') {
      step = 6; stepStatus = 'current';
      errors.push('يجب إدخال رمز OTP من بوابة فاتورة.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 7; stepStatus = 'completed';

    // Step 7: Compliance certificate request (using requestOnboarding)
    if (!complianceCsid) {
      step = 7; stepStatus = 'current';
      errors.push('يجب طلب شهادة الامتثال (CSID الامتثال) بعد إدخال OTP.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 8; stepStatus = 'completed';

    // Step 8: 6 official compliance document checks (using requestOnboarding stage='check')
    let checksStatus = 'not_run';
    // Get current compliance credential requestID for validation
    const storedCreds = await complianceSecretStore?.load();
    const complianceCredRequestID = storedCreds?.compliance_credential?.requestID;
    if (complianceChecks) {
      try {
        const checks = JSON.parse(complianceChecks);
        const requiredKeys=currentComplianceDocumentKeys();
        checksStatus = requiredKeys.length > 0 && requiredKeys.every(k => checks[k]?.passed && checks[k]?.requestID === complianceCredRequestID) ? 'passed' : 'failed';
      } catch {}
    }
    if (checksStatus !== 'passed') {
      step = 8; stepStatus = 'current';
      if (checksStatus === 'failed') errors.push('فحوصات مستندات الامتثال الستة فشلت أو لا تطابق طلب الامتثال الحالي. راجع النتائج وأعد المحاولة.');
      else errors.push('يجب تشغيل فحوصات مستندات الامتثال الستة الرسمية.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
    }
    step = 9; stepStatus = 'completed';

    // Step 9: Production certificate request (using requestOnboarding stage='production')
    if (!productionCsid) {
      step = 9; stepStatus = 'current';
      let productionRejection;
      const raw=storedCreds?.production_raw_response;
      const sandboxTestPassed = onboardingEnv === 'sandbox' &&
        isSandboxOperatingExample({ profile: issuer, stored: storedCreds, csrPem });
      if(!sandboxTestPassed && onboardingEnv==='sandbox' && raw?.environment===onboardingEnv &&
          storedCreds.issuer_id===issuer?.local_id && raw.binarySecurityToken){
        try {
          const {certificate}=decodeZatcaCertificate(raw.binarySecurityToken);
          if(!await matchesOnboardingKey(storedCreds,certificate))productionRejection=sandboxCertificateMismatch;
        } catch {
          // An unreadable response cannot establish a key mismatch.
        }
      }
      if(!sandboxTestPassed && !productionRejection)errors.push('يجب طلب CSID الإنتاج بعد اجتياز فحوصات الامتثال.');
      return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv, productionRejection, sandboxTestPassed });
    }
    step = 10; stepStatus = 'completed';

    // Step 10: Readiness & activation
    const hasProductionCsid = productionCsid ? JSON.parse(productionCsid).status === 'active' : false;
    const engineReady = Boolean(complianceIssuanceInstance && stored.has_certificate && stored.has_private_key && stored.issuer_matches);
    const acceptancePassed = acceptance.pending === 0 && acceptance.passed === acceptance.total;
    const issuanceReady = mode === onboardingEnv && hasProductionCsid && engineReady && acceptancePassed;

    if (!issuanceReady) {
      step = 10; stepStatus = 'current';
      if (mode !== onboardingEnv) errors.push('فعّل بيئة الإصدار المسجلة في الإعدادات.');
      if (!hasProductionCsid) errors.push('CSID الإنتاج غير موجود.');
      if (!engineReady) errors.push('محرك الإصدار غير جاهز (مفتاح/شهادة/مخزن DPAPI).');
      if (!acceptancePassed) errors.push('اختبارات القبول غير مكتملة.');
    } else {
      stepStatus = 'completed';
    }

    return await buildFlowResponse(step, stepStatus, errors, warnings, { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv });
  }

  async function buildFlowResponse(step, stepStatus, errors, warnings, data) {
    const { company, issuer, stored, csrPem, csrFingerprint, complianceCsid, productionCsid, otpData, complianceChecks, acceptance, mode, onboardingEnv } = data;
    const issuerKey = await getIssuerKeyStatus(complianceSecretStore, issuer?.local_id);
    let otpStatus = 'not_entered';
    if (otpData && typeof otpData === 'object') {
      otpStatus = otpData.status || 'not_entered';
    } else if (otpData) {
      try { const otp = JSON.parse(otpData); otpStatus = otp.code ? 'entered' : 'not_entered'; } catch {}
    }
    return {
      step,
      stepStatus,
      totalSteps: 10,
      mode,
      onboarding_environment: onboardingEnv,
      errors,
      warnings,
      details: {
        company: { name_ar: company.name_ar, vat_number: company.vat_number, business_activity: savedBusinessActivity(company), errors: validateIdentity(company) },
        issuer: issuer ? { name: issuer.name, scope: issuer.scope, registration_status: issuer.registration_status, company_vat_matches: issuer.company_vat_matches } : null,
        key: { configured: issuerKey?.configured, fingerprint: issuerKey?.fingerprint, state: issuerKey?.state },
        csr: { generated: Boolean(csrPem), fingerprint: csrFingerprint },
        otp: { status: otpStatus },
        complianceCsid: complianceCsid ? JSON.parse(complianceCsid) : null,
        complianceChecks: complianceChecks ? JSON.parse(complianceChecks) : null,
        acceptance: { total: acceptance.total, passed: acceptance.passed, pending: acceptance.pending, failed: acceptance.failed },
        productionCsid: productionCsid ? JSON.parse(productionCsid) : null,
        production: data.sandboxTestPassed ? { sandboxTestPassed: true }
          : data.productionRejection ? { rejection: data.productionRejection } : undefined,
        productionReady: onboardingEnv === 'production' && step === 10 && stepStatus === 'completed',
      }
    };
  }

// Step 1: Save environment selection (uses original onboarding_environment)
  route('POST','/api/compliance/flow/environment',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const environment = body.mode;
    if(!['simulation','production','sandbox'].includes(environment))throw new HttpError(400,'بيئة الربط غير صالحة');
    if(releaseEnvironment && environment !== releaseEnvironment)throw new HttpError(409,'بيئة الربط لا تطابق مسار البيانات المحدد');
    if(onboardingBusy() || db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value || db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value)throw new HttpError(409,'اختر البيئة قبل إنشاء CSR');
    const currentEnv = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_environment'").get()?.value;
    if(currentEnv === environment)return {ok:true,message:'بيئة التسجيل محددة بالفعل',environment};
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('onboarding_environment',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(environment);
    appendAudit(db,{actor:user.id,event:'compliance.onboarding_environment_changed',entity_type:'compliance_flow',entity_id:'environment',details:{from:currentEnv,to:environment}});
    return {ok:true,message:`تم تعيين بيئة التسجيل إلى: ${environment}`,environment};
  },{owner:true,external:true});

// Step 6: Store OTP entered manually from Fatoora portal
  route('POST','/api/compliance/otp/verify',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const otpCode = String(body.otp || '').trim();
    if(!/^\d{6}$/.test(otpCode))throw new HttpError(400,'رمز OTP يجب أن يكون 6 أرقام');

    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if(!profile.company_vat_matches)throw new HttpError(409,'الرقم الضريبي لا يطابق ملف وحدة الإصدار');
    const stored=await storedCredentialState(profile.local_id);
    if(!stored.has_private_key)throw new HttpError(409,'ولّد مفتاح الوحدة أولاً');

const environment = await getOnboardingEnvironment(db, releaseEnvironment);
    if(environment === 'development')throw new HttpError(409,'لا يمكن استخدام OTP في وضع التطوير. غيّر بيئة التسجيل إلى محاكاة أو إنتاج.');

    const csrPem = db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value;
    if(!csrPem)throw new HttpError(409,'يجب إنشاء CSR أولاً');
    if (!hasIssuedCertificate(profile, stored)) requireSavedCsrActivity(csrPem);
    const csrFingerprint = db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get()?.value || '';

    const existingOtp = otpMemoryStore.get(user.id);
    if(existingOtp?.code === otpCode && existingOtp.environment === environment && existingOtp.profileLocalId === profile.local_id && existingOtp.csrFingerprint === csrFingerprint && existingOtp.vat === profile.company_vat_number && Date.now() - Date.parse(existingOtp.entered_at) <= 10 * 60 * 1000){
      return {ok:true};
    }

    // Store OTP in memory only (not persisted to database), bound to onboarding context
    // OTP is validated by ZATCA during the compliance certificate request
    otpMemoryStore.set(user.id, {
      code: otpCode,
      environment,
      entered_at: new Date().toISOString(),
      profileLocalId: profile.local_id,
      vat: profile.company_vat_number,
      csrFingerprint,
    });
    appendAudit(db,{actor:user.id,event:'compliance.otp_entered',entity_type:'otp',entity_id:profile.local_id,details:{environment}});

    return {ok:true,message:'تم حفظ رمز OTP. يمكنك الآن طلب شهادة الامتثال.'};
  }),{owner:true,external:true});

  // Shared certificate request path: both endpoints are guarded by onboardingExclusive.
  async function _requestComplianceCertificate({profile,user}){
    const csrPem = complianceValue('csr_pem');
    if (!complianceValue('csid_compliance')) requireSavedCsrActivity(csrPem);
    // Read OTP from in-memory store (not database)
    const otpData = otpMemoryStore.get(user.id);
    if(!otpData)throw new HttpError(409,'يجب إدخال رمز OTP أولاً');
    if(!otpData.code)throw new HttpError(409,'رمز OTP مفقود. أدخل الرمز من بوابة فاتورة.');
    const otpAgeMs = Date.now() - Date.parse(otpData.entered_at || '');
    if(!Number.isFinite(otpAgeMs) || otpAgeMs > 10 * 60 * 1000){
      otpMemoryStore.delete(user.id);
      throw new HttpError(409,'انتهت صلاحية رمز OTP. احصل على رمز جديد من بوابة فاتورة.');
    }
    const environment = await getOnboardingEnvironment(db, releaseEnvironment);
    if(otpData.environment !== environment){
      otpMemoryStore.delete(user.id);
      throw new HttpError(409,'رمز OTP لا يطابق بيئة التسجيل الحالية. أدخل رمزاً جديداً من بوابة فاتورة.');
    }
    if(otpData.profileLocalId !== profile.local_id){
      otpMemoryStore.delete(user.id);
      throw new HttpError(409,'رمز OTP لا يطابق وحدة الإصدار الحالية. أدخل رمزاً جديداً.');
    }
    const currentCsrFingerprint = db.prepare("SELECT value FROM compliance_state WHERE key='csr_fingerprint'").get()?.value || '';
    if (!currentCsrFingerprint || otpData.csrFingerprint !== currentCsrFingerprint) {
      otpMemoryStore.delete(user.id);
      throw new HttpError(409, 'تم تغيير CSR بعد إدخال OTP أو بصمته غير متاحة. أدخل رمز OTP جديداً.');
    }
    if (otpData.vat !== profile.company_vat_number) {
      otpMemoryStore.delete(user.id);
      throw new HttpError(409, 'رمز OTP لا يطابق هوية المنشأة الحالية. أدخل رمزاً جديداً.');
    }

    const stored=await storedCredentialState(profile.local_id);
    if(!stored.has_private_key)throw new HttpError(409,'يجب توليد مفتاح الوحدة أولاً');
    if(!stored.issuer_matches)throw new HttpError(409,'الشهادة لا تطابق مفتاح الوحدة');

    // Check if already have compliance CSID
    const existingCsid = db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get()?.value;
    if(existingCsid){
      const csid = JSON.parse(existingCsid);
      if(csid.status === 'active')return {ok:true,message:'CSID الامتثال موجود بالفعل',csid};
    }

    if(!csrPem)throw new HttpError(409,'يجب إنشاء CSR أولاً');
    if(existingCsid)requireSavedCsrActivity(csrPem);

    if (environment === 'production') await assertProductionKey(await complianceSecretStore.load());

    // Use the shared function which handles both simulation and production
    // Pass OTP from memory. Clear OTP on successful ZATCA response and on definitive
    // authority rejections (OTP is single-use/invalid). Keep it only for unknown external
    // results (timeout/network/5xx) where the user must verify portal state before retry.
    const otpCode = otpData.code;
    try {
      const result = await requestComplianceCsid({
        profile,
        otp: otpCode,
        csrPem,
        db,
        complianceSecretStore,
        releaseEnvironment,
        saveNewOnboardingCredential
      });
      otpMemoryStore.delete(user.id);
      return result;
    } catch (error) {
      const definitiveRejection = error instanceof OnboardingGatewayError && [400,401,403,409,422].includes(error.httpStatus);
      if (definitiveRejection) {
        otpMemoryStore.delete(user.id);
      }
      throw error;
    }
  }
  route('POST','/api/compliance/certificate/request',({user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');
    if(!profile.company_vat_matches)throw new HttpError(409,'الرقم الضريبي لا يطابق ملف وحدة الإصدار');
    return _requestComplianceCertificate({profile,user});
  }),{owner:true,external:true});

  // Step 8: Run 6 official compliance document checks using requestOnboarding
  route('POST','/api/compliance/checks/run',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');

    // Use the shared function to generate samples and check documents
    try {
      const testHooks = (process.env.ALLOW_ZATCA_TEST_HOOKS === '1' && process.env.NODE_ENV === 'test') ? {
        regulatoryCandidateHash: globalThis.__ZATCA_TEST_HASH__,
        signWithOfficialSdk: globalThis.__ZATCA_TEST_SIGN__,
      } : {};
      const samples = await generateComplianceSamples({
        profile,
        db,
        complianceSecretStore,
        releaseEnvironment,
        getSetting,
        validateIdentity,
        ...testHooks,
      });

      // Check each document - pass key for resume capability (loads pre-signed from saved batch)
      // Skip documents that already passed for the current compliance credential
      const storedCredentials = await complianceSecretStore.load();
      const complianceRequestID = storedCredentials.compliance_credential?.requestID;
      const environment = storedCredentials.compliance_credential?.environment;
      const checkResults = [];
      for (const doc of samples.documents) {
        const existing = JSON.parse(complianceValue('onboarding_checks') || '{}')[doc.key];
        const sameIdentity = existing?.passed
          && complianceRequestID
          && existing.requestID === complianceRequestID
          && existing.environment === environment
          && ['PASS', 'WARNING'].includes(existing.status)
          && existing.sdk?.xmlSha256 === crypto.createHash('sha256').update(doc.xml).digest('base64')
          && existing.sdk?.invoiceHash === doc.invoiceHash
          && typeof existing.invoiceHash === 'string' && existing.invoiceHash
          && existing.invoiceHash === doc.invoiceHash
          && typeof existing.uuid === 'string' && existing.uuid
          && typeof doc.uuid === 'string' && doc.uuid
          && existing.uuid === doc.uuid;
        if (sameIdentity) {
          checkResults.push({ key: doc.key, passed: true, status: existing.status, message: 'ناجح (مسبقاً)', skipped: true });
          continue;
        }
        const testHooks = (process.env.ALLOW_ZATCA_TEST_HOOKS === '1' && process.env.NODE_ENV === 'test') ? {
          signWithOfficialSdk: globalThis.__ZATCA_TEST_SIGN__,
          validateWithOfficialSdk: globalThis.__ZATCA_TEST_VALIDATE__,
        } : {};
        const result = await checkComplianceDocument({
          profile,
          key: doc.key,
          xml: doc.xml, // fallback if no batch
          db,
          complianceSecretStore,
          releaseEnvironment,
          reuseAuthorityEvidence: environment === 'sandbox' || environment === 'production',
          ...testHooks,
        });
        checkResults.push({ key: doc.key, ...result });
        if (!result.passed) break;
      }

      const allPassed = checkResults.length === samples.documents.length && checkResults.length > 0 && checkResults.every(r => r.passed);

      return {ok:true,message:'تم تشغيل فحوصات مستندات الامتثال الستة الرسمية',results: checkResults, allPassed, batchId: samples.batchId};
    } catch(error) {
      if(error instanceof HttpError)throw error;
      throw new HttpError(422, redactLogText(error.message) || 'تعذر تجهيز فحوصات الامتثال');
    }
  }),{owner:true,external:true});

  // Retry a specific compliance document check (for resume after network failure)
  route('POST','/api/compliance/checks/retry',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');
    const key = body.key;
    if(!key || !['388:01','381:01','383:01','388:02','381:02','383:02'].includes(key))throw new HttpError(400,'مفتاح مستند غير صالح');

    try {
      const result = await checkComplianceDocument({
        profile,
        key,
        xml: '', // Will be loaded from saved batch
        db,
        complianceSecretStore,
        releaseEnvironment
      });
      return {ok:true,message:'تم إعادة فحص المستند',key: result.key, passed: result.passed, attempt: result.attempt};
    } catch(error) {
      if(error instanceof HttpError)throw error;
      throw new HttpError(422, redactLogText(error.message) || 'تعذر إعادة فحص المستند');
    }
  }),{owner:true,external:true});

  // Step 9: Request production certificate (CSID production) using requestOnboarding
  route('POST','/api/compliance/production/request',({body,user})=>onboardingExclusive(async()=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');

    // Use the shared function which handles both simulation and production
    return requestProductionCsid({
      profile,
      db,
      complianceSecretStore,
      releaseEnvironment,
      saveNewOnboardingCredential
    });
  }),{owner:true,external:true});

  // Step 10: Check production readiness - use shared function
  route('POST','/api/compliance/readiness/check',async({body,user})=>{
    if(user.role!=='owner')throw new HttpError(403,'للمالك فقط');
    const profile=issuerProfile();
    if(!profile)throw new HttpError(409,'أنشئ ملف وحدة الإصدار المحلي أولاً');

    const result = await checkReadiness({
      profile,
      db,
      complianceSecretStore,
      releaseEnvironment,
      storedCredentialState,
      getSetting,
      validateIdentity,
      issuerProfile,
      complianceValue,
      complianceAcceptance: acceptanceForCurrentIssuer,
      getOfficialSdkRuntime,
      checkOfficialSdkConfiguration
    });

    return {ok:true,...result};
  },{owner:true,external:true});

  // Step 10: Activate production - use original PUT /api/settings/compliance gate
  // The guided flow now calls PUT /api/settings/compliance with mode: 'production' and confirm: true
  // All validation is handled by the original gate in the settings route

  route('POST','/api/compliance/key/generate',({user})=>onboardingExclusive(()=>generateIssuerKey(user),{allowDevelopment:true}),{owner:true,external:true});

  route('POST','/api/invoices/:id/sign',async({params,user})=>{
    if(user.role!=='owner')throw new HttpError(403, 'للمالك فقط');
    if(legacyComplianceCredentialsExist())throw new HttpError(409, 'انقل بيانات الاعتماد إلى مخزن DPAPI قبل متابعة التوقيع');
    const result = await signInvoiceForCompliance(Number(params.id));
    return { ok: true, xml: result.xml, invoice_id: result.invoiceId, hash: result.hash, qr: result.qr, profile: result.profile };
  },{owner:true,external:true});

  // ---------- التقارير والإدارة ----------
  route('GET', '/api/dashboard', () => {
    const m = nowRiyadh().date.slice(0, 7);
    const t = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(CASE type WHEN '381' THEN -subtotal ELSE subtotal END),0) sub,
      COALESCE(SUM(CASE type WHEN '381' THEN -vat ELSE vat END),0) vat FROM invoices WHERE status='issued' AND issue_date LIKE ?`).get(m + '%');
    return { month: m, invoices: t.n, drafts:db.prepare("SELECT COUNT(*) n FROM invoices WHERE status='draft'").get().n, sales: fromCents(t.sub), vat: fromCents(t.vat) };
  });
  route('GET','/api/reports/ledger',({query})=>{validDate(query.from);validDate(query.to);return jobs.report('ledger',query.from,query.to,query);},{accountant:true});
  route('GET', '/api/reports/trial-balance', () => jobs.report('trial'), { accountant: true });
  route('GET','/api/reports/financial',({query})=>{validDate(query.from);validDate(query.to);return jobs.report('financial',query.from,query.to);},{accountant:true});
  route('GET','/api/reports/aging',({query})=>{const asOf=validDate(query.as_of||nowRiyadh().date,{allowFuture:true});const kind=query.kind==='supplier'?'supplier':'customer';return jobs.report('aging',asOf,kind);},{accountant:true});
  route('GET','/api/reports/cost-centers',({query})=>{const from=validDate(query.from);const to=validDate(query.to);return jobs.report('cost-centers',from,to,query);},{accountant:true});
  route('GET', '/api/reports/vat', ({ query }) => { need(/^\d{4}-\d{2}-\d{2}$/.test(query.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(query.to || ''), 'حدد الفترة (from/to بصيغة YYYY-MM-DD)'); return jobs.report('vat',query.from,query.to); }, { accountant: true });
  route('GET','/api/compliance/audit/verify',()=>jobs.audit(),{owner:true});
  route('GET', '/api/backup', async () => new FileRaw(await jobs.backup(), { 'Content-Disposition': `attachment; filename="almuhtariz-backup-${new Date().toISOString().slice(0,10)}.db"` }), { owner: true });
  route('POST', '/api/license', ({ body }) => {
    need(fs.existsSync(PUB), 'لا يوجد مفتاح عام للترخيص في هذه النسخة');
    try { verifyLicenseFile(body, fs.readFileSync(PUB)); } catch { throw new HttpError(400, 'ملف الترخيص غير صالح'); }
    fs.writeFileSync(licensePath, JSON.stringify(body)); return lic();
  }, { owner: true });

  // Authority messages are untrusted: do not echo credentials or six-digit OTPs to the browser.
  const safeAuthorityText=value=>String(value??'')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,'[REDACTED]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/gi,'[REDACTED]')
    .replace(/\b(otp|secret|binarySecurityToken|privateKey|accessToken|authorization|password)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,'$1=[REDACTED]')
    .replace(/\b\d{6}\b/g,'[REDACTED]')
    .replace(/[A-Za-z0-9+/_=-]{96,}/g,'[REDACTED]')
    .slice(0,1200);

  // ---------- المعالج العام ----------
  const handler = async (req, res) => {
    const send = (st, body, type = 'application/json', h = {}) => { res.writeHead(st, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Connection': 'close', ...h }); res.end(body); };
    try {
      const access = localAccess(req);
      if (!access.allowed) throw new HttpError(403, 'اتصل عبر HTTPS من أجهزة الشبكة؛ HTTP متاح على جهاز الخادم فقط');
      const u = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress;
      if (req.method !== 'GET' && !access.writeAllowed) throw new HttpError(403, 'مصدر الطلب غير مسموح');
      if (!u.pathname.startsWith('/api/')) { // ملفات الواجهة
        let p = path.normalize(path.join(WEB, u.pathname === '/' ? 'index.html' : u.pathname));
        if (!p.startsWith(WEB + path.sep)) return send(404, 'غير موجود', 'text/plain; charset=utf-8');
        let content;try{content=await fs.promises.readFile(p);}catch(error){if(['ENOENT','EISDIR','ENOTDIR'].includes(error.code))return send(404,'غير موجود','text/plain; charset=utf-8');throw error;}
        return send(200, content, MIME[path.extname(p)] || 'application/octet-stream');
      }
      const r = routes.find(x => x.m === req.method && x.re.test(u.pathname)); if (!r) throw new HttpError(404, 'مسار غير معروف');
      const cookie = Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(c => c[0]));
      const token = cookie.sid, user = token ? db.prepare(`SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND u.active=1 AND s.created_at>=?`).get(sessionDigest(token),new Date(Date.now()-30*86400000).toISOString()) : null;
      if (!r.open && !user) throw new HttpError(401, 'سجّل الدخول');
      if (user?.role==='staff'&&!r.cashier)throw new HttpError(403,'حساب العامل مخصص لنقطة البيع فقط');
      if (r.accountant && !['owner','accountant'].includes(user.role)) throw new HttpError(403, 'هذه العملية للمحاسب أو المالك');
      if (r.owner && user.role !== 'owner') throw new HttpError(403, 'للمالك فقط');
      if (r.localDiagnostic) {
        const origin = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host || 'invalid'}`);
        if (process.platform !== 'win32' || !isLoopback(ip) || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || req.headers.origin !== origin.origin) {
          throw new HttpError(403, 'أداة التشخيص متاحة للمالك من جهاز Windows المضيف فقط');
        }
      }
      let body = {};
      if (req.method !== 'GET') {
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new HttpError(415, 'JSON فقط');
        if (!r.localDiagnostic && lic().readOnly && !['/api/login', '/api/logout'].includes(u.pathname) && !(u.pathname === '/api/license')) throw new HttpError(402, 'الترخيص منتهٍ أو غير مطابق: البرنامج للقراءة والتصدير فقط');
        const chunks = []; let n = 0;
        for await (const c of req) { n += c.length; if (n > (r.maxBodyBytes ?? 2e6)) throw new HttpError(413, 'الطلب كبير'); chunks.push(c); }
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      }
      const context={db,req,body,params:{...r.re.exec(u.pathname).groups},query:Object.fromEntries(u.searchParams),user,token,ip,secure:access.secure};
      const recordResult=result=>appendAudit(db,{actor:user?.id||null,event:'api.'+req.method,entity_type:'api',entity_id:u.pathname,details:{fields:Object.keys(body).filter(k=>!/(password|secret|token|logo|csr|otp)/i.test(k)),result_id:result?.id||null}});
      let out;
      if(req.method==='GET'||r.localDiagnostic)out=await r.fn(context);
      else if(r.external){out=await r.fn(context);tx(db,()=>recordResult(out));}
      else out=tx(db,()=>{const result=r.fn(context);recordResult(result);return result;});
      if(out instanceof FileRaw){try{res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...out.headers});await pipeline(fs.createReadStream(out.download.file),res);}finally{await out.download.dispose();}return;}
      if (out instanceof Raw) return send(200, out.body, out.type, out.headers);
      send(200, JSON.stringify(out));
    } catch (e) {
      if(res.headersSent){res.destroy();return;}
      const st = e.status || 400;
      const errorBody={error:st>=500&&!(e instanceof OnboardingGatewayError)?'خطأ داخلي':e instanceof OnboardingGatewayError?safeAuthorityText(e.message):e.message};
      if(e instanceof OnboardingGatewayError&&e.details){
        const details=e.details, safeDetails={};
        if(typeof details.zatcaErrorCode==='string'&&/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(details.zatcaErrorCode))safeDetails.zatcaErrorCode=details.zatcaErrorCode;
        if(typeof details.zatcaErrorMessage==='string')safeDetails.zatcaErrorMessage=safeAuthorityText(details.zatcaErrorMessage);
        if(Array.isArray(details.zatcaValidationErrors))safeDetails.zatcaValidationErrors=details.zatcaValidationErrors.slice(0,10).map(safeAuthorityText);
        if(Array.isArray(details.zatcaWarningMessages))safeDetails.zatcaWarningMessages=details.zatcaWarningMessages.slice(0,10).map(safeAuthorityText);
        if(typeof details.stage==='string'&&['compliance','check','production','renewal'].includes(details.stage))safeDetails.stage=details.stage;
        if(details.stage==='compliance'&&['authority','transport'].includes(details.source))safeDetails.source=details.source;
        if(Object.keys(safeDetails).length)errorBody.details=safeDetails;
        if(Number.isInteger(details.httpStatus)&&details.httpStatus>=100&&details.httpStatus<=599)errorBody.httpStatus=details.httpStatus;
      }
      send(st,JSON.stringify(errorBody));
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  const syncTimer=setInterval(()=>{try{if(syncInfo(db).enabled)syncBranch(db).catch(()=>{});}catch{}},60000);syncTimer.unref();
  const reportingTimer=reportingIntervalMs&&complianceIssuanceInstance?setInterval(()=>{
    complianceIssuanceInstance.processQueue(db).then(result=>{
      for(const [operation,items] of Object.entries(result))for(const item of items)if(item.state==='error')console.error(`ZATCA ${operation} retry failed for invoice ${item.id}:`,item.reason);
    }).catch(error=>console.error('ZATCA compliance queue worker failed:',error));
  },reportingIntervalMs):null;
  reportingTimer?.unref();
  let refreshInProgress = false;
  const refreshVerification = async () => {
    if (closed || refreshInProgress) return;
    refreshInProgress = true;
    try { await refreshOperatingVerification(); }
    catch(error) { console.warn('[Certificate verification]', error?.code || 'verification-error'); }
    finally { refreshInProgress = false; }
  };
  const verificationTimer = reportingIntervalMs && refreshOperatingVerification ?
    setInterval(refreshVerification, 30_000) : null;
  if (verificationTimer) {
    verificationTimer.unref();
    server.once('listening', refreshVerification);
  }
  // Automatic nightly backup at 03:00 Riyadh time.
  let lastBackupDate='';
  const backupTimer=setInterval(()=>{
    try{
      const now=nowRiyadh();
      if(now.time>='03:00'&&now.time<'03:05'&&lastBackupDate!==now.date){
        lastBackupDate=now.date;
        const backupDir=path.join(path.dirname(dbFile),'..','backups');
        fs.mkdirSync(backupDir,{recursive:true});
        const dest=path.join(backupDir,'auto-'+now.date.replace(/-/g,'')+'.db');
        jobs.backup().then(({file,dispose})=>{
          fs.copyFileSync(file,dest);
          console.log('Auto-backup saved:',dest);
          try{
            const files=fs.readdirSync(backupDir).filter(f=>f.startsWith('auto-')&&f.endsWith('.db')).sort();
            while(files.length>30){const old=path.join(backupDir,files.shift());try{fs.unlinkSync(old);}catch{}}
          }catch{}
          dispose();
        }).catch(()=>{});
      }
    }catch{}
  },60000);backupTimer.unref();
  server.on('close',()=>{closed=true;clearInterval(syncTimer);clearInterval(backupTimer);if(reportingTimer)clearInterval(reportingTimer);
    if(verificationTimer)clearInterval(verificationTimer);});
  return { server, db };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.env.ALMUHTARIZ_DATA || process.env.SMARTZ_DATA || path.join(here, '..', 'data'));
  const release = releasePaths(root, process.env.ALMUHTARIZ_RELEASE_ENV);
  const data = release.data;
  const releaseOptions = { releaseEnvironment: release.environment, complianceCredentialsPath: release.credentials };
  const certPath = process.env.ALMUHTARIZ_TLS_CERT, keyPath = process.env.ALMUHTARIZ_TLS_KEY;
  if (Boolean(certPath) !== Boolean(keyPath)) throw Error('يلزم تحديد مسار الشهادة ومفتاحها معًا');
  const tls = certPath ? {cert:fs.readFileSync(certPath), key:fs.readFileSync(keyPath), minVersion:'TLSv1.2'} : undefined;
  const port = Number(process.env.PORT || 3000);
  const servers = [];
  // خادم HTTPS على جميع واجهات الشبكة للوصول من أجهزة LAN
  if (tls) {
    const { server: httpsServer } = createApp({ ...releaseOptions, dbFile: path.join(data, 'smartz.db'), licensePath: path.join(data, 'license.json'), tls });
    httpsServer.listen(port, '0.0.0.0', () => {
      console.log(`\nالمحترز للمحاسبة يعمل على HTTPS.`);
      for (const l of Object.values(os.networkInterfaces()).flat()) if (l.family === 'IPv4' && !l.internal) console.log(`عنوان الشبكة: https://${l.address}:${port} (استخدم الاسم أو العنوان المشمول في الشهادة)`);
    });
    servers.push(httpsServer);
  }
  // خادم HTTP فقط على localhost للجهاز الرئيسي
  const { server: httpServer } = createApp({ ...releaseOptions, dbFile: path.join(data, 'smartz.db'), licensePath: path.join(data, 'license.json'), tls: undefined, reportingIntervalMs:60000 });
  httpServer.listen(port + 1, '127.0.0.1', () => {
    console.log(`المحترز للمحاسبة يعمل على HTTP (محلي فقط): http://127.0.0.1:${port + 1}`);
  });
  servers.push(httpServer);
  process.on('SIGTERM', () => { for (const s of servers) s.close(); });
  process.on('SIGINT', () => { for (const s of servers) s.close(); });
}
