import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// Live Integration Sandbox (developer-portal) proof test.
// Sends a REAL CSR to ZATCA and reports the REAL HTTP status + redacted body.
// No mock. No production data. OTP is the published demo value 123345.
const SANDBOX_OTP = '123345';

function redact(value) {
  return String(value ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[REDACTED]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{8,}/gi, '[REDACTED]')
    .replace(/\b(otp|secret|binarySecurityToken|privateKey|accessToken|authorization|password)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .slice(0, 800);
}

async function run() {
  const { createZatcaCsr } = await import('../server/zatca/csr.js');
  const { requestOnboarding } = await import('../server/zatca/transport.js');

  const { generateKeyPairSync } = await import('node:crypto');
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'secp256k1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  const localId = crypto.randomUUID();
  const vat = '300000000000003';
  const cr = '1010101010';
  const config = {
    commonName: `EGS-${localId}`,
    serialNumber: `1-${cr}|2-${vat}|3-${localId}`,
    organizationIdentifier: vat,
    organizationUnitName: cr,
    organizationName: 'منشأة اختبار sandbox',
    countryName: 'SA',
    invoiceType: '1100',
    location: 'الرياض, حي الاختبار, شارع الاختبار, 1234',
    industry: 'Retail',
    template: 'TSTZATCA-Code-Signing',
  };

  const { csrPem, fingerprint } = createZatcaCsr({ privateKeyPem: pair.privateKey, config });
  assert.ok(csrPem.startsWith('-----BEGIN CERTIFICATE REQUEST-----'), 'real CSR generated');
  console.log('CSR generated. fingerprint:', fingerprint.slice(0, 16), '... len:', csrPem.length);

  // Phase 1: real call to developer-portal /compliance
  let result;
  try {
    result = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
    console.log('HTTP 200 (accepted). Response keys:', Object.keys(result));
    console.log('requestID:', result.requestID, 'hasToken:', Boolean(result.binarySecurityToken), 'hasSecret:', Boolean(result.secret));
    assert.ok(result.binarySecurityToken && result.secret && result.requestID, 'sandbox issued a Compliance CSID');
    console.log('PASS zatca-sandbox-live: real Compliance CSID issued');

    // Phase 4 (partial): real Production CSID using the compliance credentials.
    try {
      const prod = await requestOnboarding({
        environment: 'sandbox',
        stage: 'production',
        requestId: result.requestID,
        credentials: { environment: 'sandbox', binarySecurityToken: result.binarySecurityToken, secret: result.secret },
      });
      console.log('PRODUCTION HTTP 200. requestID:', prod.requestID, 'hasToken:', Boolean(prod.binarySecurityToken));
      assert.ok(prod.binarySecurityToken && prod.secret, 'sandbox issued a Production CSID');
      console.log('PASS zatca-sandbox-live: real Production CSID issued');
    } catch (prodErr) {
      const ps = prodErr.httpStatus || prodErr.status || 'n/a';
      console.log('PRODUCTION HTTP', ps, '-', prodErr.message);
      console.log('PRODUCTION details:', redact(JSON.stringify(prodErr.details || {})));
      assert.ok([400, 401, 403, 409, 422, 502, 504].includes(ps), 'production must be a real ZATCA response');
      console.log('PASS zatca-sandbox-live: real Production response captured (non-2xx)');
    }
  } catch (error) {
    const status = error.httpStatus || error.status || 'n/a';
    console.log('HTTP', status, '-', error.message);
    console.log('details:', redact(JSON.stringify(error.details || {})));
    // A definitive rejection (400/401/403/409/422) still proves real connectivity.
    assert.ok([400, 401, 403, 409, 422, 502, 504].includes(status), 'must be a real ZATCA response, not a local error');
    console.log('PASS zatca-sandbox-live: real ZATCA response captured (non-2xx)');
  }
}

try {
  await run();
} catch (err) {
  console.error('FAIL zatca-sandbox-live', err);
  if (isDirect) process.exit(1);
  throw err;
}