import assert from 'node:assert/strict';
import { renderCompliance } from '../web/compliance.js';

for (const [environment, step, label, rejectionSaved, activeCertificate] of [
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox', true],
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox', false],
  ['sandbox', 10, 'طلب شهادة تشغيل Sandbox', false, true],
  ['production', 9, 'طلب CSID الإنتاج'],
  ['production', 8, 'طلب CSID الإنتاج'],
]) {
  const acceptance = { passed: 6, total: 16, pending: 10, items: [] };
  const complianceCsid = { environment, status: 'active' };
  const rejection = 'أعادت Sandbox شهادة تشغيل بمفتاح عام مختلف عن مفتاح الوحدة.';
  const flow = {
    step, totalSteps: 10, onboarding_environment: environment, errors: [], warnings: [],
    details: {
      acceptance, company: {}, key: {}, csr: {}, otp: {}, complianceCsid,
      production: rejectionSaved ? { rejection } : undefined,
    },
  };
  const responses = {
    'compliance/flow/status': flow,
    'compliance/status': { mode: 'development', credential: {}, counts: {}, company: {}, seller_errors: [], acceptance },
    'compliance/lists/queue': { rows: [] },
    'compliance/attempts': { rows: [] },
    'compliance/acceptance': acceptance,
    'compliance/csid': { compliance: complianceCsid, production: activeCertificate ? { environment, status: 'active', csid: 'fixture' } : null },
  };
  const captured = Symbol('captured markup before binding browser events');
  let html;
  try {
    await renderCompliance({
      api: async key => responses[key],
      esc: value => String(value ?? ''),
      shell(markup) { html = markup; throw captured; },
    });
  } catch (error) {
    if (error !== captured) throw error;
  }
  const button = html.match(/<button[^>]+id="flow-prod-request"[^>]*>[^<]+<\/button>/)?.[0];
  if (activeCertificate) assert.equal(button, undefined);
  else assert.ok(button?.includes(label));
  if (!activeCertificate) assert.equal(/\bdisabled\b/.test(button), step !== 9);
  const trialSucceeded = 'نجح اختبار طلب الشهادة في Sandbox';
  const operatingInactive = 'شهادة التشغيل غير مفعّلة للوحدة.';
  assert.equal(html.includes(trialSucceeded), Boolean(rejectionSaved || activeCertificate));
  assert.equal(html.includes(operatingInactive), environment === 'sandbox' && !activeCertificate);
  assert.equal(html.includes(rejection), Boolean(rejectionSaved));
  assert.equal(html.includes('شهادة التشغيل محفوظة ونشطة في Sandbox'), Boolean(activeCertificate));
}
console.log('Compliance Step 9 panel renders in Sandbox and production');
