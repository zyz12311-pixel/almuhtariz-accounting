const BASES={production:'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',sandbox:'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',simulation:'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation'};

function messages(values=[]){return (Array.isArray(values)?values:[]).slice(0,100).map(value=>String(typeof value==='string'?value:value?.message||value?.error||JSON.stringify(value)||'').slice(0,500)).filter(Boolean);}

function extractZatcaDetails(body){
  if(!body||typeof body!=='object')return{};
  const safe={};
  if(typeof body.errorCode==='string')safe.errorCode=body.errorCode;
  if(typeof body.error_code==='string')safe.errorCode=safe.errorCode||body.error_code;
  if(typeof body.code==='string')safe.errorCode=safe.errorCode||body.code;
  if(typeof body.errorMessage==='string')safe.errorMessage=body.errorMessage;
  if(typeof body.error_message==='string')safe.errorMessage=safe.errorMessage||body.error_message;
  if(typeof body.message==='string'&&!safe.errorMessage)safe.errorMessage=body.message;
  if(typeof body.error==='string'&&!safe.errorMessage)safe.errorMessage=body.error;
  if(Array.isArray(body.errors)){
    safe.validationErrors=messages(body.errors.map(e=>e&&(e.message||e.error||JSON.stringify(e))));
    safe.errorCode=safe.errorCode||(body.errors[0]&&body.errors[0].code);
  }
  if(body.validationResults){
    safe.validationErrors=(safe.validationErrors||[]).concat(messages(body.validationResults.errorMessages));
    safe.warningMessages=(safe.warningMessages||[]).concat(messages(body.validationResults.warningMessages));
  }
  if(body.details&&typeof body.details==='object'){
    if(typeof body.details.errorCode==='string')safe.errorCode=safe.errorCode||body.details.errorCode;
    if(typeof body.details.errorMessage==='string')safe.errorMessage=safe.errorMessage||body.details.errorMessage;
    if(Array.isArray(body.details.validationErrors))safe.validationErrors=(safe.validationErrors||[]).concat(messages(body.details.validationErrors));
    if(Array.isArray(body.details.warningMessages))safe.warningMessages=(safe.warningMessages||[]).concat(messages(body.details.warningMessages));
  }
  safe.validationErrors=[...new Set(safe.validationErrors||[])].slice(0,100);
  safe.warningMessages=[...new Set(safe.warningMessages||[])].slice(0,100);
  return safe;
}

export function redactLogText(value){
  return String(value??'')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,'[REDACTED]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/gi,'[REDACTED]')
    .replace(/\b(otp|secret|binarySecurityToken|privateKey|accessToken|authorization|password)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,'$1=[REDACTED]')
    .replace(/\b\d{6}\b/g,'[REDACTED]')
    .replace(/[A-Za-z0-9+/_=-]{96,}/g,'[REDACTED]')
    .slice(0,500);
}
function safeLogEntry(environment,operation,httpStatus,state,errorCode,errorMessage){
  return{
    timestamp:new Date().toISOString(),
    environment,
    operation,
    httpStatus:httpStatus||null,
    state,
    errorCode:typeof errorCode==='string'&&/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(errorCode)?errorCode:null,
    errorMessage:typeof errorMessage==='string'?redactLogText(errorMessage):null,
  };
}

function revokedAuthenticationResponse(body, status) {
  const code = body?.errorCode ?? body?.error_code ?? body?.code ?? body?.details?.errorCode;
  const errors = Array.isArray(body?.errors) ? body.errors.map(error=>error?.code) : [];
  const normalized = [code,...errors].filter(value=>typeof value==='string')
    .map(value=>value.toLowerCase().replaceAll('_', '-')).find(value=>
      ['authentication-certificate-revoked','csid-revoked'].includes(value) ||
      ((status === 401 || status === 403) && value === 'certificate-revoked'));
  return normalized ? {state:'blocked',reason:'credential:revoked: أكدت الهيئة إلغاء اعتماد المصادقة',
    httpStatus:status,errorCode:normalized,credentialRevoked:true} : null;
}

export function createTransport({environment='simulation',binarySecurityToken,secret,fetchImpl=globalThis.fetch}){
  if(!Object.hasOwn(BASES,environment))throw Error('بيئة الهيئة غير صالحة');
  if(environment!=='simulation'&&(!binarySecurityToken||!secret))throw Error('شهادة الجهاز وبيانات مصادقته غير مهيأة');
  const base=BASES[environment];
  const connectionLog=[];
  const recordConnectionLog=entry=>{connectionLog.push(entry);if(connectionLog.length>200)connectionLog.shift();};
  return {
   async submit({operation,uuid,invoiceHash,xml,officialValidation}){
     if(!['reporting','clearance'].includes(operation))throw Error('نوع الإرسال غير صالح');
     if(!officialValidation?.passed||officialValidation.xmlSha256!==await sha256(xml))throw Error('يجب التحقق الرسمي من نفس XML الموقّع قبل الإرسال');
      const headers={'Content-Type':'application/json','Accept':'application/json','Accept-Language':'en','Accept-Version':'V2','Authorization':'Basic '+Buffer.from(binarySecurityToken+':'+secret).toString('base64')};if(operation==='clearance')headers['Clearance-Status']='1';if(environment==='sandbox'&&operation==='reporting')headers['Clearance-Status']='1';
     let response;try{response=await fetchImpl(base+'/invoices/'+operation+'/single',{method:'POST',headers,body:JSON.stringify({uuid,invoiceHash,invoice:Buffer.from(xml,'utf8').toString('base64')}),redirect:'manual',signal:AbortSignal.timeout(30000)});}catch(error){
      const timeout=error.name==='TimeoutError'||error.cause?.name==='TimeoutError'||error.code==='ETIMEDOUT';
      const state=operation==='reporting'?'retry':'blocked';
      const entry=safeLogEntry(environment,operation,null,state,error.code||error.name,timeout?'انتهت مهلة الاتصال بالهيئة':'انقطع الاتصال بالهيئة');
      recordConnectionLog(entry);
      return{state,reason:(operation==='clearance'?'transport: ':'')+(timeout?'انتهت مهلة الاتصال بالهيئة؛ يجب تسوية نتيجة الطلب قبل إعادته':'انقطع الاتصال بالهيئة؛ يجب تسوية نتيجة الطلب قبل إعادته'),errorCode:error.code||error.name};
     }
     if(response.status===401||response.status===403){
      let body;
      try { body=await response.json(); } catch { /* Ordinary authentication failure. */ }
      const revoked = revokedAuthenticationResponse(body,response.status);
      if (revoked) return revoked;
      const entry=safeLogEntry(environment,operation,response.status,'blocked',null,`auth: رفضت الهيئة المصادقة (${response.status})`);
      recordConnectionLog(entry);
      return{state:'blocked',reason:`auth: رفضت الهيئة المصادقة (${response.status})؛ تحقق من الشهادة وبياناتها`,httpStatus:response.status};
     }
     if(response.status===409){
      let body;
      try{body=await response.json();}catch{}
      const revoked = revokedAuthenticationResponse(body,response.status);
      if (revoked) return revoked;
      const details=extractZatcaDetails(body);
      const state = operation === 'clearance' ? 'blocked' : 'rejected';
      const reason = (state === 'blocked' ? 'transport: ' : '') + (details.errorMessage||`رفضت الهيئة الطلب بسبب تعارض (HTTP 409)${details.errorCode?'; ZATCA: '+details.errorCode:''}`);
      const entry=safeLogEntry(environment,operation,response.status,state,details.errorCode,reason);
      recordConnectionLog(entry);
      return{state,reason,httpStatus:response.status,errorCode:details.errorCode,result:details,warnings:details.warningMessages};
     }
     let result;
     try {
       result = await response.json();
       if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid authority response');
     } catch {
       const uncertain = response.status >= 500 || (response.status >= 200 && response.status < 300);
       const state = response.status === 429 ? 'retry' : uncertain ? (operation === 'clearance' ? 'blocked' : 'retry') : 'rejected';
       const reason = (state === 'blocked' ? 'transport: ' : '') + 'رد غير قابل للقراءة من الهيئة';
       recordConnectionLog(safeLogEntry(environment,operation,response.status,state,null,reason));
       return {state,reason,httpStatus:response.status};
     }
     const details=extractZatcaDetails(result);
     const errors=messages(details.validationErrors||result.validationResults?.errorMessages),warnings=messages(details.warningMessages||result.validationResults?.warningMessages);
     if (response.status>=400 && response.status<500) {
       const revoked = revokedAuthenticationResponse(result,response.status);
       if (revoked) return revoked;
     }
     if(response.status===429||response.status>=500)return{state:response.status===429||operation==='reporting'?'retry':'blocked',reason:(operation==='clearance'&&response.status>=500?'transport: ':'')+`استجابة مؤقتة من الهيئة (${response.status})`,httpStatus:response.status,result,warnings};
     if(response.status<200||response.status>=300){
      const entry=safeLogEntry(environment,operation,response.status,'rejected',details.errorCode,details.errorMessage||`رفضت الهيئة الطلب (HTTP ${response.status})`);
      recordConnectionLog(entry);
      return{state:'rejected',reason:details.errorMessage||errors.join('؛ ')||`رفضت الهيئة الطلب (HTTP ${response.status})`,httpStatus:response.status,errorCode:details.errorCode,result,warnings};
     }
     const accepted=operation==='reporting'?result.reportingStatus==='REPORTED':result.clearanceStatus==='CLEARED'&&Boolean(result.clearedInvoice);
     if(operation==='clearance' && !errors.length &&
        (result.clearanceStatus==='CLEARED' && !result.clearedInvoice || !result.clearanceStatus)){
       return{state:'blocked',reason:'transport: Clearance response requires reconciliation',httpStatus:response.status,result,warnings};
     }
     if(!accepted||errors.length){
      const entry=safeLogEntry(environment,operation,response.status,'rejected',details.errorCode,details.errorMessage||errors.join('؛ ')||'لم تؤكد الهيئة حالة القبول المتوقعة');
      recordConnectionLog(entry);
      return{state:'rejected',reason:details.errorMessage||errors.join('؛ ')||'لم تؤكد الهيئة حالة القبول المتوقعة',httpStatus:response.status,errorCode:details.errorCode,result,warnings};
     }
     const entry=safeLogEntry(environment,operation,response.status,'accepted',null,null);
     recordConnectionLog(entry);
     return{state:'accepted',httpStatus:response.status,result,warnings};
    },
    getConnectionLog(){return connectionLog.map(entry=>({...entry}));}
  };
}
async function sha256(xml){const {createHash}=await import('node:crypto');return createHash('sha256').update(xml).digest('base64');}

export class OnboardingGatewayError extends Error {
  constructor(message, status, httpStatus, details = {}) {
    super(message);
    this.status = status;
    this.httpStatus = httpStatus;
    this.details = details; // Contains ZATCA error details: errorCode, errorMessage, stage, timestamp, etc.
    this.isLocalConflict = details.isLocalConflict === true;
    this.isExternalConflict = details.isExternalConflict === true;
  }
}

function onboardingRejection(stage, status, zatcaDetails = {}) {
  const safeCode = typeof zatcaDetails.errorCode === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(zatcaDetails.errorCode) ? zatcaDetails.errorCode : '';
  const code = ` (HTTP ${status}${safeCode ? '; ZATCA: ' + safeCode : ''})`;
  const timestamp = new Date().toISOString();
  const baseDetails = {
    stage,
    httpStatus: status,
    timestamp,
    zatcaErrorCode: zatcaDetails.errorCode,
    zatcaErrorMessage: zatcaDetails.errorMessage,
    zatcaValidationErrors: zatcaDetails.validationErrors,
    zatcaWarningMessages: zatcaDetails.warningMessages,
    ...(['compliance', 'check'].includes(stage) ? {source: 'authority'} : {}),
  };

  if ([400, 401, 403, 409, 422].includes(status)) {
    // Classify 409 based on ZATCA error code (primary) and message (fallback)
    // ZATCA error codes for external conflicts (duplicate CSID/certificate):
    // - DUPLICATE_CSR, DUPLICATE_CERTIFICATE, CSID_ALREADY_EXISTS, etc.
    // Local conflicts (credential mismatch, missing data) don't have specific ZATCA codes
    const zatcaErrorCode = zatcaDetails.zatcaErrorCode || zatcaDetails.errorCode || '';
    const isExternalConflictCode = /DUPLICATE|ALREADY_EXISTS|CSID.*EXIST|CERTIFICATE.*EXIST/i.test(zatcaErrorCode);
    
    const errorMessage = zatcaDetails.errorMessage || '';
    const isExternalConflictText = /CSID.*already exists|certificate.*already exists|duplicate.*CSID|duplicate.*certificate/i.test(errorMessage);
    
    const isExternalConflict = status === 409 && (isExternalConflictCode || isExternalConflictText);
    
    // Local conflicts: credential store mismatch, missing requestID, etc.
    // These are typically 409 from our own validation before calling ZATCA
    const isLocalConflict = status === 409 && !isExternalConflict && (
      errorMessage.includes('هوية مخزن الاعتماد غير مطابقة') ||
      errorMessage.includes('معرف طلب الامتثال مفقود') ||
      errorMessage.includes('issuer_id') ||
      errorMessage.includes('requestID') ||
      errorMessage.includes('credential store') ||
      errorMessage.includes('compliance_request_id')
    );

    const reason = stage === 'compliance' || stage === 'renewal'
      ? 'رفضت الهيئة طلب الشهادة. تحقق من رمز بوابة فاتورة للبيئة المختارة ومن طلب CSR'
      : 'رفضت الهيئة الطلب. تحقق من بيانات اعتماد الامتثال وبيانات الطلب';
    // Authority-supplied messages may contain user data or be excessively long:
    // preserve structured details, but keep the public error bounded.
    const detail = [zatcaDetails.errorMessage, ...(zatcaDetails.validationErrors || [])]
      .filter(value => typeof value === 'string' && value.trim())
      .map(value => value.trim().slice(0, 500))
      .slice(0, 3).join('؛ ').slice(0, 1200);
    return new OnboardingGatewayError(reason + code + (detail ? ': ' + detail : ''), 422, status, {
      ...baseDetails,
      isLocalConflict,
      isExternalConflict,
    });
  }
  return new OnboardingGatewayError('تعذر إكمال طلب الربط لدى الهيئة' + code, 502, status, baseDetails);
}

export async function requestOnboarding({environment, stage, otp, csr, requestId, credentials, invoice, fetchImpl = globalThis.fetch}) {
  // NOTE: Certificate operations (compliance, check, production, renewal) do NOT use automatic retry.
  // Unlike invoice submit() which retries on 429/5xx, certificate requests throw OnboardingGatewayError
  // for all non-200 responses. The caller must decide whether to retry based on:
  // - 400/401/403/409/422: Definitive rejection - do NOT retry
  // - 504/5xx/timeout: Unknown result - MUST manually verify via ZATCA portal before retry
  // This prevents duplicate certificate issuance when ZATCA processes request but response is lost.
  if (!['simulation', 'production', 'sandbox'].includes(environment)) throw Error('اختر بيئة الربط');
  const paths = {compliance: '/compliance', check: '/compliance/invoices', production: '/production/csids', renewal: '/production/csids'};
  if (!Object.hasOwn(paths, stage)) throw Error('مرحلة الربط غير صالحة');
  const headers = {'Content-Type': 'application/json', 'Accept': 'application/json', 'Accept-Version': 'V2', 'Accept-Language': 'en'};
  let body;
  if (stage === 'compliance' || stage === 'renewal') {
    if (!/^\d{6}$/.test(otp) || !csr) throw Error('OTP وCSR مطلوبان');
    if (stage === 'renewal') {
      // Renewal authentication contract (per ZATCA Fatoora API spec / Developer Portal Manual v3 §Security Requirements):
      // - Uses PATCH /production/csids (not POST)
      // - Authenticates via Basic Auth with current production CSID: binarySecurityToken as username, secret as password
      // - Requires OTP header (6-digit from Fatoora portal)
      // - Requires Accept-Version: V2
      // - Requires currentCSID header (existing production certificate)
      // - Body contains new CSR from NEW key pair
      if (credentials?.environment !== environment || !credentials.binarySecurityToken || !credentials.secret) {
        throw Error('شهادة التشغيل الحالية لا تطابق البيئة أو بياناتها غير مكتملة');
      }
      headers.currentCSID = credentials.binarySecurityToken;
      headers.Authorization = 'Basic ' + Buffer.from(credentials.binarySecurityToken + ':' + credentials.secret).toString('base64');
    }
    headers.OTP = otp; body = {csr: Buffer.from(csr, 'utf8').toString('base64')};
  } else {
    if (!credentials?.binarySecurityToken || !credentials?.secret) throw Error('بيانات الامتثال غير مهيأة');
    headers.Authorization = 'Basic ' + Buffer.from(credentials.binarySecurityToken + ':' + credentials.secret).toString('base64');
    body = stage === 'production' ? {compliance_request_id: String(requestId)} : invoice;
    if (stage === 'production' && !requestId) throw Error('معرف طلب الامتثال مطلوب');
    if (stage === 'check' && (!invoice?.uuid || !invoice?.invoiceHash || !invoice?.invoice)) throw Error('مستند الامتثال غير مكتمل');
  }
  const signal = AbortSignal.timeout(30000);
  let response;
  try {
    response = await fetchImpl(BASES[environment] + paths[stage], {method: stage === 'renewal' ? 'PATCH' : 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal});
  } catch (error) {
    const connectionError = (stage === 'check' && error.cause?.code) || error.code || error.name;
    if (signal.aborted || error.name === 'TimeoutError' || error.code === 'ETIMEDOUT' || error.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') {
      throw new OnboardingGatewayError('انتهت مهلة الاتصال بالهيئة. راجع حالة الوحدة في بوابة فاتورة قبل إعادة الطلب', 504, 504, {stage, source:'transport', timestamp: new Date().toISOString(), errorCode: connectionError});
    }
    throw new OnboardingGatewayError('تعذر الاتصال بالهيئة. راجع حالة الوحدة في بوابة فاتورة قبل إعادة الطلب', 502, 502, {stage, source:'transport', timestamp: new Date().toISOString(), errorCode: connectionError});
  }
  if (!response.ok) {
    // Read response body to preserve ZATCA error details
    let zatcaDetails = {};
    try {
      const errorBody = await response.json();
      zatcaDetails = extractZatcaDetails(errorBody);
    } catch {
      // Response body not JSON or unreadable
      zatcaDetails = {errorMessage: `HTTP ${response.status}: ${response.statusText}`};
    }
    await response.body?.cancel().catch(() => {});
    throw onboardingRejection(stage, response.status, zatcaDetails);
  }
  let result;
  try {
    result = await response.json();
  } catch {
    if (stage === 'check') {
      const message = signal.aborted ? 'انتهت مهلة قراءة استجابة فحص المستند' : 'استجابة فحص المستند غير قابلة للقراءة';
      throw new OnboardingGatewayError(message, 502, response.status, {stage, source:'response', httpStatus:response.status});
    }
    if (signal.aborted) throw new OnboardingGatewayError('انتهت مهلة قراءة رد الهيئة. راجع حالة الوحدة في بوابة فاتورة قبل إعادة الطلب', 504, 504, {stage, timestamp: new Date().toISOString()});
    throw new OnboardingGatewayError('رد الهيئة غير قابل للقراءة. راجع حالة الوحدة في بوابة فاتورة', 502, 502, {stage, timestamp: new Date().toISOString()});
  }
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
    (stage !== 'check' && (
      typeof result.binarySecurityToken !== 'string' || !result.binarySecurityToken.trim() ||
      typeof result.secret !== 'string' || !result.secret.trim() ||
      !(Number.isSafeInteger(result.requestID) && result.requestID > 0 || typeof result.requestID === 'string' && result.requestID.trim())
    ))) {
    if (stage === 'check') {
      throw new OnboardingGatewayError('استجابة فحص المستند لا تحتوي على نتيجة صالحة', 502, response.status, {stage, source:'response', httpStatus:response.status});
    }
    throw new OnboardingGatewayError('رد الهيئة لا يحتوي على بيانات الربط المطلوبة. راجع حالة الوحدة في بوابة فاتورة', 502, 502, {stage, timestamp: new Date().toISOString()});
  }
  return stage === 'check' || (environment === 'sandbox' && stage === 'production')
    ? {...result, httpStatus: response.status} : result;
}
