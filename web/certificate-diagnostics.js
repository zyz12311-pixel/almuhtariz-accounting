const sizeLimits = { issuer: 64 * 1024, crl: 16 * 1024 * 1024 };
const statusText = {
  full: 'تم التحقق من الملفين', partial: 'تم حفظ نتائج صحيحة جزئيًا',
  unavailable: 'تعذر الحصول على ملفات تحقق مطابقة', missing: 'تعذر استخراج شهادة الإنتاج',
};

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('تعذر قراءة الملف المختار.'));
    reader.readAsDataURL(file);
  });
}

function element(tag, text, parent) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function renderResult(section, report) {
  section.replaceChildren();
  const banner = element('p', statusText[report.status] || 'انتهى الفحص', section);
  banner.className = report.status === 'full' && report.certificateState.startsWith('سارية') ? 'msg ok' : 'msg';
  element('p', `حالة الشهادة في هذا الفحص: ${report.certificateState}`, section);
  if (report.certificate) {
    const info = element('dl', '', section);
    info.className = 'certificate-diagnostics-fields';
    const cert = report.certificate;
    const dates = new Intl.DateTimeFormat('ar-SA-u-ca-gregory', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Riyadh' });
    for (const [label, value, direction] of [
      ['الجهة المصدرة', cert.issuer, 'auto'], ['معرّف AKI', cert.aki || 'غير مدرج', 'auto'],
      ['بصمة SHA-256', cert.fingerprint, 'ltr'], ['تبدأ الصلاحية', dates.format(new Date(cert.validFrom)), 'rtl'],
      ['تنتهي الصلاحية', dates.format(new Date(cert.validTo)), 'rtl'], ['مرجع الثقة للمُصدر', report.trust || 'تعذر إثباته', 'rtl'],
    ]) {
      element('dt', label, info);
      element('dd', value, info).dir = direction;
    }
  }
  if (report.files.length) element('p', `الملفات المحفوظة: ${report.files.join('، ')}`, section);
  const attempts = element('details', '', section);
  element('summary', `المحاولات والنتائج (${report.attempts.length})`, attempts);
  if (report.status !== 'full') attempts.open = true;
  const list = element('ul', '', attempts);
  for (const item of report.attempts) {
    const line = element('li', item.detail + ' ', list);
    element('bdi', item.source, line);
  }
  if (report.status !== 'full') {
    element('h3', 'خيارات عند تعذّر الحصول على الملفات', section);
    const options = element('ul', '', section);
    for (const text of report.alternatives) element('li', text, options);
  }
}

export function renderCertificateDiagnostics(container, api) {
  container.innerHTML = `<section class="card certificate-diagnostics" aria-labelledby="certificate-diagnostics-heading">
    <h2 id="certificate-diagnostics-heading">تشخيص شهادة الإنتاج</h2>
    <p>استخرج بيانات الشهادة وافحص ملفات التحقق المحفوظة على هذا الجهاز. تبقى النتائج في مجلد مستقل.</p>
    <div class="certificate-diagnostics-actions">
      <button type="button" class="p" data-run>استخراج معلومات الشهادة وملفات التحقق</button>
      <button type="button" data-retry hidden>إعادة محاولة الجلب</button>
      <button type="button" data-folder hidden>فتح مجلد النتائج</button>
    </div>
    <details class="certificate-diagnostics-inputs">
      <summary>اختيار الملفات يدويًا ومرجع الثقة</summary>
      <label>شهادة المُصدر <input type="file" data-issuer accept=".pem,.crt,.cer,.der"></label>
      <label>قائمة الإلغاء <input type="file" data-crl accept=".crl,.pem,.der"></label>
      <label>بصمة SHA-256 للمُصدر من مصدر رسمي مستقل <input dir="ltr" type="text" data-pin maxlength="95" spellcheck="false" autocomplete="off"></label>
      <button type="button" data-manual>تحقق من الملفات المختارة</button>
    </details>
    <p data-progress aria-live="polite" class="hint"></p>
    <section data-result aria-label="نتائج التشخيص"></section>
  </section>`;
  const get = name => container.querySelector(`[data-${name}]`);
  const progress = get('progress'), controls = [...container.querySelectorAll('button, input')];
  let report;
  async function run(network, manual) {
    controls.forEach(node => { node.disabled = true; });
    get('result').setAttribute('aria-busy', 'true');
    progress.textContent = network ? 'جارٍ فحص روابط التوزيع والتحقق من الملفات…' : 'جارٍ قراءة الشهادة والتحقق محليًا…';
    try {
      const body = { network, issuerPin: get('pin').value.trim() };
      if (report?.id) body.previous = report.id;
      if (manual || network) {
        for (const [kind, limit] of Object.entries(sizeLimits)) {
          const file = get(kind).files[0];
          if (!file) continue;
          if (!file.size || file.size > limit) throw new Error(kind === 'issuer' ? 'حجم شهادة المُصدر خارج الحد المسموح (64 كيلوبايت).' : 'حجم قائمة الإلغاء خارج الحد المسموح (16 ميغابايت).');
          body[kind] = await toBase64(file);
        }
        if (manual && !body.issuer && !body.crl) throw new Error('اختر شهادة المُصدر أو قائمة الإلغاء للتحقق منها.');
      }
      report = await api('local-diagnostics/zatca', { method: 'POST', body });
      renderResult(get('result'), report);
      get('retry').hidden = false;
      get('folder').hidden = false;
      progress.textContent = report.status === 'full' ? 'حُفظ التقرير في مجلد النتائج.' : 'حُفظ التقرير والخطاب الفني في مجلد النتائج.';
    } catch (error) { progress.textContent = error.message; }
    finally {
      controls.forEach(node => { node.disabled = false; });
      get('result').removeAttribute('aria-busy');
    }
  }
  get('run').onclick = () => run(false, false);
  get('manual').onclick = () => run(false, true);
  get('retry').onclick = () => {
    if (window.confirm('هل تسمح بمحاولة الاتصال بروابط التوزيع المدرجة في شهادة الإنتاج؟ لا تُرسل بيانات اعتماد أو مفاتيح.')) run(true, false);
  };
  get('folder').onclick = async () => {
    try { await api('local-diagnostics/zatca/folder', { method: 'POST', body: { id: report.id } }); }
    catch (error) { progress.textContent = error.message; }
  };
}
