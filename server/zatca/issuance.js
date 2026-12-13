import { createHash } from 'node:crypto';
import {
  archiveSignedComplianceDocument,
  blockCredentialWork,
  claimComplianceWork,
  finalizeComplianceIssue,
  markComplianceSubmissionStarted,
  prepareComplianceIssue,
  recordComplianceCredentialStatus,
  resumeCrlBlockedWork,
  legacyCrlBlock,
  missingCrlBlock,
  incompleteChainBlock,
  recordClearanceAccepted,
  recordComplianceOutcome,
  releaseComplianceWork,
} from '../core.js';
import { extractZatcaQr } from './qr.js';
import { windowsRevocationReason } from './windows-certificate.js';

const xmlDigest = xml => createHash('sha256').update(xml, 'utf8').digest('base64');
const missingStampEvidence = 'تعذر إثبات حالة الشهادة قبل الختم الإلكتروني.';
const unknownStamp = (id, error) => ({
  id: Number(id), state: 'draft', reason: windowsRevocationReason(error.state === 'incomplete-chain' ?
    'سلسلة الثقة غير مكتملة؛ يلزم دليل تحقق موثوق قبل الختم المحلي.' : missingStampEvidence, error),
  code: error.code || 'revocation-unknown', ...(error.flags && { flags: error.flags }),
  ...(error.source && { source: error.source }),
});
class CredentialError extends Error {
  constructor(state, message, proof) {
    super(message);
    this.state = state;
    this.code = proof?.code;
    this.flags = proof?.flags;
    this.source = proof?.source;
  }
}
const definitiveCredentialFailure = error => error instanceof CredentialError && ['revoked','expired','mismatch'].includes(error.state);
const outcomeDetails = result => {
  const warnings=result.warnings??result.result?.validationResults?.warningMessages??[];
  return {...(result.reason?{reason:result.reason}:{}),...(warnings.length?{warnings}:{})};
};

function assertValidation(xml, result) {
  if (!result?.passed || result.xmlSha256 !== xmlDigest(xml)) {
    throw new Error('فشل التحقق الرسمي من ملف XML نفسه');
  }
  return result;
}

function responseSummary(result) {
  return JSON.stringify({
    state: result.state,
    httpStatus: result.httpStatus ?? null,
    clearanceStatus: result.result?.clearanceStatus ?? null,
    reportingStatus: result.result?.reportingStatus ?? null,
    warnings: result.warnings ?? result.result?.validationResults?.warningMessages ?? [],
    errors: result.result?.validationResults?.errorMessages ?? [],
    reason: result.reason ?? '',
  });
}

function decodeClearedInvoice(value) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('رد التخليص لا يتضمن XML معتمداً بصيغة Base64 صالحة');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('ترميز XML المعتمد غير صالح');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function requireDependencies({ signer, validateXml, transport, certificateStatus }) {
  if (typeof signer !== 'function' || typeof validateXml !== 'function' || typeof transport?.submit !== 'function' || typeof certificateStatus !== 'function') {
    throw new Error('مسار الإصدار يحتاج موفر توقيع ومدقق SDK وناقلًا وفاحص صلاحية شهادة مهيئين');
  }
}

export function createComplianceIssuance(dependencies) {
  requireDependencies(dependencies);
  const { signer, validateXml, transport, certificateStatus } = dependencies;

  const replayIfIssued = (db,id,error) => {
    if(db.prepare("SELECT 1 FROM invoices WHERE id=? AND status='issued'").get(id))return {id:Number(id),state:'issued',replayed:true};
    throw error;
  };

  async function checkCredential(db, purpose, invoice) {
    let supplied;
    try {
      supplied=await certificateStatus(purpose,invoice);
    } catch {
      supplied={state:'unavailable',message:'تعذر قراءة اعتماد التشغيل للتحقق منه'};
    }
    let state=['valid','expiring','expired','not-yet-valid','revoked','mismatch','unavailable','authorized',
      'verification-unavailable','incomplete-chain','invalid-evidence','unverified-offline-allowed'].includes(supplied?.state)?supplied.state:'unknown';
    const rawExpiry=supplied?.expiresAt??supplied?.expires_at??supplied?.validTo??null;
    let expiresAt=null;
    if(rawExpiry!==null){
      const timestamp=Date.parse(rawExpiry);
      if(Number.isFinite(timestamp))expiresAt=new Date(timestamp).toISOString();
      else if(['valid','expiring','authorized'].includes(state))state='unknown';
    }else if(['valid','expiring','authorized'].includes(state))state='unknown';
    if(state!=='revoked'&&expiresAt&&Date.parse(expiresAt)<=Date.now())state='expired';
    else if(state==='valid'&&expiresAt&&Date.parse(expiresAt)-Date.now()<=30*86400000)state='expiring';
    const message=windowsRevocationReason(String(supplied?.message||''), supplied).slice(0,1000);
    if(!supplied?.documentMismatch&&(purpose==='stamp'||state==='revoked'||state==='expired'||state==='mismatch')){
      recordComplianceCredentialStatus(db,{state:state==='authorized'?'unknown':state,expiresAt,message,scope:supplied?.scope});
    }
    if(['valid','expiring'].includes(state)||(purpose!=='stamp'&&state==='authorized')||
      (purpose==='stamp'&&state==='unverified-offline-allowed'&&expiresAt&&typeof supplied.stamp==='function'))return {stamp:supplied?.stamp};
    const reason=state==='revoked'?'الشهادة ملغاة أو موقوفة محليًا؛ أوقف استخدام الاعتماد':state==='expired'?'الشهادة منتهية؛ جددها قبل الإرسال':message||'حالة الشهادة غير مؤكدة؛ تعذر استخدام الاعتماد';
    throw new CredentialError(state,reason,supplied);
  }

  async function finalizeAcceptedClearance(db, id, xml) {
    const invoice = db.prepare('SELECT pih FROM invoices WHERE id=?').get(id);
    assertValidation(xml, await validateXml(xml, { operation: 'clearance-response', expectedPih: invoice?.pih }));
    try {
      finalizeComplianceIssue(db, id, { documentKind: 'cleared_xml', content: xml });
    } catch (error) {
      return replayIfIssued(db,id,error);
    }
    return { id: Number(id), state: 'issued', delivery: 'cleared' };
  }

  async function finalizeArchivedSimplified(db, id) {
    const archived = db.prepare("SELECT content,sha256 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(id);
    const invoice=db.prepare('SELECT qr,pih FROM invoices WHERE id=?').get(id);
    if (!archived || xmlDigest(archived.content) !== archived.sha256 || !invoice?.qr ||
        extractZatcaQr(archived.content) !== invoice.qr) {
      throw new Error('ملف XML الموقع أو QR النهائي غير مكتمل');
    }
    try {
      assertValidation(archived.content, await validateXml(archived.content, { operation: 'simplified-reporting', expectedPih: invoice.pih }));
    } catch (error) {
      releaseComplianceWork(db,id,{state:'blocked',reason:error.message});
      throw error;
    }
    try {
      finalizeComplianceIssue(db, id, { documentKind: 'signed_xml', content: archived.content, qr: invoice.qr });
    } catch (error) {
      return replayIfIssued(db,id,error);
    }
    return { id: Number(id), state: 'issued', delivery: 'signed', reporting: 'ready' };
  }

  async function issue(db, invoiceId) {
    const current = db.prepare('SELECT id,status,invoice_kind,environment,issuer_profile_id,hash FROM invoices WHERE id=?').get(invoiceId);
    if (!current) throw new Error('الفاتورة غير موجودة');
    if (current.status === 'issued') return { id: Number(invoiceId), state: 'issued', replayed: true };
    const queued=db.prepare('SELECT operation,state,last_error,next_attempt_at FROM regulatory_queue WHERE invoice_id=?').get(invoiceId);
    if(queued?.state==='sending')return{id:Number(invoiceId),state:'sending',replayed:true};
    const acceptedClearance=queued?.operation==='clearance'&&queued.state==='accepted';
    const signedDocument=queued?.operation==='reporting'&&Boolean(db.prepare("SELECT 1 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoiceId));
    const purpose=current.invoice_kind==='standard'?'clearance':signedDocument?'reporting':'stamp';
    const retryableBlock=queued?.state==='blocked'&&([legacyCrlBlock,missingCrlBlock].includes(queued.last_error)||
      (queued.operation==='reporting'&&queued.last_error===incompleteChainBlock));
    if((queued?.state==='blocked'&&!retryableBlock)||queued?.state==='rejected')return{id:Number(invoiceId),state:queued.state,reason:queued.last_error||'',replayed:true};
    if(queued?.state==='retry'&&queued.next_attempt_at&&Date.parse(queued.next_attempt_at)>Date.now())return{id:Number(invoiceId),state:'retry',retryAt:queued.next_attempt_at,replayed:true};
    // Prepare the stamp before allocating the invoice number and reserving its place in the chain.
    let stamp;
    if(!acceptedClearance&&(!signedDocument||retryableBlock)){
      try {
        ({ stamp } = await checkCredential(db,purpose,current));
        if(retryableBlock&&!resumeCrlBlockedWork(db,invoiceId,queued.operation)){
          return {id:Number(invoiceId),state:'blocked',reason:queued.last_error,replayed:true};
        }
      } catch(error) {
        if(purpose==='stamp'&&['unknown','verification-unavailable','incomplete-chain','invalid-evidence','not-yet-valid'].includes(error.state))return unknownStamp(invoiceId,error);
        if(purpose==='stamp'&&error.state==='unavailable')return{id:Number(invoiceId),state:'draft',reason:error.message,code:'credential-unavailable'};
        if(queued&&definitiveCredentialFailure(error))blockCredentialWork(db,invoiceId,queued.operation,`credential:${error.state}: ${error.message}`);
        throw error;
      }
    }

    let prepared;
    try {
      prepared = prepareComplianceIssue(db, Number(invoiceId));
    } catch (error) {
      return replayIfIssued(db,invoiceId,error);
    }
    if (prepared.state === 'blocked' || prepared.state === 'rejected') {
      throw new Error('مسار الامتثال متوقف؛ راجع حالة الطابور قبل إعادة المحاولة');
    }

    if (prepared.operation === 'clearance' && prepared.state === 'accepted') {
      const archived = db.prepare("SELECT content FROM invoice_documents WHERE invoice_id=? AND kind='cleared_xml'").get(invoiceId);
      if (!archived) throw new Error('استجابة التخليص المقبولة غير مؤرشفة');
      return finalizeAcceptedClearance(db, invoiceId, archived.content);
    }
    if(prepared.operation==='reporting'){
      const archived=db.prepare("SELECT 1 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoiceId);
      if(archived)return finalizeArchivedSimplified(db,invoiceId);
    }

    const claimed = claimComplianceWork(db, Number(invoiceId), prepared.operation);
    if (prepared.operation === 'reporting') {
      let signed;
      try {
        signed = await signer({ invoiceXml: claimed.candidate.content, invoice: prepared.invoice, invoiceHash: prepared.hash, uuid: prepared.uuid, stamp });
        if (!signed || typeof signed.xml !== 'string' || !signed.xml || signed.invoiceHash !== prepared.hash || typeof signed.qr !== 'string' || !signed.qr) {
          throw new Error('نتيجة التوقيع لا تطابق بصمة المرشح أو لا تتضمن QR');
        }
        assertValidation(signed.xml, await validateXml(signed.xml, { operation: 'simplified-reporting', expectedPih: claimed.invoice.pih }));
        if (extractZatcaQr(signed.xml) !== signed.qr) throw new Error('رمز QR لا يطابق XML الموقع النهائي');
      } catch (error) {
        const noEvidence=['unknown','verification-unavailable','incomplete-chain','invalid-evidence','not-yet-valid'].includes(error.state)||
          ['revocation-unknown','crl-missing','issuer-missing'].includes(error.code);
        if (db.prepare("SELECT state FROM regulatory_queue WHERE invoice_id=?").get(invoiceId)?.state === 'sending') {
          const reason=error.state==='incomplete-chain'?incompleteChainBlock:
            definitiveCredentialFailure(error)?`credential:${error.state}: ${error.message}`:windowsRevocationReason(error.message,error);
          releaseComplianceWork(db,invoiceId,{state:noEvidence?'retry':'blocked',reason});
        }
        if(noEvidence)return unknownStamp(invoiceId,error);
        throw error;
      }
      try {
        archiveSignedComplianceDocument(db,invoiceId,{content:signed.xml,qr:signed.qr,revocationAtStamp:signed.revocationAtStamp});
      } catch (error) {
        releaseComplianceWork(db, invoiceId, { state: 'retry', reason: error.message });
        throw error;
      }
      return finalizeArchivedSimplified(db,invoiceId);
    }

    let officialValidation;
    try {
      await checkCredential(db,'clearance',claimed.invoice);
      officialValidation = assertValidation(claimed.candidate.content, await validateXml(claimed.candidate.content, { operation: 'standard-clearance', expectedPih: claimed.invoice.pih }));
    } catch (error) {
      if (db.prepare("SELECT state FROM regulatory_queue WHERE invoice_id=?").get(invoiceId)?.state === 'sending') releaseComplianceWork(db, invoiceId, { state: 'blocked', reason: error.message });
      throw error;
    }

    let result;
    try {
      markComplianceSubmissionStarted(db,invoiceId);
      result = await transport.submit({
        operation: 'clearance',
        environment: claimed.invoice.environment,
        uuid: prepared.uuid,
        invoiceHash: prepared.hash,
        xml: claimed.candidate.content,
        officialValidation,
      });
    } catch (error) {
      recordComplianceOutcome(db, invoiceId, { state: 'blocked', startedAt: claimed.startedAt, reason: 'transport: '+error.message });
      throw error;
    }
    if (!result || !['accepted', 'blocked', 'retry', 'rejected'].includes(result.state)) {
      const error = new Error('نتيجة التخليص غير معروفة؛ أُوقف الإكمال الآلي');
      recordComplianceOutcome(db, invoiceId, { state: 'blocked', startedAt: claimed.startedAt, reason: 'transport: '+error.message });
      throw error;
    }
    if (result.state !== 'accepted') {
      recordComplianceOutcome(db, invoiceId, {
        state: result.state,
        startedAt: claimed.startedAt,
        reason: result.reason || '',
        responseCode: result.httpStatus ?? null,
        responseSummary: responseSummary(result),
        retryAfter: result.retryAfter,
      });
      return { id: Number(invoiceId), state: result.state, ...outcomeDetails(result) };
    }

    let clearedXml;
    try {
      clearedXml = decodeClearedInvoice(result.result?.clearedInvoice);
      db.prepare('INSERT OR IGNORE INTO clearance_response_archive(invoice_id,xml_sha256,xml,received_at) VALUES(?,?,?,?)')
        .run(invoiceId,xmlDigest(clearedXml),clearedXml,new Date().toISOString());
      recordClearanceAccepted(db, invoiceId, {
        startedAt: claimed.startedAt,
        responseCode: result.httpStatus ?? null,
        responseSummary: responseSummary(result),
        clearedXml,
      });
    } catch (error) {
      recordComplianceOutcome(db, invoiceId, {
        state: 'blocked',
        startedAt: claimed.startedAt,
        reason: 'transport: '+error.message,
        responseCode: result.httpStatus ?? null,
        responseSummary: responseSummary(result),
      });
      throw error;
    }
    return {...await finalizeAcceptedClearance(db, invoiceId, clearedXml),...outcomeDetails(result)};
  }

  async function reportReady(db, { limit = 20 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('حد الدفعة يجب أن يكون من 1 إلى 100');
    const now = new Date().toISOString();
    const nowMs = Date.now();
    // الفواتير المبسطة يجب إبلاغها خلال 24 ساعة من الإصدار
    const rows = db.prepare(`SELECT q.invoice_id, i.issue_date, i.issue_time, i.environment, i.issuer_profile_id, i.hash FROM regulatory_queue q
      JOIN invoices i ON i.id=q.invoice_id
      WHERE q.operation='reporting' AND (q.state IN ('ready','retry') OR (q.state='blocked' AND q.last_error IN (?,?,?))) AND i.status='issued'
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at<=?) ORDER BY (q.state='blocked'),i.id LIMIT ?`).all(missingCrlBlock,legacyCrlBlock,incompleteChainBlock,now,limit);
    const results = [];
    for (const invoice of rows) {
      const { invoice_id: invoiceId, issue_date, issue_time } = invoice;
      const issuedAt = Date.parse(issue_date && issue_time ? issue_date+'T'+issue_time+'+03:00' : '');
      const lateWarning = nowMs - issuedAt >= 86400000
        ? '\u062a\u062c\u0627\u0648\u0632\u062a \u0627\u0644\u0641\u0627\u062a\u0648\u0631\u0629 \u0645\u0647\u0644\u0629 \u0627\u0644\u0625\u0628\u0644\u0627\u063a (24 \u0633\u0627\u0639\u0629)\u061b \u0631\u0627\u062c\u0639 \u0625\u062e\u0637\u0627\u0631 \u0627\u0644\u062a\u0639\u0637\u0644 \u0644\u062f\u0649 \u0627\u0644\u0647\u064a\u0626\u0629.'
        : null;
      try {
        await checkCredential(db,'reporting',invoice);
        const queued=db.prepare('SELECT state,last_error FROM regulatory_queue WHERE invoice_id=?').get(invoiceId);
        if(queued?.state==='blocked'&&!resumeCrlBlockedWork(db,invoiceId,'reporting'))continue;
        const claimed = claimComplianceWork(db, invoiceId, 'reporting');
        const signed = db.prepare("SELECT content,sha256 FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(invoiceId);
        if (!signed || xmlDigest(signed.content) !== signed.sha256) {
          releaseComplianceWork(db, invoiceId, { state: 'blocked', reason: 'ملف XML الموقع مفقود أو تغيرت بصمته' });
          throw new Error(`ملف XML الموقع غير صالح للفواتورة ${invoiceId}`);
        }
        let officialValidation;
        try {
          officialValidation = assertValidation(signed.content, await validateXml(signed.content, { operation: 'simplified-reporting', expectedPih: claimed.invoice.pih }));
        } catch (error) {
          releaseComplianceWork(db, invoiceId, { state: 'blocked', reason: error.message });
          throw error;
        }
        let result;
        try {
          markComplianceSubmissionStarted(db,invoiceId);
          result = await transport.submit({
            operation: 'reporting',
            environment: claimed.invoice.environment,
            uuid: claimed.invoice.uuid,
            invoiceHash: claimed.invoice.hash,
            xml: signed.content,
            officialValidation,
          });
        } catch (error) {
          recordComplianceOutcome(db, invoiceId, { state: 'retry', startedAt: claimed.startedAt, reason: error.message, responseSummary: lateWarning || '' });
          throw error;
        }
        if (!result || !['accepted', 'blocked', 'retry', 'rejected'].includes(result.state)) {
          const error = new Error('نتيجة الإبلاغ غير معروفة؛ أُوقف الإكمال الآلي');
          recordComplianceOutcome(db, invoiceId, { state: 'rejected', startedAt: claimed.startedAt, reason: error.message });
          throw error;
        }
        if (lateWarning) result = { ...result, warnings:[...(result.warnings ?? result.result?.validationResults?.warningMessages ?? []),lateWarning] };
        recordComplianceOutcome(db, invoiceId, {
          state: result.state,
          startedAt: claimed.startedAt,
          reason: result.reason || '',
          responseCode: result.httpStatus ?? null,
          responseSummary: responseSummary(result),
          retryAfter: result.retryAfter,
        });
        results.push({ id: Number(invoiceId), state: result.state, ...outcomeDetails(result) });
      } catch (error) {
        if(definitiveCredentialFailure(error))blockCredentialWork(db,invoiceId,'reporting',`credential:${error.state}: ${error.message}`);
        results.push({id:Number(invoiceId),state:'error',reason:error.message});
      }
    }
    return results;
  }

  async function retryClearances(db,{limit=20}={}) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('حد الدفعة يجب أن يكون من 1 إلى 100');
    const now=new Date().toISOString();
    const rows=db.prepare(`SELECT q.invoice_id FROM regulatory_queue q JOIN invoices i ON i.id=q.invoice_id
      WHERE q.operation='clearance' AND (q.state IN ('ready','retry','accepted') OR (q.state='blocked' AND q.last_error IN (?,?))) AND i.status='draft'
      AND (q.next_attempt_at IS NULL OR q.next_attempt_at<=?) ORDER BY (q.state='blocked'),i.id LIMIT ?`).all(missingCrlBlock,legacyCrlBlock,now,limit);
    const results=[];
    for(const {invoice_id:invoiceId} of rows){
      try{results.push(await issue(db,invoiceId));}
      catch(error){results.push({id:Number(invoiceId),state:'error',reason:error.message});}
    }
    return results;
  }

  async function processQueue(db,{limit=20}={}) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('حد الدفعة يجب أن يكون من 1 إلى 100');
    const resumeReporting = async () => {
      const reserved = db.prepare(`SELECT q.invoice_id FROM regulatory_queue q JOIN invoices i ON i.id=q.invoice_id
        WHERE q.operation='reporting' AND ((q.state='blocked' AND q.last_error IN (?,?,?))
          OR (q.state='retry' AND q.last_error=?))
        AND i.status='draft' AND i.number IS NOT NULL AND i.icv IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM regulatory_attempts a WHERE a.invoice_id=i.id
          AND (a.response_code IS NULL OR a.response_code<>429 OR a.outcome<>'retry'))
        ORDER BY i.icv LIMIT ?`).all(missingCrlBlock,legacyCrlBlock,incompleteChainBlock,incompleteChainBlock,limit);
      for (const {invoice_id:id} of reserved) {
        try { await issue(db,id); }
        catch (error) { console.error(`ZATCA stamp recovery failed for invoice ${id}:`,error.message); }
      }
      return reportReady(db,{limit});
    };
    const [clearance,reporting]=await Promise.allSettled([retryClearances(db,{limit}),resumeReporting()]);
    const result=entry=>entry.status==='fulfilled'?entry.value:[{state:'error',reason:entry.reason.message}];
    return {clearance:result(clearance),reporting:result(reporting)};
  }

  async function reconcileClearance(db,id,{clearedXml,reference,userId}) {
    const invoice = db.prepare("SELECT i.pih,i.status,q.state,q.last_error FROM invoices i JOIN regulatory_queue q ON q.invoice_id=i.id WHERE i.id=? AND q.operation='clearance'").get(id);
    if (!invoice || invoice.status !== 'draft' || invoice.state !== 'blocked' || !invoice.last_error.startsWith('transport:')) {
      throw new Error('This clearance does not require reconciliation');
    }
    assertValidation(clearedXml,await validateXml(clearedXml,{operation:'clearance-response',expectedPih:invoice.pih}));
    recordClearanceAccepted(db,id,{startedAt:new Date().toISOString(),clearedXml,reconciliation:true,
      responseSummary:JSON.stringify({source:'authority-clearance-reconciliation',reference,actor:userId})});
    return finalizeAcceptedClearance(db,id,clearedXml);
  }

  return { issue, reportReady, retryClearances, processQueue, reconcileClearance };
}
