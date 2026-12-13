import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTransport } from '../server/zatca/transport.js';

const xml='<invoice/>';
const officialValidation={passed:true,xmlSha256:crypto.createHash('sha256').update(xml).digest('base64')};
let response;
const transport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async()=>response,
});
const submit=(operation='clearance')=>transport.submit({operation,uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});

response={status:401,json:async()=>{throw new Error('invalid json')}};
assert.equal((await submit()).state,'blocked');
assert.equal((await submit()).httpStatus,401);
assert.equal((await submit()).credentialRevoked,undefined);
response=Response.json({code:'CSID_REVOKED'},{status:403});
const revokedCredential = await submit();
assert.equal(revokedCredential.state,'blocked');
assert.equal(revokedCredential.credentialRevoked,true);
assert.equal(revokedCredential.errorCode,'csid-revoked');
response=Response.json({validationResults:{errorMessages:[{code:'certificate-revoked',message:'Invoice signer is revoked'}]}},{status:400});
assert.equal((await submit()).credentialRevoked,undefined);

response={status:503,json:async()=>({validationResults:{warningMessages:['تأخير مؤقت']}})};
const unavailable=await submit();
assert.equal(unavailable.state,'blocked');
assert.match(unavailable.reason,/^transport: /);
assert.deepEqual(unavailable.warnings,['تأخير مؤقت']);
assert.equal((await submit('reporting')).state,'retry');

response={status:200,json:async()=>null};
assert.equal((await submit()).state,'blocked');
assert.equal((await submit('reporting')).state,'retry');

response={status:400,json:async()=>({validationResults:{errorMessages:[{message:'XML مرفوض'}]}})};
const rejected=await submit();
assert.equal(rejected.state,'rejected');
assert.match(rejected.reason,/XML مرفوض/);

response={status:200,json:async()=>({clearanceStatus:'CLEARED',clearedInvoice:Buffer.from('<cleared/>').toString('base64'),validationResults:{warningMessages:['تحذير']}})};
const accepted=await submit();
assert.equal(accepted.state,'accepted');
assert.deepEqual(accepted.warnings,['تحذير']);

response={status:200,json:async()=>({reportingStatus:'REPORTED'})};
assert.equal((await submit('reporting')).state,'accepted');

const timeoutTransport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async()=>{const error=new Error('timeout');error.name='TimeoutError';throw error;},
});
const timeout=await timeoutTransport.submit({operation:'reporting',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
assert.equal(timeout.state,'retry');
assert.match(timeout.reason,/مهلة/);

const networkTransport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async()=>{throw new Error('offline');},
});
const network=await networkTransport.submit({operation:'reporting',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
assert.equal(network.state,'retry');
assert.match(network.reason,/انقطع الاتصال/);

assert.throws(()=>createTransport({environment:'production',binarySecurityToken:'',secret:'local-test-secret'}),/غير مهيأة/);
assert.throws(()=>createTransport({environment:'production',binarySecurityToken:'local-test-token',secret:'',allowProduction:true}),/غير مهيأة/);
const production=createTransport({environment:'production',binarySecurityToken:'local-test-token',secret:'local-test-secret',fetchImpl:async(url,options)=>{
 assert.equal(url,'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/invoices/clearance/single');
 assert.equal(options.redirect,'manual');
 return {status:403,json:async()=>({})};
}});
assert.equal((await production.submit({operation:'clearance',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation})).state,'blocked');
assert.throws(()=>createTransport({environment:'invalid'}),/غير صالحة/);
console.log('نجحت اختبارات تصنيف النقل الآمن: قبول وتحذيرات ورفض ومصادقة ومهلة وانقطاع');

// --- اختبارات السجل الآمن ومعالجة HTTP 409 ---
const logTransport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async(url)=>{
    const errorBody={errorCode:'DUPLICATE_INVOICE',errorMessage:'الفاتورة مكررة',validationResults:{errorMessages:[{message:'مكرر'}]}};
    return {status:409,json:async()=>errorBody};
  },
});
const conflict=await logTransport.submit({operation:'reporting',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
assert.equal(conflict.state,'rejected','409 يجب أن يكون مرفوضاً');
assert.equal(conflict.httpStatus,409,'httpStatus يجب أن يكون 409');
assert.match(conflict.reason,/الفاتورة مكررة/,'يجب أن يظهر سبب الرفض من الهيئة');
assert.equal(conflict.errorCode,'DUPLICATE_INVOICE','يجب أن يظهر رمز الخطأ من الهيئة');

const log=logTransport.getConnectionLog();
assert.equal(log.length,1,'يجب أن يكون هناك إدخال واحد في السجل');
assert.equal(log[0].state,'rejected','حالة السجل يجب أن تكون مرفوض');
assert.equal(log[0].httpStatus,409,'رمز الحالة في السجل يجب أن يكون 409');
assert.equal(log[0].errorCode,'DUPLICATE_INVOICE','رمز الخطأ في السجل يجب أن يكون DUPLICATE_INVOICE');

// التحقق من عدم وجود بيانات سرية في السجل
const logJson=JSON.stringify(log);
assert.ok(!logJson.includes('local-test-token'),'السجل لا يجب أن يحتوي على التوكن');
assert.ok(!logJson.includes('local-test-secret'),'السجل لا يجب أن يحتوي على السر');
assert.ok(!logJson.includes('Authorization'),'السجل لا يجب أن يحتوي على رأس التفويض');
const clearanceConflict=await logTransport.submit({operation:'clearance',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
assert.equal(clearanceConflict.state,'blocked');
assert.match(clearanceConflict.reason,/^transport: /);

// اختبار قراءة صيغة خطأ بديلة (error_code / error_message)
const altTransport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async()=>{
    return {status:400,json:async()=>({error_code:'INVALID_CSR',error_message:'صيغة CSR غير صالحة'})};
  },
});
const altRejected=await altTransport.submit({operation:'reporting',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
assert.equal(altRejected.state,'rejected');
assert.match(altRejected.reason,/صيغة CSR غير صالحة/,'يجب أن يقرأ صيغة error_code/error_message');
assert.equal(altRejected.errorCode,'INVALID_CSR','يجب أن يقرأ error_code البديل');

console.log('نجحت اختبارات السجل الآمن ومعالجة HTTP 409 وصيغ الأخطاء البديلة');


// Regression: official onboarding API may return an "errors" array rather than a top-level errorCode.
import { requestOnboarding, OnboardingGatewayError } from '../server/zatca/transport.js';
const onboardingErrors=[{code:'Missing-ComplianceSteps',message:'Required compliance documents have not passed'}];
await assert.rejects(
  requestOnboarding({environment:'simulation',stage:'compliance',otp:'123456',csr:'-----BEGIN CERTIFICATE REQUEST-----\\nTEST\\n-----END CERTIFICATE REQUEST-----',fetchImpl:async()=>({ok:false,status:409,json:async()=>({errors:onboardingErrors})})}),
  err => err instanceof OnboardingGatewayError && err.httpStatus===409 && err.status===422
    && err.details.zatcaErrorCode==='Missing-ComplianceSteps'
    && err.details.zatcaValidationErrors.includes('Required compliance documents have not passed')
    && /Required compliance documents/.test(err.message),
  'Onboarding 409 should preserve official errors array and show its cause',
);
// Both nested details arrays and the plain official errors format must be supported.
await assert.rejects(
  requestOnboarding({environment:'simulation',stage:'compliance',otp:'123456',csr:'TEST',fetchImpl:async()=>({ok:false,status:400,json:async()=>({details:{validationErrors:[{message:'Invalid CSR identity'}]}})})}),
  err => err instanceof OnboardingGatewayError && err.httpStatus===400
    && err.details.zatcaValidationErrors.includes('Invalid CSR identity'),
);
console.log('PASS: official onboarding API errors array and nested details are preserved on 400/409');


// Authority responses are untrusted and may echo a submitted OTP or an Authorization header.
const echoedSecretTransport=createTransport({
  environment:'simulation',
  binarySecurityToken:'local-test-token',
  secret:'local-test-secret',
  fetchImpl:async()=>({status:409,json:async()=>({
    errorCode:'INVALID_OTP',
    errorMessage:'OTP=654321 Authorization: Basic dGVzdHNlY3JldA==',
  })}),
});
await echoedSecretTransport.submit({operation:'reporting',uuid:'test-uuid',invoiceHash:'test-hash',xml,officialValidation});
const echoedLog=JSON.stringify(echoedSecretTransport.getConnectionLog());
assert.ok(!echoedLog.includes('654321'),'Authority-echoed OTP must not enter diagnostic logs');
assert.ok(!echoedLog.includes('dGVzdHNlY3JldA=='),'Authority-echoed Basic credential must not enter diagnostic logs');
const diagnosticCopy=echoedSecretTransport.getConnectionLog();
diagnosticCopy[0].errorMessage='mutated externally';
assert.ok(!JSON.stringify(echoedSecretTransport.getConnectionLog()).includes('mutated externally'),'Public log read cannot mutate stored log records');
console.log('PASS: authority-echoed OTP and credentials are redacted from transport logs');
