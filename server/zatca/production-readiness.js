// Read-only readiness for an already activated production environment.
// Dependencies are supplied only by the server; no request data can override them.
export async function evaluateActiveProductionReadiness({
  mode, environment, engineConfigured, issuerConfigured, csrConfigured,
  resetPending, legacyCredentials, acceptance,
  readOnboardingReadiness, verifyBinding, verifyRevocation
}) {
  const checks = [];
  const add = (name, passed, failure) => checks.push({
    name, passed: passed === true, required: true,
    message: passed === true ? 'مكتمل' : failure,
  });
  const production = mode === 'production' && environment === 'production';
  add('بيئة الإنتاج ومحرك الإصدار', production && engineConfigured === true,
    'بيئة الإنتاج أو محرك الإصدار غير جاهز');
  add('وحدة الإصدار وCSR', issuerConfigured === true && csrConfigured === true,
    'وحدة الإصدار أو CSR غير مكتمل أو غير مطابق');
  add('حالة الاعتماد', resetPending === false && legacyCredentials === false,
    'إعادة ربط معلقة أو بيانات اعتماد قديمة');
  const acceptancePassed = Number.isInteger(acceptance?.total) && acceptance.total > 0 &&
    acceptance.passed === acceptance.total && acceptance.pending === 0 && acceptance.failed === 0;
  add('قائمة القبول الحالية', acceptancePassed, 'اختبارات القبول الحالية غير مكتملة');

  const sdkIds = new Set(['xml-hash', 'digital-signature', 'qr-code', 'icv-pih']);
  const sdkItems = (acceptance?.items || []).filter(item => sdkIds.has(item.id));
  const sdkValidated = production && sdkItems.some(item => item.id === 'xml-hash') &&
    sdkItems.some(item => item.id === 'icv-pih') && sdkItems.every(item =>
      item.status === 'passed' && item.evidence?.source === 'official-sdk' &&
      item.evidence.environment === 'production');
  add('أدلة SDK للمستندات الحالية', sdkValidated, 'أدلة التحقق الرسمي غير مكتملة أو غير مطابقة');

  let onboarding = null;
  let certificate = null;
  let revocation = 'unknown';
  if (production && engineConfigured && issuerConfigured && csrConfigured && !resetPending && !legacyCredentials) {
    try { onboarding = await readOnboardingReadiness(); } catch { /* fail closed */ }
    try { certificate = await verifyBinding(); } catch { /* fail closed */ }
    if (certificate) {
      try { revocation = await verifyRevocation(certificate); } catch { /* fail closed */ }
    }
  }
  const onboardingPassed = onboarding?.ready === true && onboarding?.productionReady === true &&
    onboarding?.environment === 'production' && Array.isArray(onboarding.checks) &&
    onboarding.checks.length > 0 && onboarding.checks.every(row => !row.required || row.passed === true);
  add('فحص متطلبات الربط وSDK', onboardingPassed, 'فحص متطلبات الربط أو إعداد SDK غير ناجح');
  if (Array.isArray(onboarding?.checks)) {
    for (const row of onboarding.checks) {
      // Keep diagnostics safe: do not expose exception text or secret-store contents.
      if (row.required && row.passed !== true) add(row.name, false, 'فشل التحقق');
    }
  }
  add('مطابقة CSID والشهادة ومفتاح KSP', Boolean(certificate),
    'تعذر التحقق من مطابقة شهادات CSID والمفتاح غير القابل للتصدير');
  add('قائمة إلغاء الشهادات CRL', revocation === 'valid',
    revocation === 'revoked' ? 'الشهادة ملغاة' :
      revocation === 'expired' ? 'الشهادة منتهية' : 'تعذر إثبات صلاحية الشهادة بقائمة إلغاء موقعة وسارية');

  const ready = checks.every(row => row.passed === true);
  return {
    ready, productionReady: ready, environment, checks,
    officialSdkValidated: sdkValidated,
    summary: ready ? 'الإنتاج مفعّل وجاهز للإصدار الرسمي' :
      'الإنتاج غير جاهز: ' + checks.filter(row => !row.passed).map(row => row.name).join('؛ '),
  };
}
