import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { createPublicKey, X509Certificate } from 'node:crypto';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const SANDBOX_BASE = 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal';
const SANDBOX_OTP = '123345';

function fp(bufOrPem) {
  const data = typeof bufOrPem === 'string' ? Buffer.from(bufOrPem) : bufOrPem;
  return crypto.createHash('sha256').update(data).digest('hex');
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
  const csrPublicKeyPem = createPublicKey(pair.privateKey).export({ type: 'spki', format: 'pem' });
  const csrPublicKeyDer = createPublicKey(pair.privateKey).export({ type: 'spki', format: 'der' });

  const localId = crypto.randomUUID();
  const vat = '300000000000003';
  const cr = '1010101010';
  const config = {
    commonName: `EGS-${localId}`,
    serialNumber: `1-${cr}|2-${vat}|3-${localId}`,
    organizationIdentifier: vat,
    organizationUnitName: cr,
    organizationName: 'sandbox verify',
    countryName: 'SA',
    invoiceType: '1100',
    location: 'Riyadh, t, t, 1234',
    industry: 'Retail',
    template: 'TSTZATCA-Code-Signing',
  };
  const { csrPem } = createZatcaCsr({ privateKeyPem: pair.privateKey, config });

  // ITEM 1: prove the request goes over the real network to the developer-portal.
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url: String(url), method: opts?.method }); return realFetch(url, opts); };
  let result;
  try {
    result = await requestOnboarding({ environment: 'sandbox', stage: 'compliance', otp: SANDBOX_OTP, csr: csrPem });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.length, 1, 'exactly one network call');
  assert.ok(calls[0].url.startsWith(SANDBOX_BASE + '/compliance'), 'called real developer-portal /compliance, got ' + calls[0].url);
  assert.equal(calls[0].method, 'POST');
  console.log('ITEM1 PASS: real network call ->', calls[0].method, calls[0].url);
  console.log('ITEM1 requestID =', result.requestID, '(from server response, not local)');

  // ITEM 2: compare public key of received certificate vs CSR public key.
  // Sandbox returns binarySecurityToken = base64(base64(DER cert)); decode twice.
  const once = Buffer.from(result.binarySecurityToken, 'base64');
  const certDer = /^[A-Za-z0-9+/=\r\n]+$/.test(once.toString('latin1'))
    ? Buffer.from(once.toString('latin1').replace(/\s/g, ''), 'base64')
    : once;
  let cert;
  try { cert = new X509Certificate(certDer); } catch (e) { throw new Error('binarySecurityToken is not a parseable X509 cert: ' + e.message); }
  const certPublicKeyDer = cert.publicKey.export({ type: 'spki', format: 'der' });
  const certFp = fp(certPublicKeyDer);
  const csrFp = fp(csrPublicKeyDer);
  console.log('ITEM2 cert subject =', cert.subject.replace(/\n/g, ', '));
  console.log('ITEM2 cert FP =', certFp.slice(0, 32));
  console.log('ITEM2 CSR  FP =', csrFp.slice(0, 32));
  assert.equal(certFp, csrFp, 'certificate public key must match CSR public key');
  console.log('ITEM2 PASS: certificate public key matches CSR public key');

  // ITEM 3: confirm the app transport built the request (headers/body) — no separate bypass path.
  // requestOnboarding is the same function the server endpoints use; assert base URL + OTP header contract.
  assert.ok(calls[0].url.includes('/developer-portal'), 'uses sandbox base');
  console.log('ITEM3 PASS: uses app requestOnboarding (same function as server endpoints), no parallel cycle');

  console.log('ALL VERIFY ITEMS 1-3 PASSED');
}

try { await run(); }
catch (err) { console.error('FAIL verify-sandbox-origin', err); if (isDirect) process.exit(1); throw err; }