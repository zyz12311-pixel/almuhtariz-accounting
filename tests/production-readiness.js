import assert from 'node:assert/strict';
import { evaluateActiveProductionReadiness } from '../server/zatca/production-readiness.js';

// Isolated unit tests: no ZATCA calls, Windows key export, or live credentials.
const acceptance = {
  total: 16, passed: 16, pending: 0, failed: 0,
  items: ['xml-hash','digital-signature','qr-code','icv-pih'].map(id => ({
    id, status: 'passed', evidence: { source: 'official-sdk', environment: 'production' },
  })),
};
const good = {
  mode: 'production', environment: 'production', engineConfigured: true,
  issuerConfigured: true, csrConfigured: true, resetPending: false, legacyCredentials: false,
  acceptance, readOnboardingReadiness: async () => ({
    ready: true, productionReady: true, environment: 'production',
    checks: [{ name: 'SDK', required: true, passed: true }],
  }),
  verifyBinding: async () => 'unit-test-certificate',
  verifyRevocation: async certificate => {
    assert.equal(certificate, 'unit-test-certificate');
    return 'valid';
  },
};
const ready = await evaluateActiveProductionReadiness(good);
assert.equal(ready.ready, true);
assert.equal(ready.productionReady, true);
assert.equal(ready.officialSdkValidated, true);
assert.ok(ready.checks.every(check => check.passed));
assert.ok(!JSON.stringify(ready).includes('unit-test-certificate'));

const cases = [
  ['development', { mode: 'development' }],
  ['simulation', { environment: 'simulation' }],
  ['sandbox', { environment: 'sandbox' }],
  ['restart needed', { engineConfigured: false }],
  ['issuer mismatch', { issuerConfigured: false }],
  ['missing CSR', { csrConfigured: false }],
  ['reset pending', { resetPending: true }],
  ['legacy credentials', { legacyCredentials: true }],
  ['acceptance incomplete', { acceptance: { ...acceptance, passed: 15, pending: 1 } }],
  ['acceptance empty', { acceptance: { ...acceptance, total: 0, passed: 0 } }],
  ['wrong SDK evidence environment', { acceptance: { ...acceptance, items: acceptance.items.map(item => ({
    ...item, evidence: { ...item.evidence, environment: 'sandbox' },
  })) } }],
  ['SDK missing', { readOnboardingReadiness: async () => ({ ready: false, productionReady: false, checks: [] }) }],
  ['SDK returns inconsistent result', { readOnboardingReadiness: async () => ({
    ready: true, productionReady: true, environment: 'production', checks: [{ name: 'SDK', required: true, passed: false }],
  }) }],
  ['readiness exception', { readOnboardingReadiness: async () => { throw Error('private diagnostic'); } }],
  ['key mismatch', { verifyBinding: async () => { throw Error('private diagnostic'); } }],
  ['CRL unknown', { verifyRevocation: async () => 'unknown' }],
  ['CRL revoked', { verifyRevocation: async () => 'revoked' }],
  ['CRL expired', { verifyRevocation: async () => 'expired' }],
  ['CRL failure', { verifyRevocation: async () => { throw Error('private diagnostic'); } }],
];
for (const [name, overrides] of cases) {
  const result = await evaluateActiveProductionReadiness({ ...good, ...overrides });
  assert.equal(result.ready, false, name);
  assert.equal(result.productionReady, false, name);
  assert.ok(result.checks.some(check => !check.passed), name);
  assert.ok(!JSON.stringify(result).includes('private diagnostic'), name);
}
console.log('production readiness: positive and ' + cases.length + ' fail-closed cases passed');
