import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { requestOnboarding, OnboardingGatewayError } from '../server/zatca/transport.js';

const xml = '<invoice/>';
const csrPem = '-----BEGIN CERTIFICATE REQUEST-----\nMIIB...test...\n-----END CERTIFICATE REQUEST-----';
const invoiceHash = crypto.createHash('sha256').update(xml).digest('base64');

let calls = [];

function makeFetch(expectedUrl, expectedMethod, expectedHeaders, expectedBody, response) {
  return async (url, options) => {
    calls.push({ url, method: options?.method || 'POST', headers: options?.headers, body: options?.body });
    assert.equal(url, expectedUrl);
    assert.equal(options?.method, expectedMethod);
    if (expectedHeaders) {
      for (const [key, value] of Object.entries(expectedHeaders)) {
        assert.equal(options?.headers[key], value, `Header ${key}`);
      }
    }
    if (expectedBody) {
      const body = JSON.parse(options?.body);
      for (const [key, value] of Object.entries(expectedBody)) {
        assert.deepEqual(body[key], value, `Body ${key}`);
      }
    }
    return response;
  };
}

console.log('=== Test 1: Compliance stage (POST /compliance with OTP header and CSR) ===');
calls = [];
await requestOnboarding({
  environment: 'production',
  stage: 'compliance',
  otp: '123456',
  csr: csrPem,
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/compliance',
    'POST',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'OTP': '123456',
    },
    { csr: Buffer.from(csrPem, 'utf8').toString('base64') },
    new Response(JSON.stringify({
      binarySecurityToken: 'compliance-csid-token',
      secret: 'compliance-secret',
      requestID: 12345,
    }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
assert.equal(calls[0].method, 'POST');
console.log('✓ Compliance stage: correct URL, method, headers, body');

console.log('\n=== Test 2: Check stage (POST /compliance/invoices with Basic Auth and invoice) ===');
calls = [];
await requestOnboarding({
  environment: 'production',
  stage: 'check',
  credentials: {
    binarySecurityToken: 'compliance-csid-token',
    secret: 'compliance-secret',
  },
  invoice: {
    uuid: 'test-uuid',
    invoiceHash,
    invoice: Buffer.from(xml, 'utf8').toString('base64'),
  },
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/compliance/invoices',
    'POST',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'Authorization': 'Basic ' + Buffer.from('compliance-csid-token:compliance-secret').toString('base64'),
    },
    {
      uuid: 'test-uuid',
      invoiceHash,
      invoice: Buffer.from(xml, 'utf8').toString('base64'),
    },
    new Response(JSON.stringify({ passed: true }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
assert.equal(calls[0].method, 'POST');
console.log('✓ Check stage: correct URL, method, headers, body');

console.log('\n=== Test 3: Production stage (POST /production/csids with Basic Auth and compliance_request_id) ===');
calls = [];
await requestOnboarding({
  environment: 'production',
  stage: 'production',
  requestId: 12345,
  credentials: {
    binarySecurityToken: 'compliance-csid-token',
    secret: 'compliance-secret',
  },
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/production/csids',
    'POST',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'Authorization': 'Basic ' + Buffer.from('compliance-csid-token:compliance-secret').toString('base64'),
    },
    { compliance_request_id: '12345' },
    new Response(JSON.stringify({
      binarySecurityToken: 'production-csid-token',
      secret: 'production-secret',
      requestID: 67890,
    }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
assert.equal(calls[0].method, 'POST');
console.log('✓ Production stage: correct URL, method, headers, body');

console.log('\n=== Test 4: Renewal stage (PATCH /production/csids with OTP header and CSR) ===');
calls = [];
await requestOnboarding({
  environment: 'production',
  stage: 'renewal',
  otp: '123456',
  csr: csrPem,
  credentials: {
    environment: 'production',
    binarySecurityToken: 'current-csid-token',
    secret: 'current-csid-secret',
  },
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/production/csids',
    'PATCH',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'OTP': '123456',
      'currentCSID': 'current-csid-token',
      'Authorization': 'Basic ' + Buffer.from('current-csid-token:current-csid-secret').toString('base64'),
    },
    { csr: Buffer.from(csrPem, 'utf8').toString('base64') },
    new Response(JSON.stringify({
      binarySecurityToken: 'renewed-csid-token',
      secret: 'renewed-secret',
      requestID: 99999,
    }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
assert.equal(calls[0].method, 'PATCH');
console.log('✓ Renewal stage: correct URL, method, headers, body');

console.log('\n=== Test 5: Error handling - 400 response throws OnboardingGatewayError ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
    fetchImpl: async () => new Response(JSON.stringify({}), { status: 400 }),
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.ok(e instanceof OnboardingGatewayError);
  assert.equal(e.status, 422);
  assert.equal(e.httpStatus, 400);
  assert.match(e.message, /رمز بوابة فاتورة/);
  console.log('✓ 400 error: throws OnboardingGatewayError with Arabic message');
}

console.log('\n=== Test 6: Error handling - timeout throws OnboardingGatewayError ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
    fetchImpl: async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); },
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.ok(e instanceof OnboardingGatewayError);
  assert.equal(e.status, 504);
  assert.match(e.message, /مهلة الاتصال/);
  console.log('✓ Timeout: throws OnboardingGatewayError with Arabic message');
}

console.log('\n=== Test 7: Error handling - network error throws OnboardingGatewayError ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.ok(e instanceof OnboardingGatewayError);
  assert.equal(e.status, 502);
  assert.match(e.message, /تعذر الاتصال/);
  console.log('✓ Network error: throws OnboardingGatewayError with Arabic message');
}

console.log('\n=== Test 8: Validation - invalid environment throws ===');
try {
  await requestOnboarding({
    environment: 'invalid',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /اختر بيئة الربط/);
  console.log('✓ Invalid environment: throws validation error');
}

console.log('\n=== Test 9: Validation - missing OTP for compliance throws ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    csr: csrPem,
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /OTP وCSR مطلوبان/);
  console.log('✓ Missing OTP: throws validation error');
}

console.log('\n=== Test 10: Validation - missing credentials for production throws ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'production',
    requestId: '12345',
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /بيانات الامتثال غير مهيأة/);
  console.log('✓ Missing credentials: throws validation error');
}

console.log('\n=== Test 11: Validation - missing requestId for production throws ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'production',
    credentials: { binarySecurityToken: 'token', secret: 'secret' },
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /معرف طلب الامتثال مطلوب/);
  console.log('✓ Missing requestId: throws validation error');
}

console.log('\n=== Test 12: Validation - incomplete invoice for check throws ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'check',
    credentials: { binarySecurityToken: 'token', secret: 'secret' },
    invoice: { uuid: 'test' },
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /مستند الامتثال غير مكتمل/);
  console.log('✓ Incomplete invoice: throws validation error');
}

console.log('\n=== Test 13: Compliance stage - response validation rejects missing fields ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
    fetchImpl: async () => new Response(JSON.stringify({ binarySecurityToken: 'token' }), { status: 200 }),
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.ok(e instanceof OnboardingGatewayError);
  assert.equal(e.status, 502);
  assert.match(e.message, /بيانات الربط المطلوبة/);
  console.log('✓ Missing response fields: throws OnboardingGatewayError');
}

console.log('\n=== Test 14: Check stage - accepts any valid JSON response ===');
calls = [];
await requestOnboarding({
  environment: 'production',
  stage: 'check',
  credentials: {
    binarySecurityToken: 'token',
    secret: 'secret',
  },
  invoice: {
    uuid: 'test-uuid',
    invoiceHash,
    invoice: Buffer.from(xml, 'utf8').toString('base64'),
  },
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/core/compliance/invoices',
    'POST',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'Authorization': 'Basic ' + Buffer.from('token:secret').toString('base64'),
    },
    {
      uuid: 'test-uuid',
      invoiceHash,
      invoice: Buffer.from(xml, 'utf8').toString('base64'),
    },
    new Response(JSON.stringify({ 
      validationResults: { 
        errorMessages: [], 
        warningMessages: [] 
      } 
    }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
console.log('✓ Check stage: accepts validation response without binarySecurityToken');

console.log('\n=== Test 15: Simulation environment works for compliance stage ===');
calls = [];
await requestOnboarding({
  environment: 'simulation',
  stage: 'compliance',
  otp: '123456',
  csr: csrPem,
  fetchImpl: makeFetch(
    'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation/compliance',
    'POST',
    {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Accept-Version': 'V2',
      'Accept-Language': 'en',
      'OTP': '123456',
    },
    { csr: Buffer.from(csrPem, 'utf8').toString('base64') },
    new Response(JSON.stringify({
      binarySecurityToken: 'sim-compliance-token',
      secret: 'sim-secret',
      requestID: 11111,
    }), { status: 200 })
  ),
});
assert.equal(calls.length, 1);
assert.equal(calls[0].url, 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation/compliance');
console.log('✓ Simulation environment: correct base URL for compliance stage');

console.log('\n=== Test 16: Request validation - development environment rejected ===');
try {
  await requestOnboarding({
    environment: 'development',
    stage: 'compliance',
    otp: '123456',
    csr: csrPem,
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /اختر بيئة الربط/);
  console.log('✓ Development environment: rejected for onboarding');
}

console.log('\n=== Test 17: Request validation - OTP format validation ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '12345',  // only 5 digits
    csr: csrPem,
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /OTP وCSR مطلوبان/);
  console.log('✓ OTP format: must be 6 digits');
}

console.log('\n=== Test 18: Request validation - CSR required for compliance ===');
try {
  await requestOnboarding({
    environment: 'production',
    stage: 'compliance',
    otp: '123456',
  });
  assert.fail('Should have thrown');
} catch (e) {
  assert.match(e.message, /OTP وCSR مطلوبان/);
  console.log('✓ CSR required: throws validation error');
}

console.log('\n=== All 18 integration tests passed! ===');
console.log('\n=== Test 19: Production CSID response may have a new requestID ===');
{
  const complianceRequestID = '12345';
  const productionRequestID = '67890';
  const response = await requestOnboarding({
    environment: 'production',
    stage: 'production',
    requestId: complianceRequestID,
    credentials: { binarySecurityToken: 'compliance-token', secret: 'compliance-secret' },
    fetchImpl: async (url, options) => {
      assert.ok(url.endsWith('/production/csids'));
      assert.equal(JSON.parse(options.body).compliance_request_id, String(complianceRequestID));
      return new Response(JSON.stringify({
        binarySecurityToken: 'production-token',
        secret: 'production-secret',
        requestID: productionRequestID,
      }), { status: 200 });
    },
  });
  assert.equal(response.requestID, productionRequestID, 'ZATCA returns its own production requestID');
  console.log('✓ production requestID need not equal compliance requestID');
}
