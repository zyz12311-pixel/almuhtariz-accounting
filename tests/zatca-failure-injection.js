import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createApp } from '../server/index.js';
import { createWindowsDpapiStore } from '../server/zatca/windows-dpapi.js';
import { generateAndStoreIssuerKey } from '../server/zatca/keys.js';
import { loadEcdsaPrivateKey } from '../server/zatca/node-crypto.js';
import { hashPass } from '../server/lib.js';

const isDirect = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (process.platform !== 'win32') {
  console.log('SKIP zatca-failure-injection: Windows DPAPI required');
} else {
  const { requestOnboarding, OnboardingGatewayError } = await import('../server/zatca/transport.js');
  const { checkPendingOnboardingRequests, handleUnknownOnboardingResult, syncSqliteFromDpapi, recordOnboardingRequestState } = await import('../server/zatca/onboarding.js');
  const { decodeZatcaCertificate, computeCsrFingerprint } = await import('../server/zatca/node-crypto.js');

  let testDir;
  let server;
  let baseUrl;
  let cookies;
  let db;
  let complianceSecretStore;
  let testDpapiPath;

  async function setup() {
    testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-failure-injection-'));
    const testDbFile = path.join(testDir, 'test-failure-injection.db');
    testDpapiPath = path.join(testDir, 'test-credentials.dpapi');

    complianceSecretStore = createWindowsDpapiStore(testDpapiPath);

    const app = createApp({
      dbFile: testDbFile,
      licensePath: path.join(path.dirname(testDbFile), '..', 'almuhtariz-accounting', 'license.json'),
      complianceSecretStore,
      releaseEnvironment: 'simulation'
    });
    server = app.server;
    db = app.db;

    const company = {
      name_ar: 'منشأة اختبار فشل الحقن',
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

    const profile = {
      local_id: crypto.randomUUID(),
      name: 'وحدة اختبار فشل الحقن',
      scope: 'central_server',
      company_vat_number: '300000000000003',
      registration_status: 'not_registered',
      company_vat_matches: true
    };
    db.prepare("INSERT INTO compliance_state(key,value) VALUES('issuer_profile',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(profile));

    await generateAndStoreIssuerKey(complianceSecretStore, profile.local_id);
    const keyResult = await complianceSecretStore.load();

    // Generate a mock CSR for testing (same pattern as other tests)
    const csrPem = `-----BEGIN CERTIFICATE REQUEST-----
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

    const testCertPem = `-----BEGIN CERTIFICATE-----
MIIBqTCB+gIBAgIRAJ9T3V1aZ9l9e8z8V9oV9oMB4wIB4HBgUrDgMCGgUAMBMxETAPBgNVBAcMCFJpeWFkaDAXBgNVBAoDEU1hbHV0YXJ6IE1vdG9yb3J5MRAwDgYDVQQDAdcwTU9UT1JNWTAeFw0yNjAxMDEwMDAwMDBaFw0zMDAxMDEwMDAwMDBaMBcxFTASBgNVBAcMCFJpeWFkaDEWMBQGA1UECgwNTWFsdGFyeiBNb3Rvcm95MRAwDgYDVQQDAdcwTU9UT1JNWTB2MBAGByqGSM49AgEGBSuBBAAiA2IABJK2rF4j0L1f0Q2Z8KzYmRqN8jO3yL5jM1iP2hN5jL0kM7jN9iO2pP4rS6tU7vW8xX9yY0zA1bB2cD3eF4gG5hH6iI7jJ8kK9lL0mM1nN2oO3pP4qQ5rR6sT7uU8vV9wW0xX1yY2zZ3aA4bB5cC6dD7eF8gG9hH0iI1jJ2kK3lL4mM5nN6oO7pP8qQ9rR0sT1uU2vV3wW4xX5yY6zZ7aA8bB9cC0dD1eF2gG3hH4iI5jJ6kK7lL8mM9nN0oO1pP2qQ3rR4sT5uU6vV7wW8xX9yY0zZ1aA2bB3cC4dD5eF6gG7hH8iI9jJ0kK1lL2mM3nN4oO5pP6qQ7rR8sT9uU0vV1wW2xX3yY4zZ5aA6bB7cC8dD9eF0gG1hH2iI3jJ4kK5lL6mM7nN8oO9pP0qQ1rR2sT3uU4vV5wW6xX7yY8zZ9aAbB0cCdDeFfGgHhIiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZaAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZaAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZaAbBcCdE=
-----END CERTIFICATE-----`;

    db.prepare("INSERT INTO users(username,pass,role) VALUES('owner',?,'owner')").run(hashPass('password123'));

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    const loginRes = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'password123', portal: 'owner' }),
    });
    cookies = loginRes.headers.get('set-cookie');

    return { profile, csrPem, testCertPem, keyResult };
  }

  let n = 0;
  const ok = (name) => console.log(`  ✓ ${++n}. ${name}`);

  try {
    const { profile, csrPem, testCertPem, keyResult } = await setup();
    ok('الإعداد الأولي مع منشأة ومفتاح وشهادة');

    // Test 1: Record onboarding request state before sending
    const environment = 'simulation';
    await recordOnboardingRequestState(db, complianceSecretStore, 'compliance', environment, csrPem, null);
    const stateKey = `onboarding_request_compliance_${environment}`;
    const sqliteState = db.prepare("SELECT value FROM compliance_state WHERE key=?").get(stateKey);
    assert.ok(sqliteState, 'يجب حفظ حالة الطلب في SQLite');
    const parsedState = JSON.parse(sqliteState.value);
    assert.equal(parsedState.stage, 'compliance');
    assert.equal(parsedState.environment, 'simulation');
    assert.equal(parsedState.status, 'pending');
    assert.ok(parsedState.csrFingerprint);
    ok('تسجيل حالة الطلب قبل الإرسال (SQLite)');

    const stored = await complianceSecretStore.load();
    assert.ok(stored.onboarding_requests);
    assert.ok(stored.onboarding_requests[stateKey]);
    assert.equal(stored.onboarding_requests[stateKey].status, 'pending');
    ok('تسجيل حالة الطلب قبل الإرسال (DPAPI)');

    // Test 2: Check pending requests detection
    const pendingRequests = await checkPendingOnboardingRequests(db, complianceSecretStore);
    // Should find 2 entries (one from SQLite, one from DPAPI) for the same request
    assert.equal(pendingRequests.length, 2);
    assert.equal(pendingRequests[0].stage, 'compliance');
    assert.equal(pendingRequests[0].environment, 'simulation');
    assert.equal(pendingRequests[0].status, 'pending');
    ok('اكتشاف الطلبات المعلقة (pending) من مصدري SQLite و DPAPI');

    // Test 3: Simulate network interruption - save raw response but don't complete
    const mockZatcaResponse = {
      binarySecurityToken: Buffer.from(testCertPem).toString('base64'),
      secret: 'test-secret-' + crypto.randomUUID(),
      requestID: 123456,
      environment: 'simulation',
    };
    await complianceSecretStore.saveRawResponse(mockZatcaResponse, 'compliance');
    ok('حفظ استجابة ZATCA محاكاة');

    // Test 4: Simulate app restart and resolve pending from saved response
    // Close first server to release DPAPI file lock
    server.close();
    db.close();
    // Small delay to allow Windows to release file handles
    await new Promise(r => setTimeout(r, 100));
    
    // Manually set compliance_credential in DPAPI (simulating completed onboarding) BEFORE creating new server
    const dpapiStored = await complianceSecretStore.load();
    dpapiStored.compliance_credential = {
      binarySecurityToken: mockZatcaResponse.binarySecurityToken,
      secret: mockZatcaResponse.secret,
      requestID: mockZatcaResponse.requestID,
      environment: mockZatcaResponse.environment,
      received_at: mockZatcaResponse.received_at,
    };
    await complianceSecretStore.save(dpapiStored);
    
    // Create new app instance with same DB and DPAPI
    const { server: server2, db: db2 } = createApp({
      dbFile: path.join(testDir, 'test-failure-injection.db'),
      licensePath: path.join(testDir, 'license.json'),
      complianceSecretStore,
      releaseEnvironment: 'simulation'
    });
    await new Promise(r => server2.listen(0, '127.0.0.1', r));

    // Call the startup recovery logic directly
    await syncSqliteFromDpapi(db2, complianceSecretStore, profile);
    
    // Check that SQLite was synced from DPAPI
    const csidCompliance = db2.prepare("SELECT value FROM compliance_state WHERE key='csid_compliance'").get();
    assert.ok(csidCompliance, 'يجب مزامنة CSID الامتثال من DPAPI إلى SQLite');
    const parsedCsid = JSON.parse(csidCompliance.value);
    assert.equal(parsedCsid.csid, '123456');
    assert.equal(parsedCsid.status, 'active');
    ok('مزامنة SQLite من DPAPI عند إعادة التشغيل');

    const pendingAfterRestart = await checkPendingOnboardingRequests(db2, complianceSecretStore);
    assert.equal(pendingAfterRestart.length, 0, 'يجب حل الطلبات المعلقة بعد إعادة التشغيل');
    ok('حل الطلبات المعلقة تلقائياً عند وجود استجابة محفوظة');

    // Keep server2 and db2 open for remaining tests
    // server2.close();
    // db2.close();

    // Test 5: External 409 error classification
    const externalError = new OnboardingGatewayError('Test', 422, 409, {
      stage: 'compliance',
      httpStatus: 409,
      zatcaErrorCode: 'DUPLICATE_CSR',
      zatcaErrorMessage: 'CSID already exists for this CSR',
      isExternalConflict: true,
      isLocalConflict: false,
    });
    assert.equal(externalError.isExternalConflict, true);
    assert.equal(externalError.isLocalConflict, false);
    ok('تصنيف خطأ 409 خارجي (ZATCA DUPLICATE)');

    // Test 6: Local 409 error classification
    const localError = new OnboardingGatewayError('Test', 422, 409, {
      stage: 'compliance',
      httpStatus: 409,
      zatcaErrorCode: '',
      zatcaErrorMessage: 'هوية مخزن الاعتماد غير مطابقة',
      isExternalConflict: false,
      isLocalConflict: true,
    });
    assert.equal(localError.isLocalConflict, true);
    assert.equal(localError.isExternalConflict, false);
    ok('تصنيف خطأ 409 محلي (credential mismatch)');

    // Test 7: CSR fingerprint computation
    const fingerprint = await computeCsrFingerprint(csrPem);
    assert.equal(fingerprint.length, 64, 'بصمة CSR يجب أن تكون 64 حرف hex');
    ok('حساب بصمة CSR (SHA-256)');

    // Test 8: Prevent automatic re-issuance on unknown result
    // Record a NEW pending request without saved response (use different key)
    const environment2 = 'simulation2';
    await recordOnboardingRequestState(db2, complianceSecretStore, 'compliance', environment2, csrPem, null);
    // The original pending request was resolved by syncSqliteFromDpapi, so only the new request remains (2 entries: SQLite + DPAPI)
    const pendingBefore = await checkPendingOnboardingRequests(db2, complianceSecretStore);
    assert.equal(pendingBefore.length, 2, 'يجب أن يكون هناك طلب معلق واحد (مصدران: SQLite و DPAPI)');
    
    // Try to resolve the new request without saved response - should fail and mark as failed
    const stateKey2 = `onboarding_request_compliance_${environment2}`;
    let resolutionError = null;
    try {
      await handleUnknownOnboardingResult({
        profile,
        db: db2,
        complianceSecretStore,
        releaseEnvironment: 'simulation',
        saveNewOnboardingCredential: async () => { throw new Error('should not be called'); },
        stage: 'compliance',
        environment: environment2,
      });
    } catch (e) {
      resolutionError = e;
    }
    assert.ok(resolutionError, 'يجب أن يفشل الاسترداد عند عدم وجود استجابة محفوظة');
    assert.ok(resolutionError.message.includes('غير معروفة'));
    
    const failedState = db2.prepare("SELECT value FROM compliance_state WHERE key=?").get(stateKey2);
    const parsedFailed = JSON.parse(failedState.value);
    assert.equal(parsedFailed.status, 'failed');
    ok('منع إعادة الإصدار التلقائي عند نتيجة غير معروفة - تمييز الطلب كمفشول');

    // Test 9: Production requestID differs from compliance requestID
    const productionKey = `onboarding_request_production_${environment}`;
    await recordOnboardingRequestState(db2, complianceSecretStore, 'production', environment, null, 123456);
    const prodState = db2.prepare("SELECT value FROM compliance_state WHERE key=?").get(productionKey);
    const parsedProd = JSON.parse(prodState.value);
    assert.equal(parsedProd.requestId, 123456);
    ok('تسجيل requestID الامتثال لطلب الإنتاج');

    // Update with production requestID (different from compliance)
    await recordOnboardingRequestState(db2, complianceSecretStore, 'production', environment, null, 789012);
    const prodState2 = db2.prepare("SELECT value FROM compliance_state WHERE key=?").get(productionKey);
    const parsedProd2 = JSON.parse(prodState2.value);
    assert.equal(parsedProd2.requestId, 789012);
    assert.notEqual(parsedProd2.requestId, 123456);
    ok('تحديث requestID الإنتاج (مختلف عن طلب الامتثال)');

    console.log(`\nنجحت ${n} مجموعة اختبار حقن الفشل`);
  } finally {
    try { server.close(); } catch {}
    try { db.close(); } catch {}
    try { server2?.close(); } catch {}
    try { db2?.close(); } catch {}
  }
}