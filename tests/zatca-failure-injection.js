import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BitString, Integer, ObjectIdentifier, Sequence, Set, UTCTime, Utf8String, fromBER } from 'asn1js';

const installRoot = process.env.ZATCA_QA_INSTALL_ROOT;
const serverModule = name => import(installRoot
  ? pathToFileURL(path.join(installRoot, 'server', name))
  : new URL('../server/' + name, import.meta.url));
const { openDb } = await serverModule('db.js');
const { createZatcaCsr } = await serverModule('zatca/csr.js');
const { computeCsrFingerprint } = await serverModule('zatca/node-crypto.js');
const {
  checkPendingOnboardingRequests, getRequiredComplianceKeys, handleUnknownOnboardingResult,
  requestComplianceCsid, requestProductionCsid, resumeOnboarding, syncSqliteFromDpapi,
} = await serverModule('zatca/onboarding.js');
const { OnboardingGatewayError } = await serverModule('zatca/transport.js');
const { createWindowsDpapiStore } = await serverModule('zatca/windows-dpapi.js');
const portalAcceptance = process.argv.includes('--portal-acceptance');

function makeCertificate(keyPair) {
  const algorithm = new Sequence({ value: [new ObjectIdentifier({ value: '1.2.840.10045.4.3.2' })] });
  const name = new Sequence({ value: [new Set({ value: [new Sequence({ value: [
    new ObjectIdentifier({ value: '2.5.4.3' }), new Utf8String({ value: 'Isolated Recovery QA' }),
  ] })] })] });
  const now = Date.now();
  const validity = new Sequence({ value: [
    new UTCTime({ valueDate: new Date(now - 60_000) }), new UTCTime({ valueDate: new Date(now + 86_400_000) }),
  ] });
  const spki = fromBER(keyPair.publicKey.export({ format: 'der', type: 'spki' })).result;
  const body = new Sequence({ value: [new Integer({ value: 1 }), algorithm, name, validity, name, spki] });
  const signature = sign('sha256', Buffer.from(body.toBER()), keyPair.privateKey);
  return new X509Certificate(Buffer.from(new Sequence({ value: [
    body, algorithm, new BitString({ valueHex: signature }),
  ] }).toBER()));
}

async function testInterruptedCertificateRequest(stage, environment = 'simulation', scenario = 'timeout') {
  const temporary = mkdtempSync(path.join(tmpdir(), 'almuhtariz-certificate-recovery-'));
  const dbFile = path.join(temporary, 'qa.db');
  const storeFile = path.join(temporary, 'credentials.dpapi');
  let contents = {};
  const responses = new Map();
  const openStore = () => portalAcceptance ? {
    has: () => Object.keys(contents).length > 0,
    load: async () => structuredClone(contents),
    save: async value => { contents = structuredClone(value); },
    loadRawResponse: async stage => structuredClone(responses.get(stage) ?? null),
    saveRawResponse: async (value, stage) => { responses.set(stage, structuredClone(value)); },
  } : createWindowsDpapiStore(storeFile);
  const stateKey = 'onboarding_request_' + stage + '_' + environment;
  const profile = { local_id: 'recovery-test-unit', company_vat_number: '300000000000003', company_vat_matches: true };
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const privateKeyPem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const certificate = makeCertificate(keyPair);
  const token = certificate.raw.toString('base64');
  const unrelatedPair = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const csrConfig = {
    commonName: 'QA-original-unit', serialNumber: '1-QA|2-Test|3-recovery-test-unit',
    organizationIdentifier: profile.company_vat_number, organizationUnitName: 'QA Branch',
    organizationName: 'Isolated QA', countryName: 'SA', invoiceType: '1000', location: 'Riyadh',
    industry: 'Retail', template: 'PREZATCA-Code-Signing',
  };
  const csrPem = createZatcaCsr({ privateKeyPem, config: csrConfig }).csrPem;
  const otherCsr = createZatcaCsr({ privateKeyPem, config: { ...csrConfig, commonName: 'QA-changed-CSR' } }).csrPem;
  const csrFingerprint = computeCsrFingerprint(csrPem);
  const complianceId = 'qa-compliance-id';
  const requestId = stage === 'production' ? 'qa-production-id' : complianceId;
  const isProduction = stage === 'production';
  const responseToken = scenario === 'mismatched-operating-certificate'
    ? makeCertificate(unrelatedPair).raw.toString('base64') : token;
  const raw = {
    binarySecurityToken: responseToken, secret: 'isolated-test-secret', requestID: requestId,
    environment, issuerId: profile.local_id, vat: profile.company_vat_number, csrFingerprint,
    ...(isProduction ? { complianceRequestId: complianceId } : {}),
  };

  let db;
  let store;
  let outbound = 0;
  let saved = 0;
  const originalFetch = globalThis.fetch;
  const put = (key, value) => db.prepare('INSERT INTO compliance_state VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  const get = key => db.prepare('SELECT value FROM compliance_state WHERE key=?').get(key)?.value;
  const targetCredential = stage + '_credential';
  const saveCredential = async (issuer, savedStage, response, savedEnvironment) => {
    assert.deepEqual(issuer, profile);
    assert.equal(savedStage, stage);
    assert.equal(savedEnvironment, environment);
    assert.equal(response.requestID, requestId);
    assert.equal(response.binarySecurityToken, token);
    const restoredCert = new X509Certificate(Buffer.from(response.binarySecurityToken, 'base64'));
    assert.ok(restoredCert.publicKey.equals(keyPair.publicKey));
    saved++;
    const stored = await store.load();
    await store.save({ ...stored, certificate_pem: restoredCert.toString(),
      [targetCredential]: { binarySecurityToken: token, requestID: requestId, environment },
    });
    put('csid_' + stage, JSON.stringify({ csid: requestId, status: 'active', environment }));
    return { ok: true };
  };
  const args = () => ({ profile, db, complianceSecretStore: store, releaseEnvironment: environment, saveNewOnboardingCredential: saveCredential });
  const request = (saveNewOnboardingCredential = saveCredential) => {
    const requestArgs = { ...args(), saveNewOnboardingCredential };
    return isProduction ? requestProductionCsid(requestArgs) : requestComplianceCsid({ ...requestArgs, csrPem, otp: '123456' });
  };
  const recover = () => handleUnknownOnboardingResult({ ...args(), stage, environment });
  const conflict = error => error instanceof OnboardingGatewayError && error.status === 409;
  const checkStillPending = async () => {
    const state = JSON.parse(get(stateKey));
    const stored = await store.load();
    const protectedState = stored.onboarding_requests[stateKey];
    assert.deepEqual(protectedState, state);
    assert.equal(state.status, 'pending');
    assert.equal(state.stage, stage);
    assert.equal(state.environment, environment);
    assert.equal(state.csrFingerprint, csrFingerprint);
    assert.equal(state.requestId, isProduction ? complianceId : null);
    assert.equal(get('csid_' + stage), undefined);
    assert.equal(stored[targetCredential], undefined);
    assert.equal(saved, 0);
    assert.equal(outbound, 1);
  };

  try {
    db = openDb(dbFile);
    store = openStore();
    await store.save({
      issuer_id: profile.local_id,
      private_key_pem: privateKeyPem,
      ...(isProduction ? {
        certificate_pem: certificate.toString(),
        compliance_credential: { binarySecurityToken: token, secret: raw.secret, requestID: complianceId, environment },
      } : {}),
    });
    put('csr_pem', scenario === 'mismatched-csr'
      ? createZatcaCsr({ privateKeyPem: unrelatedPair.privateKey.export({ type: 'pkcs8', format: 'pem' }), config: csrConfig }).csrPem
      : csrPem);
    put('csr_config', JSON.stringify(csrConfig));
    if (isProduction) {
      if (scenario === 'mismatched-compliance-certificate') {
        const stored = await store.load();
        await store.save({ ...stored, compliance_credential: { ...stored.compliance_credential,
          binarySecurityToken: makeCertificate(unrelatedPair).raw.toString('base64') } });
      }
      put('csid_compliance', JSON.stringify({ csid: complianceId, environment, status: 'active' }));
      put('onboarding_checks', JSON.stringify(Object.fromEntries(getRequiredComplianceKeys('1000')
        .map(key => [key, { requestID: complianceId, passed: true }]))));
    }
    globalThis.fetch = async (url, options) => {
      outbound++;
      const path = { simulation: 'simulation', sandbox: 'developer-portal', production: 'core' }[environment];
      assert.equal(new URL(url).pathname, '/e-invoicing/' + path + (isProduction ? '/production/csids' : '/compliance'));
      assert.equal(options.method, 'POST');
      if (isProduction) {
        assert.equal(options.headers['Accept-Version'], 'V2');
        assert.equal(options.headers.Authorization, 'Basic ' + Buffer.from(token + ':' + raw.secret).toString('base64'));
        assert.deepEqual(JSON.parse(options.body), { compliance_request_id: complianceId });
      }
      if (scenario !== 'timeout') return Response.json(raw);
      throw Object.assign(new Error('Isolated authority timeout'), { name: 'TimeoutError' });
    };

    if (scenario === 'mismatched-csr' || scenario === 'mismatched-compliance-certificate') {
      await assert.rejects(request, conflict);
      assert.equal(outbound, 0);
      assert.equal(get(stateKey), undefined);
      console.log(`PASS: ${environment} ${scenario} blocked before transmission`);
      return;
    }
    if (scenario === 'mismatched-operating-certificate') {
      await assert.rejects(request, conflict);
      assert.equal(JSON.parse(get(stateKey)).status, 'pending');
      assert.equal(get('csid_production'), undefined);
      assert.equal((await store.load()).production_credential, undefined);
      assert.equal((await store.loadRawResponse('production')).binarySecurityToken, responseToken);
      await assert.rejects(request, conflict);
      assert.equal(outbound, 1);
      assert.equal(saved, 0);
      console.log(`PASS: ${environment} mismatched operating certificate preserved for review without resubmission`);
      return;
    }

    if (scenario !== 'timeout') {
      const interrupted = new Error('Interrupted before request closure');
      if (scenario === 'save-failed') {
        await assert.rejects(request(async () => { throw interrupted; }), interrupted);
        assert.equal(JSON.parse(get(stateKey)).status, 'pending');
        assert.equal((await store.load()).onboarding_requests[stateKey].status, 'pending');
        assert.equal(get('csid_' + stage), undefined);
        assert.equal((await store.load())[targetCredential], undefined);
        await recover();
      } else if (scenario === 'after-save') {
        const save = store.save.bind(store);
        store.save = async value => {
          if (value.onboarding_requests?.[stateKey]?.status === 'resolved') throw interrupted;
          return save(value);
        };
        await assert.rejects(request, interrupted);
        assert.equal(JSON.parse(get(stateKey)).status, 'pending');
        assert.equal((await store.load()).onboarding_requests[stateKey].status, 'pending');
        assert.equal(JSON.parse(get('csid_' + stage)).csid, requestId);
        assert.equal((await store.load())[targetCredential].requestID, requestId);
        db.close();
        db = openDb(dbFile);
        store = openStore();
        await syncSqliteFromDpapi(db, store, profile);
      } else {
        assert.equal((await request()).ok, true);
      }
      assert.equal(JSON.parse(get('csid_' + stage)).csid, requestId);
      assert.equal(JSON.parse(get(stateKey)).status, 'resolved');
      assert.equal((await store.load()).onboarding_requests[stateKey].status, 'resolved');
      assert.equal((await checkPendingOnboardingRequests(db, store)).length, 0);
      assert.equal(outbound, 1);
      console.log('PASS: ' + environment + ' ' + stage + ' ' + scenario + ' resolved with one submission');
      return;
    }

    await assert.rejects(request, error => error instanceof OnboardingGatewayError && error.httpStatus === 504);
    await checkStillPending();
    await assert.rejects(recover, conflict);
    await assert.rejects(request, conflict);
    await checkStillPending();

    const sqliteState = get(stateKey);
    db.prepare('DELETE FROM compliance_state WHERE key=?').run(stateKey);
    db.close();
    db = null;
    db = openDb(dbFile);
    store = openStore();
    assert.equal(get(stateKey), undefined);
    await assert.rejects(request, conflict);
    assert.equal(outbound, 1);
    assert.equal((await store.load()).onboarding_requests[stateKey].status, 'pending');
    assert.ok((await checkPendingOnboardingRequests(db, store)).some(state => state.stage === stage && state.environment === environment));
    put(stateKey, sqliteState);

    const mismatches = [
      { environment: environment === 'sandbox' ? 'production' : 'sandbox' },
      { issuerId: 'another-unit' },
      { vat: '399999999800003' },
      { csrFingerprint: computeCsrFingerprint(otherCsr) },
      { csrFingerprint: undefined },
      ...(isProduction ? [{ complianceRequestId: 'another-compliance-request' }] : []),
    ];
    for (const mismatch of mismatches) {
      await store.saveRawResponse({ ...raw, ...mismatch }, stage);
      await assert.rejects(recover, conflict);
      await assert.rejects(request, conflict);
      await assert.rejects(() => resumeOnboarding(args()), conflict);
      await checkStillPending();
    }

    await store.saveRawResponse(raw, stage);
    put('csr_pem', otherCsr);
    await assert.rejects(recover, conflict);
    await assert.rejects(request, conflict);
    await checkStillPending();
    put('csr_pem', csrPem);

    const saveFailure = new Error('Isolated local credential-save failure');
    await assert.rejects(() => resumeOnboarding({ ...args(), saveNewOnboardingCredential: async () => { throw saveFailure; } }), saveFailure);
    await checkStillPending();

    const resumed = await resumeOnboarding(args());
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.stage, stage);
    assert.equal(saved, 1);
    assert.equal(outbound, 1);
    const resolved = JSON.parse(get(stateKey));
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.csrFingerprint, csrFingerprint);
    assert.deepEqual((await store.load()).onboarding_requests[stateKey], resolved);
    assert.equal(JSON.parse(get('csid_' + stage)).csid, requestId);
    if (isProduction) assert.notEqual(requestId, complianceId);

    db.prepare('DELETE FROM compliance_state WHERE key=?').run('csid_' + stage);
    await syncSqliteFromDpapi(db, store, profile);
    assert.equal(JSON.parse(get('csid_' + stage)).csid, requestId);
    assert.equal((await checkPendingOnboardingRequests(db, store)).length, 0);
    if (portalAcceptance) {
      console.log('PASS: ' + environment + ' ' + stage + ' timeout restored without resubmission');
    } else {
      console.log('PASS: ' + stage + ' timeout, SQLite rollback to DPAPI-only, mismatches rejected, and verified response restored without resubmission');
    }
  } finally {
    globalThis.fetch = originalFetch;
    db?.close();
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (portalAcceptance) {
  for (const environment of ['sandbox', 'production']) {
    for (const stage of ['compliance', 'production']) {
      for (const scenario of ['timeout', 'direct', 'after-save', 'save-failed']) {
        await testInterruptedCertificateRequest(stage, environment, scenario);
      }
    }
    for (const scenario of ['mismatched-csr', 'mismatched-compliance-certificate', 'mismatched-operating-certificate']) {
      await testInterruptedCertificateRequest('production', environment, scenario);
    }
  }
} else if (process.platform === 'win32') {
  await testInterruptedCertificateRequest('compliance');
  await testInterruptedCertificateRequest('production');
  for (const environment of ['sandbox', 'production']) {
    await testInterruptedCertificateRequest('compliance', environment, 'direct');
    await testInterruptedCertificateRequest('production', environment, 'direct');
  }
  await testInterruptedCertificateRequest('compliance', 'sandbox', 'after-save');
  await testInterruptedCertificateRequest('production', 'production', 'after-save');
  await testInterruptedCertificateRequest('compliance', 'production', 'save-failed');
} else {
  console.log('SKIP zatca-failure-injection: Windows DPAPI required');
}
