import { createHash } from 'node:crypto';

const items = [
  ['standard-invoice', 'فاتورة ضريبية — 388', 'محلي ورسمي'],
  ['standard-credit-note', 'إشعار دائن ضريبي — 381', 'محلي ورسمي'],
  ['standard-debit-note', 'إشعار مدين ضريبي — 383', 'محلي ورسمي'],
  ['simplified-invoice', 'فاتورة مبسطة — 388', 'محلي ورسمي'],
  ['simplified-credit-note', 'إشعار دائن مبسط — 381', 'محلي ورسمي'],
  ['simplified-debit-note', 'إشعار مدين مبسط — 383', 'محلي ورسمي'],
  ['xml-hash', 'تطابق بصمة XML مع SDK', 'رسمي'],
  ['digital-signature', 'التحقق من التوقيع الرقمي', 'محلي ورسمي'],
  ['qr-code', 'التحقق من QR', 'محلي ورسمي'],
  ['icv-pih', 'تسلسل ICV وPIH', 'محلي ورسمي'],
  ['concurrent-issuance', 'اختبار الإصدار المتزامن', 'محلي'],
  ['network-interruption', 'اختبار انقطاع الاتصال', 'محلي'],
  ['certificate-expiry', 'اختبار الشهادة المنتهية والملغاة', 'محلي'],
  ['backup-restore', 'اختبار النسخ والاستعادة', 'محلي'],
  ['entity-isolation', 'اختبار استقلال منشأتين', 'محلي'],
  ['accounting-regression', 'إعادة الاختبارات المحاسبية الشاملة', 'محلي'],
].map(([id, label, scope]) => Object.freeze({ id, label, scope, status: 'pending', evidence: null }));

const documentKeys = new Map([
  ['standard-invoice', '388:01'],
  ['standard-credit-note', '381:01'],
  ['standard-debit-note', '383:01'],
  ['simplified-invoice', '388:02'],
  ['simplified-credit-note', '381:02'],
  ['simplified-debit-note', '383:02'],
]);

export function complianceAcceptance({ db, credential, environment } = {}) {
  const requestID = credential?.requestID;
  if (!db || !requestID || credential.environment !== environment) {
    return { total: items.length, passed: 0, pending: items.length, items };
  }
  const read = db.prepare('SELECT value FROM compliance_state WHERE key=?');
  const storedBatch = read.get(`compliance_batch_${requestID}_${environment}`)?.value;
  let batch;
  let checks;
  let bundle;
  try {
    batch = JSON.parse(storedBatch || 'null');
    checks = JSON.parse(read.get('onboarding_checks')?.value || 'null');
  } catch {
    return { total: items.length, passed: 0, pending: items.length, items };
  }
  if (batch?.complianceRequestID !== requestID || batch.environment !== environment ||
      !Array.isArray(batch.documents) || !checks) {
    return { total: items.length, passed: 0, pending: items.length, items };
  }
  try {
    bundle = JSON.parse(read.get(`acceptance_evidence_${requestID}_${environment}`)?.value || 'null');
  } catch {
    bundle = null;
  }
  const batchDigest = createHash('sha256').update(storedBatch).digest('hex');
  const testEvidence = environment === 'sandbox' && bundle?.environment === environment &&
    bundle.batchDigest === batchDigest ? bundle.items : null;
  const evaluated = items.map(item => {
    const key = documentKeys.get(item.id);
    if (!key) {
      const result = testEvidence?.[item.id];
      if (!result || !['passed','failed'].includes(result.status) ||
          !Number.isFinite(Date.parse(result.checkedAt)) || typeof result.detail !== 'string' ||
          !Array.isArray(result.proofs) || !result.proofs.length ||
          !result.proofs.every(proof => typeof proof?.file === 'string' && /^[a-z0-9_.-]{1,120}$/i.test(proof.file) &&
            /^[a-f0-9]{64}$/i.test(proof.sha256))) return item;
      return { ...item, status: result.status, evidence: {
        source: 'acceptance-test-run', environment, checkedAt: result.checkedAt,
        detail: result.detail, proofs: result.proofs,
      } };
    }
    const documents = batch.documents.filter(document => document?.key === key);
    const document = documents[0];
    const check = checks[key];
    if (documents.length !== 1 || !check || check.requestID !== requestID ||
        !document.uuid || document.uuid !== check.uuid ||
        !document.invoiceHash || document.invoiceHash !== check.invoiceHash ||
        !Number.isFinite(Date.parse(check.checked_at))) return item;
    const passed = check.passed === true && ['PASS', 'WARNING'].includes(check.status);
    return { ...item, status: passed ? 'passed' : 'failed', evidence: {
      source: 'zatca-onboarding-check', environment, checkedAt: check.checked_at,
      result: ['PASS', 'WARNING', 'ERROR'].includes(check.status) ? check.status : 'UNKNOWN',
    } };
  });
  const passed = evaluated.filter(item => item.status === 'passed').length;
  return { total: items.length, passed, pending: items.length - passed, items: evaluated };
}
