import assert from 'node:assert/strict';
import { requestOnboarding } from '../server/zatca/transport.js';

const credentials={environment:'simulation',binarySecurityToken:'Y3NpZA==',secret:'fixture'};
const request={environment:'simulation',stage:'renewal',otp:'012345',csr:'test CSR',credentials};
const issued={requestID:12,binarySecurityToken:'Y2VydA==',secret:'new-fixture'};
let calls=0;
const result=await requestOnboarding({...request,fetchImpl:async(url,options)=>{
  calls++;
  assert.equal(url,'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation/production/csids');
  assert.equal(options.method,'PATCH');
  assert.equal(options.headers.currentCSID,credentials.binarySecurityToken);
  assert.equal(options.headers.OTP,request.otp);
  assert.equal(options.headers.Authorization,'Basic ' + Buffer.from(credentials.binarySecurityToken + ':' + credentials.secret).toString('base64'));
  assert.equal(options.redirect,'error');
  assert.deepEqual(JSON.parse(options.body),{csr:Buffer.from(request.csr).toString('base64')});
  return Response.json(issued);
}});
assert.deepEqual(result,issued);
assert.equal(calls,1);
await assert.rejects(requestOnboarding({...request,environment:'production'}),/البيئة/);
await assert.rejects(requestOnboarding({...request,fetchImpl:async()=>Response.json({},{status:400})}),{httpStatus:400});
await assert.rejects(requestOnboarding({...request,fetchImpl:async()=>Response.json({requestID:12})}),/لا يحتوي على بيانات الربط/);
console.log('PASS: Fatoora renewal request, environment binding and rejection handling');
