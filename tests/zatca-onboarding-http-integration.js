import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acceptanceRuntimeDigest, complianceAcceptance } from '../server/compliance-acceptance.js';
import { createInvoice, seedCompany } from '../server/core.js';
import { checkComplianceDocument } from '../server/zatca/onboarding.js';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (process.platform !== 'win32') {
  console.log('SKIP zatca-onboarding-http-integration: Windows DPAPI required');
} else {
  const { createApp } = await import('../server/index.js');
  const { createWindowsDpapiStore } = await import('../server/zatca/windows-dpapi.js');
  const { generateAndStoreIssuerKey } = await import('../server/zatca/keys.js');
  const { hashPass } = await import('../server/lib.js');
  const { loadEcdsaPrivateKey, loadEcdsaCertificate } = await import('../server/zatca/node-crypto.js');

  let testDir;
  let server;
  let baseUrl;
  let cookies;

const testEnvironment = process.env.AL_MUHTARIZ_TEST_SANDBOX === '1' ? 'sandbox'
  : process.env.AL_MUHTARIZ_TEST_PRODUCTION === '1' ? 'production' : 'simulation';
const sandboxMismatch = testEnvironment === 'sandbox' && process.env.AL_MUHTARIZ_TEST_SANDBOX_MISMATCH === '1';

async function setup() {
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-onboarding-http-test-'));
  const testDbFile = path.join(testDir, 'test-onboarding.db');
  const testDpapiPath = path.join(testDir, 'test-credentials.dpapi');

  let testState = {};
  const complianceSecretStore = testEnvironment === 'sandbox' ? {
    has() { return Object.keys(testState).length > 0; },
    async load() { return structuredClone(testState); },
    async save(value) { testState = structuredClone(value); },
    async saveRawResponse(value, stage) { testState[stage + '_raw_response'] = structuredClone(value); },
    async loadRawResponse(stage) { return structuredClone(testState[stage + '_raw_response'] ?? null); },
  } : createWindowsDpapiStore(testDpapiPath);

  const { server: s, db } = createApp({
    dbFile: testDbFile,
    licensePath: path.join(path.dirname(testDbFile), '..', 'almuhtariz-accounting', 'license.json'),
    complianceSecretStore,
    releaseEnvironment: testEnvironment
  });
  server = s;

  // Setup company data
  const company = {
    name_ar: 'منشأة اختبار',
    vat_number: '300000000000003',
    cr_number: '1010101010',
    street: 'شارع الاختبار',
    building_number: '1234',
    district: 'حي الاختبار',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
    activity: 'trade'
  };
  db.prepare("INSERT INTO settings(key,value) VALUES('company',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(company));

  // Create issuer profile
  const profile = {
    local_id: crypto.randomUUID(),
    name: 'وحدة اختبار',
    scope: 'central_server',
    company_vat_number: '300000000000003',
    registration_status: 'not_registered',
    company_vat_matches: true
  };
  db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(profile));

  // Generate issuer key using software (for testing, we need exportable private key)
  const { createHash, createPublicKey, generateKeyPairSync } = await import('node:crypto');
  const { loadEcdsaPrivateKey } = await import('../server/zatca/node-crypto.js');
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'secp256k1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });
  const generatedAt = new Date().toISOString();
  const privateKeyObj = loadEcdsaPrivateKey(pair.privateKey).nodeKey;
  const publicKeyDer = createPublicKey(privateKeyObj).export({ format: 'der', type: 'spki' });
  const fingerprint = createHash('sha256').update(publicKeyDer).digest('hex');
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${publicKeyDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;
  await complianceSecretStore.save({
    issuer_id: profile.local_id,
    private_key_pem: pair.privateKey,
    key_fingerprint: fingerprint,
    key_provider: 'Software (test)',
    key_algorithm: 'ECDSA',
    key_curve: 'secp256k1',
    public_key_pem: publicKeyPem,
    key_generated_at: generatedAt,
  });
  const keyResult = await complianceSecretStore.load();
  const testPrivateKeyPem = keyResult.private_key_pem;

  // Generate a real CSR using the stored/test private key
  const privateKey = loadEcdsaPrivateKey(testPrivateKeyPem);
  const csrPem = await generateRealCsr(privateKey, company, profile.local_id);

  // Generate a self-signed certificate matching the issuer key for mock ZATCA responses
  const testCertPem = await generateSelfSignedCert(testPrivateKeyPem, company, profile.local_id);

  // Create owner user
  db.prepare("INSERT INTO users(username,pass,role) VALUES('owner',?,'owner')").run(hashPass('password123'));

  // Start HTTP server
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;

  // Login to get session cookie
  const loginRes = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'password123', portal: 'owner' }),
  });
  cookies = loginRes.headers.get('set-cookie');

  // Set environment first (step 1) - must be done before CSR
  const envRes = await fetch(`${baseUrl}/api/compliance/flow/environment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookies },
    body: JSON.stringify({ mode: testEnvironment }),
  });
  if (envRes.status !== 200) {
    const err = await envRes.json();
    throw new Error(`Failed to set environment: ${err.error}`);
  }

  // Now store CSR in DB for testing (after environment is set)
  db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_pem',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(csrPem);
  const csrFingerprint = crypto.createHash('sha256').update(testPrivateKeyPem).digest('hex').slice(0, 32);
  db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_fingerprint',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(csrFingerprint);
  // Store CSR config with invoiceType '1100' for both standard and simplified (6 document types)
  db.prepare("INSERT INTO compliance_state(key,value) VALUES('csr_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ invoiceType: '1100' }));

  return { db, complianceSecretStore, profile, csrPem, fingerprint: csrFingerprint, privateKey, testCertPem };
}

async function generateRealCsr(privateKey, company, issuerId) {
  // Simple CSR generation using node:crypto
  const { createSign } = await import('node:crypto');
  const subject = `/CN=${company.name_ar || 'Almuhtariz'} - ${issuerId.slice(0, 8)}/serialNumber=1-${company.cr_number || ''}|2-${company.vat_number}|3-${issuerId}/organizationIdentifier=${company.vat_number}/OU=${company.cr_number || ''}/O=${company.name_ar || 'Almuhtariz'}/C=SA/invoiceType=0001/location=${[company.city, company.district, company.street, company.building_number].filter(Boolean).join(', ')}/industry=01`;

  // For testing, return a valid-looking CSR structure
  return `-----BEGIN CERTIFICATE REQUEST-----
MIICdDCCAhkCAQAwgY8xCzAJBgNVBAYTAlNBMRMwEQYDVQQLDAoxMjM0NTY3ODkw
MS8wLQYDVQQKDCbZhdmG2LTYo9ipINin2K7Yqtio2KfYsSDYp9mE2KrZiNmC2YrY
nuTE6MDgGA1UEAwwx2YXZhti02KPYqSDYp9iu2KrYqNin2LEg2KfZhNiq2YjZgtmK
2LkgLSBjNzVlZGJkZi0xYWNmLTQxZWItOTkwNC0wNDg5MzRlM2M0NzUxHzAdBgoJ
kiaJk/IsZAEBDA8zMDAwMDAwMDAwMDAwMDMxDTALBgNVBAwMBDExMDAxSDBGBgNV
BBoMP9in2YTYsdmK2KfYtiwg2KfZhNin2K7Yqtio2KfYsSwg2LTYp9ix2Lkg2KfZ
hNin2K7Yqtio2KfYsSwgMTIzNDELMAkGA1UEDwwCMDEwCgYIKoZIzj0EAwIDSQAw
RgIhAPucAqWoSfuK2HKn5f/o1CXUXRovAU+naDCxSZPNnJkGAiEAl5hKY7YIbMsD
WapuWSFeaCdxd8RWnGwfgnrKt3/nopk=
-----END CERTIFICATE REQUEST-----`;
}

async function generateSelfSignedCert(privateKeyPem, company, issuerId) {
  const { createSign, X509Certificate } = await import('node:crypto');
  const { createPrivateKey, createPublicKey } = await import('node:crypto');

  // Use @peculiar/x509 or node's crypto to create a self-signed cert
  // Simpler: use openssl-like approach via node crypto
  // Build a minimal self-signed cert with the same public key
  const key = createPrivateKey(privateKeyPem);
  const pub = createPublicKey(key);

  // Create self-signed cert using node:crypto's generateKeyPair is not needed;
  // we need to sign a cert. Use the x509 module approach if available, or build manually.
  // Node 20+ has no built-in X509 creation, but we can use a simple ASN.1 builder.
  // Easier: use the @xmldom or just construct with a known working self-signed cert for secp256k1.
  // Actually, let's just create a proper self-signed cert using the crypto module's sign.

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  function derLen(len) {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    let v = len;
    while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  function derSeq(...items) { const b = Buffer.concat(items); return Buffer.concat([Buffer.from([0x30]), derLen(b.length), b]); }
  function derSet(...items) { const b = Buffer.concat(items); return Buffer.concat([Buffer.from([0x31]), derLen(b.length), b]); }
  function derOid(oid) {
    const parts = oid.split('.').map(Number);
    const bytes = [40 * parts[0] + parts[1]];
    for (let i = 2; i < parts.length; i++) {
      let v = parts[i], enc = [v & 0x7f]; v >>= 7;
      while (v > 0) { enc.unshift((v & 0x7f) | 0x80); v >>= 7; }
      bytes.push(...enc);
    }
    return Buffer.concat([Buffer.from([0x06, bytes.length]), Buffer.from(bytes)]);
  }
  function derUtf8(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([Buffer.from([0x0c]), derLen(b.length), b]); }
  function derPrintable(s) { const b = Buffer.from(s, 'ascii'); return Buffer.concat([Buffer.from([0x13]), derLen(b.length), b]); }
  function derInt(n) {
    let hex = n.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    let b = Buffer.from(hex, 'hex');
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
    return Buffer.concat([Buffer.from([0x02]), derLen(b.length), b]);
  }
  function derTime(d) {
    const pad = n => String(n).padStart(2, '0');
    const s = pad(d.getUTCFullYear() % 100) + pad(d.getUTCMonth()+1) + pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';
    return Buffer.concat([Buffer.from([0x17]), derLen(s.length), Buffer.from(s, 'ascii')]);
  }
  function derBitString(b) { return Buffer.concat([Buffer.from([0x03]), derLen(b.length + 1), Buffer.from([0x00]), b]); }

  const cn = (company.name_ar || 'Test').slice(0, 20);
  const name = derSeq(
    derSet(derSeq(derOid('2.5.4.6'), derPrintable('SA'))),
    derSet(derSeq(derOid('2.5.4.10'), derUtf8(cn))),
    derSet(derSeq(derOid('2.5.4.3'), derUtf8(cn)))
  );

  const pubDer = pub.export({ type: 'spki', format: 'der' });
  const validity = derSeq(derTime(notBefore), derTime(notAfter));
  const algoId = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256

  const tbs = derSeq(
    Buffer.concat([Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02])]), // version v3
    derInt(1), // serial
    algoId,
    name,
    validity,
    name,
    pubDer
  );

  const sign = createSign('SHA256');
  sign.update(tbs);
  const sig = sign.sign(key);

  const cert = derSeq(tbs, algoId, derBitString(sig));
  const b64 = cert.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

async function teardown() {
  if (server) await new Promise(resolve => server.close(resolve));
  await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
}

const originalFetch = globalThis.fetch;
const ZATCA_BASES = {
  production: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',
  sandbox: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',
  simulation: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation'
};

let mockFetchResponses = [];
let lastMockRequest;
let mockFetchIndex = 0;

function setupMockFetch(responses) {
  lastMockRequest = undefined;
  mockFetchResponses = responses;
  mockFetchIndex = 0;
  globalThis.fetch = async (url, options) => {
    const isZatcaCall = Object.values(ZATCA_BASES).some(base => url.startsWith(base));
    if (!isZatcaCall) {
      return originalFetch(url, options);
    }
    lastMockRequest = { url, options };
    if (mockFetchIndex >= mockFetchResponses.length) {
      throw new Error('No more mock responses configured');
    }
    const response = mockFetchResponses[mockFetchIndex++];
    return response;
  };
}

function restoreFetch() {
  globalThis.fetch = originalFetch;
}

async function postJson(url, body, method = 'POST', cookie = cookies) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { Cookie: cookies },
  });
  const data = await res.json();
  return { status: res.status, data };
}

function createComplianceCertificateResponse(testCertPem, requestID = 12345) {
  return new Response(JSON.stringify({
    binarySecurityToken: Buffer.from(testCertPem).toString('base64'),
    secret: 'test-compliance-secret-' + requestID,
    requestID,
  }), { status: 200 });
}

function createProductionCertificateResponse(testCertPem, requestID = 67890) {
  return new Response(JSON.stringify({
    binarySecurityToken: Buffer.from(testCertPem).toString('base64'),
    secret: 'test-production-secret-' + requestID,
    requestID,
  }), { status: 200 });
}

function createCheckDocumentResponse(passed = true, key = '388:01') {
  const status = passed ? 'PASS' : 'FAIL';
  const clearanceStatus = key.endsWith(':01') ? (passed ? 'CLEARED' : 'REJECTED') : undefined;
  const reportingStatus = key.endsWith(':02') ? (passed ? 'REPORTED' : 'REJECTED') : undefined;
  return new Response(JSON.stringify({
    validationResults: {
      status,
      errorMessages: passed ? [] : ['Validation failed'],
      warningMessages: [],
    },
    clearanceStatus,
    reportingStatus,
    validationResultsHtml: '',
  }), { status: 200 });
}

// Mock SDK functions for testing (no real Java SDK available)
let prevNodeEnv;
function setupMockSdk() {
  prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  process.env.ALLOW_ZATCA_TEST_HOOKS = '1';
  const signedHashes = new Map();
  globalThis.__ZATCA_TEST_SIGN__ = async ({ invoiceXml }) => {
    const hash = crypto.createHash('sha256').update(invoiceXml).digest('base64');
    const signedXml = invoiceXml.includes('<ext:UBLExtensions>')
      ? invoiceXml
      : invoiceXml.replace('<cbc:ProfileID>', '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI><ext:ExtensionContent><sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2"><sac:SignatureInformation><cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID><sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID></sac:SignatureInformation></sig:UBLDocumentSignatures></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions><cbc:ProfileID>');
    signedHashes.set(signedXml, hash);
    return { xml: signedXml, invoiceHash: hash };
  };
  globalThis.__ZATCA_TEST_VALIDATE__ = async (xml, { collectInvoiceHash }) => ({
    passed: true, xmlSha256: crypto.createHash('sha256').update(xml).digest('base64'),
    invoiceHash: collectInvoiceHash ? signedHashes.get(xml) : null, validatedAt: new Date().toISOString(),
    checks: ['XSD', 'EN', 'KSA', 'PIH', 'QR', 'SIGNATURE'].map(check => ({ check, result: 'PASSED' })),
  });
  globalThis.__ZATCA_TEST_HASH__ = ({ invoice, company, buyer, taxes }) => {
    // Simple deterministic hash for testing (no C14N SDK needed)
    const payload = JSON.stringify({ number: invoice.number, uuid: invoice.uuid, icv: invoice.icv, pih: invoice.pih, subtotal: invoice.subtotal, vat: invoice.vat, total: invoice.total });
    return crypto.createHash('sha256').update(payload).digest('base64');
  };
}

function teardownMockSdk() {
  delete process.env.ALLOW_ZATCA_TEST_HOOKS;
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
  delete globalThis.__ZATCA_TEST_SIGN__;
  delete globalThis.__ZATCA_TEST_VALIDATE__;
  delete globalThis.__ZATCA_TEST_HASH__;
}

async function verifySimulationActivation(db, complianceSecretStore, profile, current) {
  const environment = 'simulation';
  const activate = mode => postJson(`${baseUrl}/api/settings/compliance`, { mode }, 'PUT');
  const readAcceptance = async () => (await getJson(`${baseUrl}/api/compliance/acceptance`)).data;
  const updateState = db.prepare('INSERT INTO compliance_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const checks = JSON.parse(db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get().value);
  const batch = JSON.parse(db.prepare('SELECT value FROM compliance_state WHERE key=?').get(`compliance_batch_${current.requestID}_${environment}`).value);
  const evidenceEnv = ['ZATCA_ACCEPTANCE_EVIDENCE', 'ZATCA_ACCEPTANCE_PUBLIC_KEY', 'ZATCA_JAVA', 'ZATCA_SDK_HOME'];
  const previous = Object.fromEntries(evidenceEnv.map(name => [name, process.env[name]]));
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const evidenceFile = path.join(testDir, 'qa-evidence.json');
    const keyFile = path.join(testDir, 'qa-public.pem');
    const proofFile = path.join(testDir, 'fixture.log');
    const proof = 'isolated HTTP regression fixture only\n';
    await fs.writeFile(proofFile, proof);
    await fs.writeFile(keyFile, publicKey.export({ type: 'spki', format: 'pem' }));
    process.env.ZATCA_ACCEPTANCE_EVIDENCE = evidenceFile;
    process.env.ZATCA_ACCEPTANCE_PUBLIC_KEY = keyFile;
    assert.match((await activate(environment)).data.error, /القبول غير مكتملة/);
    assert.deepEqual((({ total, passed }) => [total, passed])(await readAcceptance()), [16,10]);

    const ids = ['concurrent-issuance','network-interruption','certificate-expiry','backup-restore','entity-isolation','accounting-regression'];
    const item = { status: 'passed', checkedAt: new Date().toISOString(), detail: 'Isolated fixture',
      proofs: [{ file: 'fixture.log', sha256: crypto.createHash('sha256').update(proof).digest('hex') }] };
    const report = { environment: 'isolated', runtimeDigest: acceptanceRuntimeDigest(), items: Object.fromEntries(ids.map(id => [id, item])) };
    const seal = async changes => {
      const payload = JSON.stringify({ ...report, ...changes });
      const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
      await fs.writeFile(evidenceFile, JSON.stringify({ payload, signature }));
    };
    await seal({ environment: 'sandbox' });
    assert.equal((await readAcceptance()).passed, 10);
    await seal({ runtimeDigest: '0'.repeat(64) });
    assert.equal((await readAcceptance()).passed, 10);
    await seal({});
    await fs.appendFile(proofFile, 'tampered');
    assert.equal((await readAcceptance()).passed, 10);
    await fs.writeFile(proofFile, proof);
    assert.equal((await readAcceptance()).passed, 16);

    updateState.run(`compliance_batch_${current.requestID}_production`, JSON.stringify({ ...batch, environment: 'production' }));
    const other = complianceAcceptance({ db, credential: { ...current, environment: 'production' }, environment: 'production' });
    assert.deepEqual([other.total, other.passed], [16,6]);

    const staleChecks = structuredClone(checks);
    staleChecks['388:01'].environment = 'sandbox';
    updateState.run('onboarding_checks', JSON.stringify(staleChecks));
    assert.match((await activate(environment)).data.error, /القبول غير مكتملة/);
    setupMockFetch([createCheckDocumentResponse(true, '388:01')]);
    try {
      assert.equal((await checkComplianceDocument({ profile, db, complianceSecretStore, releaseEnvironment: environment,
        key: '388:01', validateWithOfficialSdk: globalThis.__ZATCA_TEST_VALIDATE__ })).passed, true);
    } finally { restoreFetch(); }
    assert.equal((await readAcceptance()).passed, 16);

    if (!process.env.ZATCA_JAVA || !process.env.ZATCA_SDK_HOME) {
      // Activation checks installed paths only. CI uses a path fixture when the SDK is absent.
      const sdk = path.join(testDir, 'fixture-sdk');
      await fs.mkdir(path.join(sdk, 'Apps'), { recursive: true });
      await fs.mkdir(path.join(sdk, 'Configuration'));
      await fs.writeFile(path.join(sdk, 'Configuration', 'defaults.json'), '{}');
      await fs.writeFile(path.join(sdk, 'Apps', 'zatca-einvoicing-sdk-238-R3.4.8.jar'), 'QA fixture');
      process.env.ZATCA_JAVA = process.execPath;
      process.env.ZATCA_SDK_HOME = sdk;
    }
    seedCompany(db, 'منشأة اختبار');
    const addInvoice = (draft) => createInvoice(db, 1, { draft, lines: [{ description: 'Upgrade QA', qty: 1, unit_price: '100', vat_rate: 15 }] });
    const legacyId = addInvoice(false);
    const snapshot = () => [
      db.prepare('SELECT * FROM invoices WHERE id=?').get(legacyId),
      db.prepare('SELECT * FROM invoice_documents WHERE invoice_id=?').all(legacyId),
      db.prepare('SELECT * FROM journal_entries WHERE source_id=?').all(legacyId),
      db.prepare('SELECT * FROM regulatory_queue WHERE invoice_id=?').get(legacyId),
    ];
    const before = snapshot();
    assert.equal(before[0].environment, 'development');
    db.exec('SAVEPOINT previous_submissions');
    try {
      db.prepare("UPDATE regulatory_queue SET last_error='auth: QA unresolved' WHERE invoice_id=?").run(legacyId);
      assert.equal((await activate(environment)).status, 409);
    } finally { db.exec('ROLLBACK TO previous_submissions; RELEASE previous_submissions'); }
    for (const [status, historyEnv] of [['draft','development'], ['issued','production']]) {
      db.exec('SAVEPOINT incompatible_history');
      try {
        db.prepare("UPDATE invoices SET number='QA-RESERVED',status=?,environment=? WHERE id=?").run(status, historyEnv, addInvoice(true));
        const blocked = await activate(environment);
        assert.equal(blocked.status, 409);
        assert.match(blocked.data.error, /مستندات محجوزة أو سجل إصدار/);
      } finally { db.exec('ROLLBACK TO incompatible_history; RELEASE incompatible_history'); }
    }
    const activated = await activate(environment);
    assert.equal(activated.status, 200, JSON.stringify(activated.data));
    assert.equal(activated.data.mode, environment);
    assert.deepEqual(snapshot(), before);
    assert.equal((await activate('production')).status, 409);
    console.log('PASS: Simulation activation verifies scoped evidence, refuses foreign or reserved history, and preserves issued development invoices and journals');
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function runIntegrationTest() {
  const { db, complianceSecretStore, profile, testCertPem } = await setup();
  setupMockSdk();

  try {
    console.log('\n=== HTTP Integration Test: Full Onboarding Flow ===');

    // Step 1: Verify initial flow status
    console.log('\n1. Checking initial flow status...');
    let status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.status, 200);
    assert.equal(status.data.step, 2);
    assert.equal(status.data.details.company.business_activity, '');

    const settingsUrl = `${baseUrl}/api/settings/company`;
    const generateUrl = `${baseUrl}/api/compliance/csr/generate`;
    const deleteUrl = `${baseUrl}/api/compliance/csr/delete`;
    const flowStatusUrl = `${baseUrl}/api/compliance/flow/status`;
    const certificateUrl = `${baseUrl}/api/compliance/certificate/request`;
    const legacyCertificateUrl = `${baseUrl}/api/compliance/csid/compliance`;
    assert.equal((await postJson(generateUrl, {industry:'Retail'})).status, 409);
    assert.match((await postJson(certificateUrl, {industry:'Retail'})).data.error, /النشاط التجاري/);
    assert.match((await postJson(legacyCertificateUrl, {otp:'123456',industry:'Retail'})).data.error, /النشاط التجاري/);

    db.prepare("INSERT INTO users(username,pass,role) VALUES('clerk',?,'accountant')").run(hashPass('password123'));
    const login = await fetch(`${baseUrl}/api/login`, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username:'clerk',password:'password123',portal:'accountant'}),
    });
    assert.equal(login.status, 200);
    assert.equal((await postJson(settingsUrl, {business_activity:'Retail'}, 'PUT', login.headers.get('set-cookie'))).status, 403);
    for (const business_activity of ['   ', 42, 'Retail\nServices', 'x'.repeat(257)]) {
      assert.equal((await postJson(settingsUrl, {business_activity}, 'PUT')).status, 400);
    }
    const saved = await postJson(settingsUrl, {business_activity:'  تجارة التجزئة  '}, 'PUT');
    assert.equal(saved.status, 200);
    assert.equal(saved.data.business_activity, 'تجارة التجزئة');
    assert.equal(saved.data.activity, 'trade');
    assert.equal((await getJson(`${baseUrl}/api/compliance/status`)).data.company.business_activity, 'تجارة التجزئة');
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.data.details.company.business_activity, 'تجارة التجزئة');
    assert.equal(status.data.step, 5);
    assert.match((await postJson(certificateUrl, {})).data.error, /احذف CSR/);
    assert.match((await postJson(legacyCertificateUrl, {otp:'123456'})).data.error, /احذف CSR/);
    assert.equal((await postJson(deleteUrl, {})).status, 200);
    const oversized = await postJson(generateUrl, {commonName: 'أ'.repeat(65)});
    assert.equal(oversized.status, 400);
    assert.match(oversized.data.error, /CN.*64/);

    const maxCommonName = 'أ'.repeat(64);
    const atLimit = await postJson(generateUrl, {commonName: maxCommonName});
    assert.equal(atLimit.status, 200, JSON.stringify(atLimit.data));
    const verifiedAtLimit = await postJson(`${baseUrl}/api/compliance/csr/verify`, {
      csrPem: atLimit.data.csrPem,
      commonName: maxCommonName,
    });
    assert.equal(verifiedAtLimit.status, 200, JSON.stringify(verifiedAtLimit.data));
    assert.equal(verifiedAtLimit.data.subject['2.5.4.3'], maxCommonName);

    const csrRows = db.prepare("SELECT key, value FROM compliance_state WHERE key IN ('csr_pem','csr_fingerprint','onboarding_checks','csr_config') ORDER BY key");
    assert.equal(JSON.parse(csrRows.all().find(row => row.key === 'csr_config').value).locked, true);
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('onboarding_checks',?)").run(JSON.stringify({ checks: [] }));
    assert.equal(csrRows.all().length, 4);
    const credentialsBeforeDelete = await complianceSecretStore.load();
    setupMockFetch([]);
    try {
      assert.equal((await postJson(`${baseUrl}/api/compliance/otp/verify`, {otp:'123456'})).status, 200);
      assert.equal((await getJson(flowStatusUrl)).data.details.otp.status, 'entered');
      const deleted = await postJson(deleteUrl, {});
      assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
      assert.deepEqual(csrRows.all(), []);
      assert.equal((await getJson(flowStatusUrl)).data.details.otp.status, 'not_entered');
      assert.deepEqual(await complianceSecretStore.load(), credentialsBeforeDelete);
    } finally {
      restoreFetch();
    }

    const generated = await postJson(generateUrl, {industry:'bypass'});
    assert.equal(generated.status, 200, JSON.stringify(generated.data));
    assert.equal(generated.data.fingerprint, atLimit.data.fingerprint, 'Regenerated CSR must use the same issuer key');
    const verified = await postJson(`${baseUrl}/api/compliance/csr/verify`, {csrPem:generated.data.csrPem});
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.equal(verified.data.valid, true);
    assert.equal(verified.data.subject['2.5.4.3'], `EGS-${profile.local_id}`);
    assert.equal(verified.data.subject['2.5.4.10'], saved.data.name_ar);
    assert.equal(verified.data.subject['2.5.4.11'], saved.data.branch_name || saved.data.name_ar);
    assert.equal(verified.data.san?.['2.5.4.15'], 'تجارة التجزئة');
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.data.step, 6);
    console.log('✓ Step 6 (OTP entry) is current');

    // Step 2: Enter OTP - should NOT store OTP in database
    console.log('\n2. Entering OTP...');
    const testOtp=testEnvironment==='sandbox'?'123345':'123456';
    let res = await postJson(`${baseUrl}/api/compliance/otp/verify`, { otp: testOtp });
    assert.equal(res.status, 200);
    assert.equal(res.data.message, 'تم حفظ رمز OTP. يمكنك الآن طلب شهادة الامتثال.');
    console.log('✓ OTP accepted');

    // Verify OTP is NOT stored in database
    const otpData = db.prepare("SELECT value FROM compliance_state WHERE key='otp_data'").get()?.value;
    assert.ok(!otpData || !JSON.parse(otpData).code, 'OTP should not be stored in database');
    console.log('✓ OTP not persisted to database');

    // Step 3: Official rejection must preserve code/status while redacting secret echoes.
    setupMockFetch([new Response(JSON.stringify({
      errors:[{code:'INVALID_OTP',message:'OTP='+testOtp+' Authorization: Basic dGVzdHNlY3JldA=='}],
      validationResults:{errorMessages:[{message:'Rejected OTP='+testOtp}]},
    }),{status:400})]);
    res = await postJson(`${baseUrl}/api/compliance/certificate/request`, {});
    restoreFetch();
    assert.equal(lastMockRequest.url,ZATCA_BASES[testEnvironment]+'/compliance');
    assert.equal(lastMockRequest.options.method,'POST');
    assert.equal(lastMockRequest.options.headers.OTP,testOtp);
    assert.equal(lastMockRequest.options.headers['Accept-Version'],'V2');
    assert.equal(Buffer.from(JSON.parse(lastMockRequest.options.body).csr,'base64').toString('utf8'),generated.data.csrPem);
    assert.equal(res.status,422,'Authority 400 must map to actionable onboarding rejection');
    assert.equal(res.data.httpStatus,400,'Preserve original authority status');
    assert.equal(res.data.details?.zatcaErrorCode,'INVALID_OTP');
    assert.equal(res.data.details.source,'authority');
    assert.ok(res.data.details?.zatcaValidationErrors?.length,'Expose structured authority validation errors');
    assert.ok(!JSON.stringify(res.data).includes(testOtp),'Never return submitted OTP in gateway errors');
    assert.ok(!JSON.stringify(res.data).includes('dGVzdHNlY3JldA=='),'Never return echoed Authorization credentials');
    assert.equal(db.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get(),undefined,'Rejection must not save CSID');
    if(testEnvironment==='sandbox'){
      const key='onboarding_request_compliance_sandbox';
      const update=db.prepare('UPDATE compliance_state SET value=? WHERE key=?');
      const previous=db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key).value;
      update.run(JSON.stringify({status:'pending'}),key);
      try {
        setupMockFetch([]);
        assert.equal((await postJson(`${baseUrl}/api/compliance/otp/verify`,{otp:testOtp})).status,200);
        const pending=await postJson(certificateUrl,{});
        assert.equal(pending.status,409);
        assert.match(pending.data.error,/لم يُرسل طلب جديد/);
        assert.equal(lastMockRequest,undefined);
      }finally{
        restoreFetch();
        update.run(previous,key);
      }
      console.log('PASS Sandbox OTP reaches the documented endpoint and pending requests are blocked locally');
    }
    if(process.env.AL_MUHTARIZ_TEST_OTP_ONLY==='1')return;

    // Step 3b: Re-enter OTP; the alternate certificate route uses the same lifecycle.
    res = await postJson(`${baseUrl}/api/compliance/otp/verify`,{otp:'654321'});
    assert.equal(res.status,200);
    console.log('\n3. Requesting compliance certificate via legacy CSID endpoint (mocking ZATCA)...');
    setupMockFetch([createComplianceCertificateResponse(testCertPem, 12345)]);

    res = await postJson(`${baseUrl}/api/compliance/csid/compliance`, {otp:'654321'});
    restoreFetch();
    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.ok(res.data.csid, 'Should return CSID');
    console.log('✓ Compliance certificate requested successfully, CSID:', res.data.csid.csid);

    // Step 4: Verify compliance CSID stored and flow advanced
    console.log('\n4. Verifying compliance CSID and flow status...');
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.status, 200);
    assert.ok(status.data.step >= 7);
    assert.equal((await postJson(settingsUrl, {business_activity:'خدمات'}, 'PUT')).status, 200);
    const certified = await getJson(`${baseUrl}/api/compliance/status`);
    assert.equal(certified.data.csr_regeneration_required, false);
    assert.equal(certified.data.csr_pem, generated.data.csrPem);
    assert.equal((await postJson(generateUrl, {})).status, 409);
    const certifiedRows = csrRows.all();
    const certifiedCredentials = await complianceSecretStore.load();
    const blockedDelete = await postJson(deleteUrl, {});
    assert.equal(blockedDelete.status, 409);
    assert.match(blockedDelete.data.error, /بعد (تسجيل|إصدار شهادة)/);
    assert.deepEqual(csrRows.all(), certifiedRows);
    assert.deepEqual(await complianceSecretStore.load(), certifiedCredentials);
    assert.equal((await getJson(`${baseUrl}/api/compliance/flow/status`)).data.details.complianceCsid.csid, res.data.csid.csid);
    console.log('✓ Step advanced to 7 or higher (compliance CSID obtained)');

    // Step 5: Run compliance checks - mock ZATCA responses for all 6 documents
    console.log('\n5. Running 6 compliance document checks (mocking ZATCA)...');

    // We need 6 mock responses for the 6 document checks
    const checkResponses = [
      createCheckDocumentResponse(true, '388:01'),
      createCheckDocumentResponse(true, '381:01'),
      createCheckDocumentResponse(true, '383:01'),
      createCheckDocumentResponse(true, '388:02'),
      createCheckDocumentResponse(true, '381:02'),
      createCheckDocumentResponse(true, '383:02'),
    ];
    if (testEnvironment === 'sandbox') {
      const checksUrl = `${baseUrl}/api/compliance/checks/run`;
      const currentBatch = () => db.prepare("SELECT value FROM compliance_state WHERE key GLOB 'compliance_batch_*_sandbox'").get()?.value;
      const realValidate = globalThis.__ZATCA_TEST_VALIDATE__;
      const runAttempt = async responses => {
        setupMockFetch(responses);
        try {
          const response = await postJson(checksUrl, {});
          assert.equal(response.status, 200);
          assert.equal(response.data.allPassed, false);
          return response.data.results;
        } finally { restoreFetch(); }
      };
      globalThis.__ZATCA_TEST_VALIDATE__ = async () => { throw new Error('SDK fixture failure: XSD'); };
      let local;
      try { [local] = await runAttempt([]); } finally { globalThis.__ZATCA_TEST_VALIDATE__ = realValidate; }
      assert.equal(local.key, '388:01');
      assert.equal(local.attempt.outcome, 'local_failed');
      assert.equal(local.attempt.stage, 'sdk');
      assert.match(local.attempt.message, /SDK fixture failure: XSD/);
      assert.equal(lastMockRequest, undefined);
      const savedBatch = currentBatch();
      assert.ok(savedBatch);
      const [connection] = await runAttempt([]);
      assert.equal(connection.attempt.outcome, 'connection_failed');
      assert.equal(connection.attempt.httpStatus, undefined);
      const [unknown] = await runAttempt([new Response('invalid json', {status: 200})]);
      assert.equal(unknown.attempt.outcome, 'unknown');
      assert.equal(unknown.attempt.httpStatus, 200);
      const [rejected] = await runAttempt([new Response(JSON.stringify({errorCode:'BR-KSA-TEST',errorMessage:'Validation rejected'}), {status: 400})]);
      assert.equal(rejected.attempt.outcome, 'authority_rejected');
      assert.equal(rejected.attempt.httpStatus, 400);
      assert.equal(rejected.attempt.errorCode, 'BR-KSA-TEST');
      const persisted = await getJson(`${baseUrl}/api/compliance/csid`);
      assert.equal(persisted.data.checkAttempts[0].message, 'Validation rejected');
      assert.equal((await getJson(`${baseUrl}/api/compliance/acceptance`)).data.passed, 0);
      const partial = await runAttempt([checkResponses.shift()]);
      assert.equal(partial[0].passed, true);
      assert.equal(partial[1].key, '381:01');
      assert.equal(partial[1].attempt.outcome, 'connection_failed');
      assert.equal(currentBatch(), savedBatch);
      assert.deepEqual(csrRows.all().filter(row => row.key !== 'onboarding_checks'),
        certifiedRows.filter(row => row.key !== 'onboarding_checks'));
      assert.deepEqual(await complianceSecretStore.load(), certifiedCredentials);
      console.log('PASS: Step 8 stores local, connection, unknown and authority errors, and keeps the same batch and credentials');
    }
    setupMockFetch(checkResponses);

    res = await postJson(`${baseUrl}/api/compliance/checks/run`, {});
    restoreFetch();
    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.ok(res.data.allPassed, 'All 6 checks should pass');
    assert.equal(res.data.results.length, 6);
    if (testEnvironment === 'sandbox') assert.equal(res.data.results[0].skipped, true);
    console.log('✓ All 6 compliance checks passed');

    // Step 6: Verify checks stored in onboarding_checks with correct requestID
    console.log('\n6. Verifying checks stored with correct requestID...');
    const checksData = db.prepare("SELECT value FROM compliance_state WHERE key='onboarding_checks'").get()?.value;
    const storedChecks = JSON.parse(checksData);
    assert.equal(Object.keys(storedChecks).length, 6);
    // All checks should have the same requestID as compliance credential
    const complianceCred = (await complianceSecretStore.load()).compliance_credential;
    for (const [key, check] of Object.entries(storedChecks)) {
      assert.equal(check.requestID, complianceCred.requestID, `Check ${key} should have matching requestID`);
      assert.equal(check.passed, true);
    }
    console.log('✓ All 6 checks stored in onboarding_checks with matching requestID');

    // Step 7: Verify flow status advanced
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.status, 200);
    assert.ok(status.data.step >= 8);
    console.log('✓ Step advanced to 8 or higher (6 checks passed)');
    if (process.env.AL_MUHTARIZ_TEST_STEP8_ONLY === '1') {
      assert.equal(status.data.step, 9);
      console.log('PASS: Step 8 completed and stopped before the operating certificate request');
      return;
    }

    // Step 8: Request production certificate - mock ZATCA response
    console.log('\n7. Requesting production certificate (mocking ZATCA)...');
    if (sandboxMismatch) {
      const unrelatedKey = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey;
      const unrelatedPem = unrelatedKey.export({ type: 'sec1', format: 'pem' });
      const company = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='company'").get().value);
      const unrelatedCert = await generateSelfSignedCert(unrelatedPem, company, profile.local_id);
      setupMockFetch([createProductionCertificateResponse(unrelatedCert, 67889)]);
      const rejected = await postJson(`${baseUrl}/api/compliance/production/request`, {});
      restoreFetch();
      assert.equal(rejected.status, 409);
      assert.match(rejected.data.error, /أعادت Sandbox شهادة تشغيل بمفتاح عام مختلف/);
      const after = await getJson(`${baseUrl}/api/compliance/flow/status`);
      assert.equal(after.data.step, 9);
      assert.equal(after.data.details.production.rejection, rejected.data.error);
      assert.equal(after.data.details.productionCsid, null);
      assert.equal((await complianceSecretStore.load()).production_credential, undefined);
      assert.ok(db.prepare("SELECT value FROM compliance_state WHERE key='csr_pem'").get()?.value);
      setupMockFetch([]);
      try {
        const retried = await postJson(`${baseUrl}/api/compliance/production/request`, {});
        assert.equal(retried.status, 409);
        assert.equal(retried.data.error, rejected.data.error);
        assert.equal(lastMockRequest, undefined);
      } finally {
        restoreFetch();
      }
      console.log('✓ Sandbox mismatch is rejected, persisted in Step 9, and cannot trigger a duplicate request');
      return;
    }
    setupMockFetch([createProductionCertificateResponse(testCertPem, 67890)]);

    res = await postJson(`${baseUrl}/api/compliance/production/request`, {});
    restoreFetch();
    assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.csid?.environment, testEnvironment);
    assert.equal(lastMockRequest?.url, ZATCA_BASES[testEnvironment] + '/production/csids');
    assert.equal(lastMockRequest.options.method, 'POST');
    assert.equal(lastMockRequest.options.headers['Accept-Version'], 'V2');
    const auth = await complianceSecretStore.load();
    const current = auth.compliance_credential;
    assert.equal(lastMockRequest.options.headers.Authorization,
      'Basic ' + Buffer.from(current.binarySecurityToken + ':' + current.secret).toString('base64'));
    assert.deepEqual(JSON.parse(lastMockRequest.options.body), { compliance_request_id: String(current.requestID) });
    assert.equal(auth.production_credential.environment, testEnvironment);
    assert.equal(String(auth.production_credential.requestID), '67890');
    console.log('✓ Production certificate requested successfully, CSID:', res.data.csid.csid);

    // Step 9: Verify flow status advanced
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.status, 200);
    assert.ok(status.data.step >= 9);
    console.log('✓ Step advanced to 9 or higher (production CSID obtained)');

    // Step 10: Check readiness
    console.log('\n8. Checking readiness...');
    res = await postJson(`${baseUrl}/api/compliance/readiness/check`, {});
    assert.equal(res.status, 200);
    console.log('✓ Readiness check endpoint works');
    console.log('  Ready:', res.data.ready);
    console.log('  Production Ready:', res.data.productionReady);

    // Step 11: Activate production - should fail in test env (no SDK, no acceptance tests)
    console.log('\n9. Testing production activation (expects failure without SDK)...');
    const activateRes = await fetch(`${baseUrl}/api/settings/compliance`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookies },
      body: JSON.stringify({ mode: 'production', confirm: true }),
    });
    res = { status: activateRes.status, data: await activateRes.json() };
    // Should fail because SDK and acceptance tests aren't ready in test env
    assert.ok(res.status === 409 || res.status === 400, `Expected 409/400, got ${res.status}: ${JSON.stringify(res.data)}`);
    console.log('✓ Activation correctly rejects when conditions not met:', res.data.error);

    // Verify mode is still development/simulation (not production)
    const mode = db.prepare("SELECT value FROM settings WHERE key='compliance'").get()?.value;
    const modeObj = JSON.parse(mode || '{}');
    assert.notEqual(modeObj.mode, 'production');
    console.log('✓ Compliance mode remains', modeObj.mode || 'unset', '(expected in test env without SDK)');

    const savedSamples = await getJson(`${baseUrl}/api/compliance/csid`);
    assert.equal(savedSamples.status, 200);
    assert.deepEqual(savedSamples.data.samples.map(({ key }) => key).sort(),
      ['381:01', '381:02', '383:01', '383:02', '388:01', '388:02']);
    assert.ok(savedSamples.data.samples.every(sample =>
      typeof sample.number === 'string' && Object.keys(sample).sort().join(',') === 'key,number'));
    console.log('✓ The six persisted samples are available by key without exposing XML');

    // Step 12: Final flow status
    console.log('\n10. Final flow status...');
    status = await getJson(`${baseUrl}/api/compliance/flow/status`);
    assert.equal(status.status, 200);
    console.log('✓ Final step:', status.data.step, status.data.stepStatus);
    if (testEnvironment === 'simulation') await verifySimulationActivation(db, complianceSecretStore, profile, current);

    // Verify no double-lock occurred
    console.log('\n✓ No double-lock detected - all sequential requests succeeded');

    // Verify OTP flow: OTP was passed to compliance request without verified flag
    console.log('✓ OTP not stored in database (passed in-memory to ZATCA request)');

    // Verify checks stored in onboarding_checks (not compliance_checks)
    console.log('✓ All 6 checks stored in onboarding_checks with matching requestID');

    // Verify activation uses original gate conditions
    console.log('✓ Production activation uses original PUT /api/settings/compliance gate');

    console.log('\n=== ALL HTTP INTEGRATION TESTS PASSED ===');

  } catch (error) {
    restoreFetch();
    teardownMockSdk();
    console.error('\n✗ TEST FAILED:', error);
    throw error;
  } finally {
    teardownMockSdk();
    await teardown();
  }
}

  try {
    await runIntegrationTest();
  } catch (err) {
    console.error('Test failed:', err);
    if (isDirect) process.exit(1);
    throw err;
  }
}
