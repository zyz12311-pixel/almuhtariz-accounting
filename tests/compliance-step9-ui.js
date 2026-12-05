import assert from 'node:assert/strict';
import { renderCompliance } from '../web/compliance.js';

for (const [environment, step, label] of [
  ['sandbox', 9, 'طلب شهادة تشغيل Sandbox'],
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
      production: environment === 'sandbox' ? { rejection } : undefined,
    },
  };
  const responses = {
    'compliance/flow/status': flow,
    'compliance/status': { mode: 'development', credential: {}, counts: {}, company: {}, seller_errors: [], acceptance },
    'compliance/lists/queue': { rows: [] },
    'compliance/attempts': { rows: [] },
    'compliance/acceptance': acceptance,
    'compliance/csid': { compliance: complianceCsid },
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
  assert.ok(button?.includes(label));
  assert.equal(/\bdisabled\b/.test(button), step !== 9);
  if (environment === 'sandbox') assert.ok(html.includes(rejection));
}
console.log('Compliance Step 9 panel renders in Sandbox and production');
