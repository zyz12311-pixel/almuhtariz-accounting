import assert from 'node:assert/strict';
import { renderCompliance } from '../web/compliance.js';

for (const [environment, step, label, rejectionSaved, activeCertificate, sandboxExamplePassed] of [
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox', true],
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox', false],
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox', false, false, true],
  ['sandbox', 10, 'طلب شهادة تشغيل Sandbox', false, true],
  ['production', 9, 'طلب CSID الإنتاج'],
  ['production', 9, 'طلب CSID الإنتاج', false, false, true],
  ['production', 8, 'طلب CSID الإنتاج'],
  ['simulation', 10, 'طلب CSID الإنتاج', false, true],
]) {
  const acceptance = { passed: environment === 'simulation' ? 16 : 6, total: 16, pending: environment === 'simulation' ? 0 : 10, items: [] };
  const complianceCsid = { environment, status: 'active' };
  const rejection = 'أعادت Sandbox شهادة تشغيل بمفتاح عام مختلف عن مفتاح الوحدة.';
  const flow = {
    step, totalSteps: 10, onboarding_environment: environment, errors: [], warnings: [],
    details: {
      acceptance, company: {}, key: {}, csr: {}, otp: {}, complianceCsid,
      production: rejectionSaved ? { rejection } : sandboxExamplePassed ? { sandboxTestPassed: true } : undefined,
    },
  };
  const samples = ['388:01', '381:01', '383:01', '388:02', '381:02', '383:02']
    .map((key, index) => ({ key, number: 'SIM-' + index }));
  const responses = {
    'compliance/flow/status': flow,
    'compliance/status': { mode: 'development', credential: {}, counts: {}, company: {}, seller_errors: [], acceptance },
    'compliance/lists/queue': { rows: [] },
    'compliance/attempts': { rows: [] },
    'compliance/acceptance': acceptance,
    'compliance/csid': { environment, samples, compliance: complianceCsid, production: activeCertificate ? { environment, status: 'active', csid: 'fixture' } : null },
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
  const sampleRecognized = environment === 'sandbox' && Boolean(sandboxExamplePassed);
  if (!activeCertificate) assert.equal(/\bdisabled\b/.test(button), step !== 9 || sampleRecognized);
  const selector = html.match(/<select id="onboarding-check-source"[^>]*>[\s\S]*?<\/select>/)?.[0];
  assert.ok(selector);
  for (const { key, number } of samples) {
    assert.ok(selector.includes('value="' + key + '"'));
    assert.ok(selector.includes(number));
  }
  assert.ok(selector.includes('value="external"'));
  assert.match(html, /<input id="onboarding-check-xml"[^>]+\bhidden\b/);
  const trialSucceeded = 'نجح اختبار طلب الشهادة في Sandbox';
  const operatingInactive = 'شهادة التشغيل غير مفعّلة للوحدة.';
  assert.equal(html.includes(trialSucceeded), environment === 'sandbox' && Boolean(sandboxExamplePassed || activeCertificate));
  assert.equal(html.includes('أعادت البوابة شهادة تحمل مفتاح المثال'), sampleRecognized);
  assert.equal(html.includes('id="flow-sandbox-example-passed"'), sampleRecognized);
  assert.equal(html.includes(operatingInactive), environment === 'sandbox' && !activeCertificate);
  assert.equal(html.includes(rejection), Boolean(rejectionSaved));
  assert.equal(html.includes('شهادة التشغيل محفوظة ونشطة في Sandbox'), environment === 'sandbox' && Boolean(activeCertificate));
  if (environment === 'simulation') assert.match(html, /<button class="p" id="flow-prod-activate" >تفعيل المحاكاة/);
}
console.log('Compliance Step 9 panel renders in Sandbox and production; Simulation activation is available after acceptance');
