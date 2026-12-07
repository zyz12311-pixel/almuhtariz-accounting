import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INIT_HASH } from './core.js';

const items = [
  ['standard-invoice', 'فاتورة ضريبية — 388', 'محلي ورسمي'],
  ['standard-credit-note', 'إشعار دائن ضريبي — 381', 'محلي ورسمي'],
  ['standard-debit-note', 'إشعار مدين ضريبي — 383', 'محلي ورسمي'],
  ['simplified-invoice', 'فاتورة مبسطة — 388', 'محلي ورسمي'],
  ['simplified-credit-note', 'إشعار دائن مبسط — 381', 'محلي ورسمي'],
  ['simplified-debit-note', 'إشعار مدين مبسط — 383', 'محلي ورسمي'],
  ['xml-hash', 'تطابق بصمة XML مع SDK', 'رسمي'],
  ['digital-signature', 'التحقق من التوقيع الرقمي', 'محلي ورسمي'],
  ['qr-code', 'التحقق من QR', 'محلي ورسمي'],
  ['icv-pih', 'تسلسل ICV وPIH', 'محلي ورسمي'],
  ['concurrent-issuance', 'اختبار الإصدار المتزامن', 'محلي'],
  ['network-interruption', 'اختبار انقطاع الاتصال', 'محلي'],
  ['certificate-expiry', 'اختبار الشهادة المنتهية والملغاة', 'محلي'],
  ['backup-restore', 'اختبار النسخ والاستعادة', 'محلي'],
  ['entity-isolation', 'اختبار استقلال منشأتين', 'محلي'],
  ['accounting-regression', 'إعادة الاختبارات المحاسبية الشاملة', 'محلي'],
].map(([id, label, scope]) => Object.freeze({ id, label, scope, status: 'pending', evidence: null }));

const documentKeys = new Map([
  ['standard-invoice', '388:01'],
  ['standard-credit-note', '381:01'],
  ['standard-debit-note', '383:01'],
  ['simplified-invoice', '388:02'],
  ['simplified-credit-note', '381:02'],
  ['simplified-debit-note', '383:02'],
]);

const engineeringIds = new Set(['concurrent-issuance','network-interruption','certificate-expiry','backup-restore','entity-isolation','accounting-regression']);
const root = fileURLToPath(new URL('../',import.meta.url));

export function acceptanceRuntimeDigest() {
  const digest = createHash('sha256');
  const files = ['package.json',...['server','web'].flatMap(dir =>
    fs.readdirSync(path.join(root,dir),{recursive:true,withFileTypes:true})
      .filter(entry=>entry.isFile() && !entry.parentPath.includes(path.sep+'java'+path.sep+'build'))
      .map(entry=>path.relative(root,path.join(entry.parentPath,entry.name)).split(path.sep).join('/')))].sort();
  for (const file of files) digest.update(JSON.stringify([file,createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')]));
  return digest.digest('hex');
}

function trustedEngineeringEvidence() {
  const evidenceFile=process.env.ZATCA_ACCEPTANCE_EVIDENCE;
  const keyFile=process.env.ZATCA_ACCEPTANCE_PUBLIC_KEY;
  if (!evidenceFile || !keyFile) return null;
  try {
    const {payload,signature}=JSON.parse(fs.readFileSync(evidenceFile,'utf8'));
    if(typeof payload!=='string'||typeof signature!=='string')return null;
    const key=createPublicKey(fs.readFileSync(keyFile));
    if(key.asymmetricKeyType!=='ed25519'||!verify(null,Buffer.from(payload,'utf8'),key,Buffer.from(signature,'base64')))return null;
    const report=JSON.parse(payload);
    if(report.environment!=='isolated' || report.runtimeDigest!==acceptanceRuntimeDigest())return null;
    const directory=fs.realpathSync(path.dirname(evidenceFile));
    const matching={};
    for(const id of engineeringIds){
      const result=report.items?.[id];
      if(!result || !['passed','failed'].includes(result.status) || !Number.isFinite(Date.parse(result.checkedAt)) ||
        typeof result.detail!=='string' || !Array.isArray(result.proofs) || !result.proofs.length || result.proofs.length>30)continue;
      const verified=result.proofs.every(proof=>{
        if(!/^[a-z0-9][a-z0-9_.-]{0,119}$/i.test(proof?.file||'')||!(/^[a-f0-9]{64}$/i.test(proof?.sha256||'')))return false;
        const file=fs.realpathSync(path.join(directory,proof.file));
        return path.dirname(file)===directory && fs.statSync(file).size<=64*1024*1024 &&
          createHash('sha256').update(fs.readFileSync(file)).digest('hex')===proof.sha256.toLowerCase();
      });
      if(verified)matching[id]=result;
    }
    return matching;
  } catch { return null; }
}

export function complianceAcceptance({ db, credential, environment } = {}) {
  const requestID = credential?.requestID;
  if (!db || !requestID || credential.environment !== environment) {
    return { total: items.length, passed: 0, pending: items.length, failed: 0, items };
  }
  const read = db.prepare('SELECT value FROM compliance_state WHERE key=?');
  const storedBatch = read.get(`compliance_batch_${requestID}_${environment}`)?.value;
  let batch;
  let checks;
  let bundle;
  try {
    batch = JSON.parse(storedBatch || 'null');
    checks = JSON.parse(read.get('onboarding_checks')?.value || 'null');
  } catch {
    return { total: items.length, passed: 0, pending: items.length, failed: 0, items };
  }
  if (batch?.complianceRequestID !== requestID || batch.environment !== environment ||
      !Array.isArray(batch.documents) || !checks) {
    return { total: items.length, passed: 0, pending: items.length, failed: 0, items };
  }
  try {
    bundle = JSON.parse(read.get(`acceptance_evidence_${requestID}_${environment}`)?.value || 'null');
  } catch {
    bundle = null;
  }
  const batchDigest = createHash('sha256').update(storedBatch).digest('hex');
  const testEvidence = environment === 'sandbox' && bundle?.environment === environment &&
    bundle.batchDigest === batchDigest ? bundle.items : null;
  const standardKeys = ['388:01','381:01','383:01'];
  const simplifiedKeys = ['388:02','381:02','383:02'];
  let lockedScope;
  try { lockedScope = JSON.parse(read.get('csr_config')?.value || 'null')?.invoiceType; } catch { lockedScope = null; }
  const requiredKeys = /^(1000|0100|1100)$/.test(lockedScope) ? [
    ...(lockedScope[0] === '1' ? standardKeys : []),
    ...(lockedScope[1] === '1' ? simplifiedKeys : []),
  ] : [];
  const documentsInScope = requiredKeys.map(key=>batch.documents.filter(doc=>doc?.key===key));
  const completeScope = documentsInScope.length > 0 && documentsInScope.every(matches=>matches.length===1);
  const orderedDocuments = completeScope ? documentsInScope.flat() : [];
  const sdkEvidence = (document, required) => {
    const check = checks[document.key];
    const sdk = check?.sdk;
    if (!check?.passed || check.environment !== environment || check.requestID !== requestID || check.uuid !== document.uuid ||
        check.invoiceHash !== document.invoiceHash || sdk?.invoiceHash !== document.invoiceHash ||
        typeof document.xml !== 'string' || !Number.isFinite(Date.parse(sdk?.validatedAt))) return false;
    const digest = createHash('sha256').update(document.xml,'utf8').digest('base64');
    return sdk.xmlSha256 === digest && Array.isArray(sdk.checks) &&
      required.every(name=>sdk.checks.some(row=>row.check===name && row.result==='PASSED'));
  };
  const sdkChecks = {'xml-hash':['XSD','EN','KSA'],'digital-signature':['SIGNATURE'],'qr-code':['QR'],'icv-pih':['PIH']};
  const requiresVerifiedEvidence = environment === 'production' || environment === 'simulation';
  const engineeringEvidence = requiresVerifiedEvidence ? trustedEngineeringEvidence() : null;
  const scopedItems = requiresVerifiedEvidence && requiredKeys.length ? items.filter(item=>{
    const key=documentKeys.get(item.id);
    return key ? requiredKeys.includes(key) : lockedScope !== '1000' || !['digital-signature','qr-code'].includes(item.id);
  }) : items;
  const evaluated = scopedItems.map(item => {
    const key = documentKeys.get(item.id);
    if (!key) {
      if (requiresVerifiedEvidence && sdkChecks[item.id]) {
        const targets = ['digital-signature','qr-code'].includes(item.id)
          ? orderedDocuments.filter(doc=>doc.key.endsWith(':02')) : orderedDocuments;
        if (targets.length && targets.every((doc,index)=>sdkEvidence(doc,sdkChecks[item.id]) &&
            (item.id !== 'icv-pih' || checks[doc.key].sdk.expectedPih === (index === 0 ? INIT_HASH : targets[index-1].invoiceHash)))) {
          return { ...item, status:'passed', evidence:{source:'official-sdk',environment,
            documents:targets.map(doc=>({uuid:doc.uuid,xmlSha256:checks[doc.key].sdk.xmlSha256,checkedAt:checks[doc.key].sdk.validatedAt}))} };
        }
        return item;
      }
      const result = requiresVerifiedEvidence ? engineeringEvidence?.[item.id] : testEvidence?.[item.id];
      if (!result || !['passed','failed'].includes(result.status) ||
          !Number.isFinite(Date.parse(result.checkedAt)) || typeof result.detail !== 'string' ||
          !Array.isArray(result.proofs) || !result.proofs.length ||
          !result.proofs.every(proof => typeof proof?.file === 'string' && /^[a-z0-9_.-]{1,120}$/i.test(proof.file) &&
            /^[a-f0-9]{64}$/i.test(proof.sha256))) return item;
      return { ...item, status: result.status, evidence: {
        source: 'acceptance-test-run', environment: requiresVerifiedEvidence ? 'isolated' : environment, checkedAt: result.checkedAt,
        detail: result.detail, proofs: result.proofs,
      } };
    }
    const documents = batch.documents.filter(document => document?.key === key);
    const document = documents[0];
    const check = checks[key];
    if (documents.length !== 1 || !check || check.requestID !== requestID ||
        !document.uuid || document.uuid !== check.uuid ||
        !document.invoiceHash || document.invoiceHash !== check.invoiceHash ||
        !Number.isFinite(Date.parse(check.checked_at))) return item;
    if (requiresVerifiedEvidence && (check.environment !== environment ||
        (check.passed && !sdkEvidence(document,['XSD','EN','KSA','PIH'])))) return item;
    const passed = check.passed === true && ['PASS', 'WARNING'].includes(check.status);
    return { ...item, status: passed ? 'passed' : 'failed', evidence: {
      source: 'zatca-onboarding-check', environment, checkedAt: check.checked_at,
      result: ['PASS', 'WARNING', 'ERROR'].includes(check.status) ? check.status : 'UNKNOWN',
    } };
  });
  const passed = evaluated.filter(item => item.status === 'passed').length;
  const failed = evaluated.filter(item => item.status === 'failed').length;
  return { total: scopedItems.length, passed, failed, pending: scopedItems.length - passed - failed, items: evaluated };
}
