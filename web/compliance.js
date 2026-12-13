const stateLabels={blocked:'محجوب',ready:'جاهز',sending:'قيد الإرسال',accepted:'مقبول',rejected:'مرفوض',retry:'إعادة محاولة'};
const credentialLabels={valid:'سارية',expiring:'قريبة الانتهاء',expired:'منتهية',revoked:'ملغاة',unknown:'غير مؤكدة',
 'verification-unavailable':'تعذّر الوصول إلى دليل الإلغاء','incomplete-chain':'سلسلة الثقة غير مكتملة','invalid-evidence':'دليل الإلغاء غير صالح',
 'unverified-offline-allowed':'جاهز محليًا في وضع الاختبار؛ حالة الإلغاء غير مؤكدة',
 'not-yet-valid':'لم يبدأ السريان',mismatch:'غير مطابقة',unavailable:'الاعتماد غير متاح',unconfigured:'غير مهيأة'};
const issuerScopeLabels={central_server:'الخادم المركزي للمنشأة',independent_branch:'خادم فرع مستقل'};
const issuerKeyStateLabels={generated:'مولد ومحفوظ داخل DPAPI',missing:'لم يولّد بعد',identity_required:'أنشئ ملف الوحدة أولاً',identity_mismatch:'المخزن لا يطابق هوية الوحدة',invalid:'المفتاح المحفوظ غير صالح',unavailable:'DPAPI غير متاح على هذا الخادم'};
const csidTypeLabels={compliance:'CSID الامتثال',production:'CSID الإنتاج'};
const csidStatusLabels={active:'نشط',pending_csr:'في انتظار CSR',expired:'منتهي',revoked:'ملغى'};
const acceptanceStatusLabels={passed:'مجتاز',pending:'قيد التنفيذ',failed:'فاشل',not_started:'لم يبدأ'};
const checkStageLabels = {prepare:'تجهيز المستند', sdk:'التحقق المحلي بـ SDK', authority:'فحص الهيئة', save_result:'حفظ النتيجة'};
const checkOutcomeLabels = {local_failed:'فشل محلي', authority_rejected:'رفض الهيئة', connection_failed:'تعذّر الاتصال', unknown:'نتيجة غير مؤكدة', in_progress:'لم تُحفظ نتيجة نهائية'};

function complianceCheckMessage(attempt) {
  if (!attempt) return 'فحوصات الامتثال غير مكتملة';
  return [...new Set([attempt.key, checkStageLabels[attempt.stage], checkOutcomeLabels[attempt.outcome],
    attempt.httpStatus && `HTTP ${attempt.httpStatus}`, attempt.errorCode, attempt.message,
    ...(attempt.errors || []), ...(attempt.warnings || [])].filter(Boolean))].join(' · ');
}
const modeLabels={development:'تطوير',simulation:'محاكاة',production:'إنتاج',sandbox:'مطوّرون (Sandbox)'};
const dateLabel=value=>value?new Date(value).toLocaleString('ar-SA-u-nu-latn'):'—';
let lastComplianceRequestFailure;

const localDiagnosticsHost = () => ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
const diagnosticsCard = `<section class="card certificate-diagnostics" aria-labelledby="certificate-diagnostics-heading">
  <h2 id="certificate-diagnostics-heading">تشخيص شهادة الإنتاج</h2>
  <p>استخرج بيانات الشهادة وافحص ملفات التحقق المحفوظة على هذا الجهاز. تبقى النتائج في مجلد مستقل.</p>
  <button type="button" class="p" id="certificate-diagnostics-run">استخراج معلومات الشهادة وملفات التحقق</button>
  <div id="certificate-diagnostics-results"></div>
</section>`;
function bindCertificateDiagnostics(api) {
  const button = document.querySelector('#certificate-diagnostics-run');
  if (!button) return;
  const results = document.querySelector('#certificate-diagnostics-results');
  let runLocal;
  button.onclick = async event => {
    if (!event.isTrusted || button.disabled) return;
    button.disabled = true;
    try {
      if (!runLocal) {
        const { renderCertificateDiagnostics } = await import('./certificate-diagnostics.js');
        if (!results.isConnected) return;
        runLocal = renderCertificateDiagnostics(results, api, button);
      }
      await runLocal();
    } catch (error) {
      results.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}

export async function renderCompliance({api,shell,esc,loadSignal}){
  const results=await Promise.all([
    api('compliance/flow/status',{signal:loadSignal}),
    api('compliance/status',{signal:loadSignal}),
    api('compliance/lists/queue',{signal:loadSignal}),
    api('compliance/attempts',{signal:loadSignal}),
    api('compliance/acceptance',{signal:loadSignal}),
    api('compliance/csid',{signal:loadSignal}),
  ]).catch(async error => {
    if (loadSignal?.aborted || !localDiagnosticsHost()) throw error;
    const state = await api('state', { signal: loadSignal }).catch(() => null);
    if (loadSignal?.aborted || state?.production_diagnostics_available !== true) throw error;
    shell(`<h1>الفوترة والهيئة</h1><section class="card flow-progress" aria-label="التحقق من الجاهزية">
      <p class="msg" role="alert">تعذّر تحميل بيانات الجاهزية. ${esc(error.message)}</p>
    </section>${diagnosticsCard}`);
    bindCertificateDiagnostics(api);
    return null;
  });
  if (!results) return;
  const [flowState,state,queuePage,attemptPage,acceptance,csid]=results;

  const {pagedView}=await import('./paged-view.js');
  const documentLabels = {
    '388:01':'فاتورة قياسية','381:01':'إشعار دائن قياسي','383:01':'إشعار مدين قياسي',
    '388:02':'فاتورة مبسطة','381:02':'إشعار دائن مبسط','383:02':'إشعار مدين مبسط',
  };
  const samples = csid.samples || [];
  const requiredDocumentKeys=csid.requiredKeys || [];
  const canRefreshArchivedChecks = state.mode === 'development' && samples.length > 0 &&
    ['simulation','production'].includes(csid.environment);
  const checksAvailable = csid.compliance?.status === 'active' && (!csid.production || canRefreshArchivedChecks);
  const canActivate = state.mode === 'development' && csid.production?.status === 'active' &&
    csid.production.environment === csid.environment && acceptance.passed === acceptance.total;
  const activationLabel = csid.environment === 'simulation' ? 'تفعيل المحاكاة' :
    csid.environment === 'production' ? 'تفعيل الإنتاج' : 'تفعيل بيئة الإصدار';
  const diagnosticsAvailable = state.production_diagnostics_available === true && localDiagnosticsHost();
  const credentialState=state.certificate_configured?(credentialLabels[state.credential.state]||'غير معروفة'):'غير مهيأة';
  const issuer=state.issuer_profile;
  const requestContext=JSON.stringify([issuer?.local_id,flowState.onboarding_environment,state.csr_fingerprint]);
  if(csid.compliance||lastComplianceRequestFailure?.context!==requestContext)lastComplianceRequestFailure=undefined;
  const lastFailure=lastComplianceRequestFailure?.message;
  const issuerKey=state.issuer_key;
  const issuerKeyState=issuerKey?.configured?(issuerKeyStateLabels[issuerKey.state]||'مولد'):issuerKeyStateLabels[issuerKey?.state]||'غير معروف';

  const modeLabel = modeLabels[state.mode] || state.mode;

  // Dynamic production alert based on actual state
  let productionAlert = '';
  if (state.restart_required) {
    productionAlert = '<section class="compliance-alert" role="status"><strong>يلزم إعادة تشغيل التطبيق</strong><span>بيئة الإصدار المحددة: '+esc(modeLabel)+'</span></section>';
  } else if (state.mode !== 'production') {
    productionAlert = '<section class="compliance-alert" role="status"><strong>وضع التشغيل الحالي: '+esc(modeLabel)+'</strong><span>التطبيق يعمل في بيئة '+esc(modeLabel)+'. للانتقال إلى الإنتاج، يجب استكمال جميع متطلبات الهيئة.</span></section>';
  } else {
    const hasProductionCsid = csid.production?.status === 'active' && csid.production.environment === 'production';
    const operations = state.operations || {};
    const label = value => ({authorized:'الاعتماد متاح للإرسال', 'check-at-stamp':'آخر فحص ناجح ويُعاد التحقق قبل الختم',
      'sdk-unavailable':'SDK غير متاح'})[value] || credentialLabels[value] || 'لم تُحدد';
    const verification = state.credential?.verification;
    productionAlert = `<section class="compliance-alert" aria-label="حالة تشغيل الإنتاج"><strong>الإنتاج مفعّل</strong>
      <dl class="compliance-facts">
        <div><dt>الربط</dt><dd>${hasProductionCsid ? 'اعتماد الإنتاج محفوظ ونشط محليًا' : 'اعتماد الإنتاج غير نشط محليًا'}</dd></div>
        <div><dt>شهادة الإنتاج</dt><dd>${esc(credentialState)} · الانتهاء ${esc(dateLabel(state.credential?.expires_at))}</dd></div>
        <div><dt>القبول</dt><dd>${esc(`${acceptance.passed}/${acceptance.total}`)}</dd></div>
        <div><dt>التخليص</dt><dd>${esc(label(operations.clearance))}</dd></div>
        <div><dt>الختم المحلي</dt><dd>${esc(label(operations.stamp))}</dd></div>
        <div><dt>الإبلاغ</dt><dd>${esc(label(operations.reporting))} · بانتظار الإبلاغ ${esc(state.reporting_ready || 0)}</dd></div>
        <div><dt>التحقق من الإلغاء</dt><dd>${esc(label(verification?.state))}</dd></div>
      </dl>${operations.stamp==='unverified-offline-allowed' ? '<p>تعذّر التحقق من الإلغاء قبل الختم. يُرسل المستند إلى الهيئة للإبلاغ، وتُسجّل نتيجة ردها عند وصولها.</p>' : ''}</section>`;
  }

  const metric=(label,value,detail)=>'<article class="card compliance-metric"><span>'+label+'</span><strong>'+esc(value)+'</strong><small>'+detail+'</small></article>';
  const queueRows=rows=>rows.map(row=>{
    const retry=row.state==='blocked'&&String(row.last_error||'').startsWith('auth:');
    const documentLink=row.accounting_status==='issued'?'<a href="/api/invoices/'+encodeURIComponent(row.invoice_id)+'/xml">XML النهائي</a>':'لا يوجد XML نهائي';
    return '<tr><td>'+esc(row.number||'—')+'</td><td>'+(row.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td><span class="status '+(row.state==='accepted'?'issued':row.state==='rejected'?'compliance-failed':'draft')+'">'+esc(stateLabels[row.state]||row.state)+'</span><small class="compliance-substatus">محاسبي: '+esc(row.accounting_status)+'</small></td><td>'+esc(row.last_error||'—')+'</td><td>'+documentLink+(retry?'<button type="button" class="compliance-retry" data-retry="'+esc(row.invoice_id)+'">إعادة للطابور</button>':'')+'</td></tr>';
  }).join('');
  const attemptRows=rows=>rows.map(row=>'<tr><td>'+esc(row.number||'—')+'</td><td>'+(row.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td>'+esc(stateLabels[row.outcome]||row.outcome)+'</td><td>'+esc(row.response_code??'—')+'</td><td>'+esc(dateLabel(row.finished_at))+'</td><td><details><summary>عرض التفاصيل</summary><pre class="compliance-response" dir="auto">'+esc(row.response_summary)+'</pre></details></tr>').join('');

  const acceptanceRows=acceptance.items.map((item,index)=>{
    const itemStatus = acceptanceStatusLabels[item.status] || item.status || 'قيد التنفيذ';
    const statusClass = item.status === 'passed' ? 'issued' : item.status === 'failed' ? 'compliance-failed' : 'draft';
    const recorded = item.evidence;
    let evidence = recorded?.source === 'zatca-onboarding-check'
      ? esc([modeLabels[recorded.environment], recorded.result, dateLabel(recorded.checkedAt)].join(' · '))
      : recorded ? esc(recorded) : 'لا يوجد دليل مسجل';
    if (recorded?.source === 'official-sdk') {
      evidence = '<details><summary>SDK 3.4.8</summary><ul>'+
        recorded.documents.map(doc=>'<li><bdi>'+esc(doc.uuid)+'</bdi><br><code dir="ltr">'+esc(doc.xmlSha256)+'</code><br>'+esc(dateLabel(doc.checkedAt))+'</li>').join('')+
        '</ul></details>';
    }
    if (recorded?.source === 'acceptance-test-run') {
      evidence = esc([modeLabels[recorded.environment], recorded.detail, dateLabel(recorded.checkedAt)].join(' · '))+
        '<details><summary>ملفات الدليل وبصماتها</summary><ul>'+
        recorded.proofs.map(proof=>'<li><bdi>'+esc(proof.file)+'</bdi><br><code dir="ltr">'+esc(proof.sha256)+'</code></li>').join('')+
        '</ul></details>';
    }
    return '<tr><td>'+(index+1)+'</td><td>'+esc(item.label)+'</td><td>'+esc(item.scope)+'</td><td><span class="status '+statusClass+'">'+esc(itemStatus)+'</span></td><td>'+evidence+'</td></tr>';
  }).join('');

  const csidCard=(csid,type)=>{const c=csid[type];if(!c)return'<p class="hint">'+csidTypeLabels[type]+' غير مطلوب بعد.</p>';return'<dl class="compliance-facts"><div><dt>CSID</dt><dd dir="ltr">'+esc(c.csid)+'</dd></div><div><dt>الحالة</dt><dd><span class="status '+(c.status==='active'?'issued':'draft')+'">'+esc(csidStatusLabels[c.status]||c.status)+'</span></dd></div><div><dt>تاريخ الطلب</dt><dd>'+esc(dateLabel(c.requested_at))+'</dd></div><div><dt>تاريخ الانتهاء</dt><dd>'+esc(dateLabel(c.expires_at))+'</dd></div>'+(c.compliance_csid?'<div><dt>CSID الامتثال المرجعي</dt><dd dir="ltr">'+esc(c.compliance_csid)+'</dd></div>':'')+'</dl>';};

  shell(`<header class="page-heading compliance-heading"><div><span class="eyebrow">مركز قيادة الربط</span><h1>الفوترة والهيئة</h1><p>مسار موجه خطوة بخطوة لربط النظام بهيئة الزكاة والضريبة والجمارك. لا يمكن تجاوز أي مرحلة قبل استيفاء متطلباتها.</p></div><span class="status draft">بيئة ${esc(modeLabel)} · الخطوة ${flowState.step} من ${flowState.totalSteps}</span></header>

  ${flowState.warnings.length?`<section class="compliance-alert" role="status">${flowState.warnings.map(w=>'<p>'+esc(w)+'</p>').join('')}</section>`:''}
  ${flowState.errors.length?`<section class="compliance-alert" role="status" style="background:#fdeaea;border-color:#e53935;color:#c62828;"><strong>متطلبات معلقة</strong>${flowState.errors.map(e=>'<p>'+esc(e)+'</p>').join('')}</section>`:''}
  ${issuer?`<section class="card"><h2>إدارة دورة الربط</h2>
    <p>تحديث التطبيق يحفظ البيانات وحالة الربط. تجديد الشهادة يحفظ هوية الوحدة وسلسلة ICV وPIH. إعادة الربط تمسح بيانات دورة التسجيل المحلية وتبقي الفواتير والقيود.</p>
    <button type="button" id="compliance-reinitialize">إعادة الربط من البداية</button>
    <p id="compliance-reinitialize-result" role="status"></p>
  </section>`:''}
  ${productionAlert}

  <section class="flow-progress" aria-label="تقدم مسار الربط">
    <p id="flow-onboarding-result" role="status" class="${lastFailure?'hint error':''}" ${lastFailure?'':'hidden'}>${lastFailure?esc('طلب شهادة الامتثال — '+lastFailure):''}</p><div class="flow-steps-container">${buildFlowHtml()}</div>
  </section>

    ${diagnosticsAvailable ? diagnosticsCard : ''}

  <section class="grid compliance-metrics" aria-label="ملخص حالات الامتثال">
    ${metric('الفواتير المعتمدة',Number(state.counts.cleared)+Number(state.counts.reported),'تخليص وإبلاغ مقبولان')}
    ${metric('الفواتير المعلقة',state.counts.pending,'جاهزة أو قيد الإرسال أو إعادة المحاولة')}
    ${metric('مرفوضة أو محجوبة',Number(state.counts.rejected)+Number(state.counts.blocked),'تحتاج مراجعة المالك')}
    ${metric('اختبارات القبول',acceptance.passed+' / '+acceptance.total, acceptance.passed !== acceptance.total ? (acceptance.total - acceptance.passed)+' قيد التنفيذ' : 'مكتملة')}
  </section>

  <section class="grid compliance-two">
    <article class="card"><div class="section-heading"><h3>بيانات المنشأة ووحدة الإصدار</h3><span class="status draft">${issuer?(state.issuer_configured?'وحدة مسجلة وشهادة محفوظة':issuer.registration_status==='registered'?'وحدة مسجلة والاعتماد غير مهيأ':'ملف وحدة محلي غير مسجل'):'هوية الوحدة غير مهيأة'}</span></div>
      <dl class="compliance-facts"><div><dt>المنشأة</dt><dd>${esc(state.company.name_ar||'غير مكتمل')}</dd></div><div><dt>الرقم الضريبي</dt><dd dir="ltr">${esc(state.company.vat_number||'غير مكتمل')}</dd></div>${issuer?'<div><dt>معرّف الملف المحلي (ليس EGS رسميًا)</dt><dd dir="ltr">'+esc(issuer.local_id)+'</dd></div><div><dt>نطاق الخادم</dt><dd>'+esc(issuerScopeLabels[issuer.scope]||'غير معروف')+'</dd></div><div><dt>ربط الرقم الضريبي</dt><dd>'+(issuer.company_vat_matches?'مطابق':'غير مطابق؛ أوقف التهيئة وراجع بيانات المنشأة')+'</dd></div>':'<div><dt>هوية EGS الرسمية</dt><dd>غير مسجلة</dd></div>'}</dl>
      <p class="hint">هذا سجل محلي مرتبط بوحدة الإصدار على هذا الخادم فقط؛ المعرّف المحلي ليس الرقم التسلسلي الرسمي ولا يُستخدم في CSR. الفرع المستقل يحتاج تثبيتًا ومخزن مفاتيح منفصلين.</p>
      ${state.seller_errors.length?'<ul class="compliance-errors">'+state.seller_errors.map(error=>'<li>'+esc(error)+'</li>').join('')+'</ul>':'<p class="compliance-ok">اجتازت بيانات المنشأة فحوص الحقول المحلية فقط.</p>'}
      <a class="button" href="#settings" id="compliance-company-settings">بيانات المنشأة</a>
      <form id="compliance-issuer-form" class="compliance-issuer-form">
       <label>اسم داخلي للوحدة<input id="compliance-issuer-name" maxlength="100" required value="${issuer?esc(issuer.name):''}" placeholder="خادم المنشأة الرئيسي"></label>
       ${issuer?'<input id="compliance-issuer-scope" type="hidden" value="'+esc(issuer.scope)+'">':'<label>نطاق هذا الخادم<select id="compliance-issuer-scope"><option value="central_server">خادم مركزي للمنشأة</option><option value="independent_branch">خادم فرع مستقل</option></select></label>'}
       <button class="p" type="submit">${issuer?'حفظ الاسم الداخلي':'إنشاء ملف وحدة محلي'}</button>
       <p id="compliance-issuer-result" role="status"></p>
      </form>
    </article>
    <article class="card"><div class="section-heading"><h3>الشهادة الرقمية</h3><span class="status draft">${esc(credentialState)}</span></div>
      <dl class="compliance-facts"><div><dt>تاريخ الانتهاء</dt><dd>${esc(dateLabel(state.credential.expires_at))}</dd></div><div><dt>آخر فحص</dt><dd>${esc(dateLabel(state.credential.checked_at))}</dd></div></dl>
      <dl class="compliance-facts"><div><dt>حالة المفتاح الخاص</dt><dd>${esc(issuerKeyState)}</dd></div>${issuerKey?.fingerprint?'<div><dt>بصمة المفتاح العام</dt><dd dir="ltr">'+esc(issuerKey.fingerprint)+'</dd></div>':''}</dl>
      ${issuer&&issuerKey?.state==='missing'&&issuer.company_vat_matches&&!state.certificate_migration_required?'<button type="button" class="p" id="compliance-generate-key">توليد مفتاح ECDSA داخل مخزن DPAPI</button>':''}
      <p id="compliance-key-result" role="status">${esc(issuerKey?.error||'')}</p>
      <p>${esc(state.credential.message||'لا توجد شهادة مهيأة أو حالة صلاحية موثقة.')}</p>
      ${state.credential.verification ? `<dl class="compliance-facts">
        <div><dt>نتيجة التحقق من الإلغاء</dt><dd>${esc(credentialLabels[state.credential.verification.state]||'غير مؤكدة')}</dd></div>
        <div><dt>مصدر التحقق</dt><dd>${esc(state.credential.verification.source||'—')}</dd></div>
        <div><dt>آخر محاولة تحقق</dt><dd>${esc(dateLabel(state.credential.verification.last_attempt_at))}</dd></div>
        <div><dt>آخر تحقق ناجح</dt><dd>${esc(dateLabel(state.credential.verification.last_success_at))}</dd></div>
      </dl><p dir="auto">${esc(state.credential.verification.flags||state.credential.verification.code||'')}</p>` : ''}
  ${state.certificate_migration_required?'<div class="compliance-alert" role="status"><strong>بيانات قديمة غير محمية في قاعدة البيانات</strong><span>انقلها إلى مخزن DPAPI قبل أي إعداد آخر. لن تظهر قيم الشهادة أو المفتاح.</span><button type="button" id="compliance-migrate-legacy">نقل إلى مخزن DPAPI</button></div>':''}
      <p id="compliance-migration-result" role="status"></p>
      <div class="compliance-actions">
        ${!state.csr_generated
          ? `<button type="button" id="compliance-generate-csr" ${issuer&&issuerKey?.state==='generated'&&issuer.company_vat_matches?'':'disabled'} title="توليد طلب توقيع شهادة (CSR)">إنشاء CSR</button>`
          : `<button type="button" id="compliance-delete-csr" class="danger" ${csid.compliance||csid.production?'disabled':''} title="حذف CSR الحالي">حذف CSR</button>`}
        <button type="button" id="compliance-revoke-local" ${!csid.certificate_configured||csid.certificate_revoked?'disabled':''}>إيقاف الشهادة محلياً</button>
      </div>
      <p id="compliance-csr-result" role="status"></p>
      ${state.csr_generated?'<div class="compliance-csr-display"><h4>CSR مولد</h4><pre class="csr-pem" dir="ltr">'+esc(state.csr_pem)+'</pre><button type="button" id="compliance-download-csr">تنزيل CSR</button></div>':''}
      <p class="hint">لن تظهر مفاتيح خاصة أو رموز مصادقة هنا. الإلغاء الرسمي والتحقق منه عبر بوابة فاتورة.</p>
    <div class="compliance-alert"><strong>حماية المفتاح والاستعادة</strong><span>يحمي DPAPI المفتاح ضمن حساب Windows الحالي. النسخ العادية تشمل قاعدة البيانات فقط؛ استعادة المفتاح تتطلب نسخة Windows محمية لحساب DPAPI على المضيف والحساب نفسيهما. عند فقدهما، يلزم إعادة تهيئة الوحدة بمفتاح جديد.</span></div>
    </article>
  </section>
  <section class="grid compliance-two">
    <article class="card"><div class="section-heading"><h3>CSID — معرفات وحدة الإصدار</h3><span class="status draft">${csid.production?'CSID الإنتاج مسجل':csid.compliance?'CSID الامتثال مسجل':'CSID الامتثال مطلوب أولًا'}</span></div>
      <label for="onboarding-environment">بيئة التسجيل</label>
      <select id="onboarding-environment" ${state.csr_generated||csid.compliance?'disabled':''}>
        <option value="simulation" ${csid.environment!=='production'&&csid.environment!=='sandbox'?'selected':''}>المحاكاة</option>
        <option value="sandbox" ${csid.environment==='sandbox'?'selected':''}>مطوّرون (Sandbox)</option>
        <option value="production" ${csid.environment==='production'?'selected':''}>الإنتاج الرسمي</option>
      </select>
      <button type="button" id="onboarding-environment-save" ${state.csr_generated||csid.compliance?'disabled':''}>حفظ البيئة</button>
      <p id="onboarding-environment-result" role="status"></p>
      <h4>CSID الامتثال</h4>
      ${csidCard(csid,'compliance')}
      <h4>CSID الإنتاج</h4>
      ${csidCard(csid,'production')}
      ${csid.csid_renewal?'<div class="compliance-alert"><strong>طلب تجديد معلق</strong><span>تم طلب التجديد في '+esc(dateLabel(csid.csid_renewal.requested_at))+' — يجب إنشاء CSR جديد وتقديمه للهيئة.</span></div>':''}
      <div class="compliance-actions">
        <label for="compliance-otp">رمز الربط أو التجديد من منصة فاتورة</label><input id="compliance-otp" type="text" inputmode="numeric" autocomplete="off" maxlength="6" pattern="[0-9]{6}" style="pointer-events:auto;user-select:text;-webkit-user-select:text;" /><button type="button" class="p" id="compliance-request-csid-compliance" ${state.csr_generated && !csid.compliance && issuer && issuer.registration_status==='not_registered'?'':'disabled'} title="طلب CSID الامتثال">طلب CSID الامتثال</button>
        <button type="button" class="p" id="compliance-request-csid-production" ${csid.compliance && csid.compliance.status==='active' && !csid.production && requiredDocumentKeys.length > 0 && requiredDocumentKeys.every(k=>csid.checks?.[k]?.passed && csid.checks?.[k]?.valid_for_current_credential)?'':'disabled'} title="طلب شهادة التشغيل للبيئة المختارة">طلب CSID الإنتاج</button>
        <button type="button" class="p" id="compliance-renew-csid" ${csid.production?.environment===state.mode&&!csid.certificate_revoked?'':'disabled'}>طلب تجديد</button>
      </div>
      <button type="button" id="activate-issuance" ${!csid.production||state.mode!=='development'?'disabled':''}>تفعيل بيئة الإصدار المسجلة</button>
      <p id="activate-issuance-result" role="status"></p>
      <h4>فحوصات مستندات الامتثال المطلوبة (الرسمية)</h4>
      <div class="table-scroll"><table><thead><tr><th>المستند</th><th>النتيجة</th><th>مطابقة للاعتماد الحالي</th></tr></thead><tbody>
      ${Object.entries(documentLabels).map(([k,label])=>'<tr><td>'+esc(label)+'</td><td>'+ (csid.checks?.[k]?.passed?'مقبول':esc(csid.checks?.[k]?.status||'لم يفحص'))+'</td><td>'+ (csid.checks?.[k]?.valid_for_current_credential ? '✓' : '✗') +'</td></tr>').join('')}
      </tbody></table></div>
      <button type="button" id="generate-compliance-samples" ${!csid.compliance||csid.production?'disabled':''}>توليد مستندات الامتثال المطلوبة</button>
      <button type="button" id="submit-compliance-samples" ${checksAvailable && requiredDocumentKeys.length > 0 && samples.length === requiredDocumentKeys.length ? '' : 'disabled'}>توقيع وفحص المستندات المطلوبة</button>
      <p id="compliance-samples-result" role="status"></p>
      <label for="onboarding-check-source">مصدر مستند الامتثال</label>
      <select id="onboarding-check-source" ${checksAvailable ? '' : 'disabled'}>
        ${samples.map(({key, number})=>`<option value="${esc(key)}">${esc(documentLabels[key] + ' — ' + number)}</option>`).join('')}
        <option value="external">اختيار ملف XML خارجي</option>
      </select>
      <label for="onboarding-check-xml" id="onboarding-check-xml-label" ${samples.length ? 'hidden' : ''}>ملف XML للامتثال</label>
      <input id="onboarding-check-xml" type="file" accept=".xml,application/xml,text/xml" ${samples.length ? 'hidden' : ''} ${checksAvailable ? '' : 'disabled'}/>
      <button type="button" id="onboarding-check-submit" ${checksAvailable ? '' : 'disabled'}>توقيع وفحص المستند</button>
      <p id="compliance-csid-result" role="status"></p>
      <p class="hint">اختر البيئة قبل إنشاء CSR، ثم أدخل رمز الربط الصادر للبيئة نفسها.</p>
    </article>
    <article class="card"><div class="section-heading"><h3>قائمة قبول الامتثال</h3><p>يعرض الجدول نتائج الفحوص المرتبطة باعتماد الامتثال والدفعة الحالية.</p></div><strong class="compliance-score">${acceptance.passed} / ${acceptance.total}</strong>
      <div class="table-scroll"><table><thead><tr><th>#</th><th>معيار القبول</th><th>النطاق</th><th>الحالة</th><th>الدليل</th></tr></thead><tbody>${acceptanceRows}</tbody></table></div>
      <p class="hint">الحالة الحالية ${acceptance.pending} بنداً قيد التنفيذ. لا يوجد زر لتسجيل نجاح يدوي؛ يجب ربط النتيجة باختبار فعلي وسجل دليل موثوق.</p>
    </article>
  </section>
  <section class="card"><div class="section-heading"><div><h3>طابور الاعتماد والإبلاغ</h3><p>الحالة التنظيمية منفصلة عن الحالة المحاسبية.</p></div><button type="button" class="p" id="compliance-run" ${state.issuance_flow_configured?'':'disabled'}>تشغيل الطابور</button></div>
    <p id="compliance-run-result" role="status"></p><div class="table-scroll"><table><thead><tr><th>المستند</th><th>المسار</th><th>الحالة / المحاسبة</th><th>آخر سبب</th><th>الإجراء</th></tr></thead><tbody id="compliance-queue-list"></tbody></table></div>
  </section>
  <section class="card"><div class="section-heading"><div><h3>سجل استجابات الهيئة</h3><p>محفوظات المحاولات والاستجابات، مع إظهار الملخص دون بيانات اعتماد.</p></div></div>
    <div class="table-scroll"><table><thead><tr><th>المستند</th><th>المسار</th><th>النتيجة</th><th>HTTP</th><th>الوقت</th><th>الاستجابة</th></tr></thead><tbody id="compliance-attempt-list"></tbody></table></div>
  </section
  <section class="card"><h3>سلامة السجل</h3><p>حالة سجل التدقيق: ${state.audit_valid===null?'لم يُفحص بعد':state.audit_valid?'اجتاز الفحص المحلي':'يتطلب مراجعة'}</p><button type="button" id="verify-audit">فحص سجل التدقيق</button><p id="audit-result" role="status"></p></section>`);

  // ===== Event Handlers =====

  bindCertificateDiagnostics(api);

  // Company settings link
  document.querySelector('#compliance-company-settings').onclick=()=>{sessionStorage.tab='company';};

  // Flow Step 1: Environment (from flow)
  const envSelect = document.querySelector('#flow-env-select');
  const envSave = document.querySelector('#flow-env-save');
  const envResult = document.querySelector('#flow-env-result');
  if (envSave) {
    envSave.onclick = async () => {
      if (!['simulation', 'production', 'sandbox'].includes(envSelect.value)) {
        envResult.textContent = 'اختر بيئة محاكاة أو إنتاج.';
        envResult.className = 'hint error';
        return;
      }
      envSave.disabled = true; envResult.textContent = 'جاري الحفظ...';
      try {
        const outcome = await api('compliance/flow/environment', {method:'POST', body:{mode: envSelect.value}});
        if (!envResult.isConnected) return;
        await renderCompliance({api,shell,esc,loadSignal});
        const result = document.querySelector('#flow-env-result');
        if (result) {
          result.textContent = outcome.message;
          result.className = 'hint success';
        }
      } catch (error) {
        envResult.textContent = error.message;
        envResult.className = 'hint error';
        envSave.disabled = false;
      }
    };
  }
  if (envSelect) {
    envSelect.onchange = () => { if (envSave) envSave.disabled = false; };
  }

  // Onboarding environment save (from main)
  const saveEnvironment=document.querySelector('#onboarding-environment-save');
  if(saveEnvironment)saveEnvironment.onclick=async()=>{
    const result=document.querySelector('#onboarding-environment-result');
    saveEnvironment.disabled=true;
    try{
      await api('compliance/onboarding/environment',{method:'PUT',body:{environment:document.querySelector('#onboarding-environment').value}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#onboarding-environment-result').textContent='تم حفظ بيئة التسجيل';
    }catch(error){result.textContent=error.message;saveEnvironment.disabled=false;}
  };

  // Flow Step 3: Issuer form
  const flowIssuerForm = document.querySelector('#flow-issuer-form');
  if (flowIssuerForm) {
    flowIssuerForm.onsubmit = async event => {
      event.preventDefault();
      const btn = flowIssuerForm.querySelector('[type=submit]'), result = document.querySelector('#flow-issuer-result');
      btn.disabled = true; result.textContent = 'جاري إنشاء ملف الوحدة...';
      try {
        const outcome = await api('compliance/issuer', {method:'PUT', body:{
          name: document.querySelector('#flow-issuer-name').value.trim(),
          scope: document.querySelector('#flow-issuer-scope').value,
        }});
        await renderCompliance({api,shell,esc});
        result.textContent = outcome.created ? 'أُنشئ ملف محلي غير مسجل لدى الهيئة.' : 'حُفظ الاسم الداخلي.';
        result.className = 'hint success';
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
        btn.disabled = false;
      }
    };
  }

  // Flow Step 3: Update issuer VAT match
  const issuerUpdateBtn = document.querySelector('#flow-issuer-update');
  if (issuerUpdateBtn) {
    issuerUpdateBtn.onclick = async () => {
      issuerUpdateBtn.disabled = true;
      const result = document.querySelector('#flow-issuer-result');
      result.textContent = 'جاري تحديث ربط الرقم الضريبي...';
      try {
        const outcome = await api('compliance/issuer', {method:'PUT', body:{
          name: issuer.name,
          scope: issuer.scope,
        }});
        await renderCompliance({api,shell,esc});
        result.textContent = 'تم تحديث ربط الرقم الضريبي.';
        result.className = 'hint success';
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
        issuerUpdateBtn.disabled = false;
      }
    };
  }

  // Existing issuer form (from main)
  const issuerForm = document.querySelector('#compliance-issuer-form');
  if (issuerForm) issuerForm.onsubmit = async event => {
    event.preventDefault();
    const btn = issuerForm.querySelector('[type=submit]'), result = document.querySelector('#compliance-issuer-result');
    btn.disabled = true; result.textContent = 'يجري حفظ ملف الوحدة المحلي...';
    try {
      const outcome = await api('compliance/issuer', {method:'PUT', body:{
        name: document.querySelector('#compliance-issuer-name').value.trim(),
        scope: document.querySelector('#compliance-issuer-scope').value,
      }});
      await renderCompliance({api,shell,esc});
      result.textContent = outcome.created ? 'أُنشئ ملف محلي غير مسجل لدى الهيئة.' : 'حُفظ الاسم الداخلي.';
    } catch (error) { result.textContent = error.message; btn.disabled = false; }
  };

  // Key generation
  const generateKeyButton = document.querySelector('#compliance-generate-key');
  if (generateKeyButton) generateKeyButton.onclick = async () => {
    const result = document.querySelector('#compliance-key-result');
    generateKeyButton.disabled = true; result.textContent = 'يجري توليد المفتاح وحفظه... لن يعاد المفتاح الخاص.';
    try {
      const outcome = await api('compliance/issuer/key/generate', {method:'POST', body:{}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-key-result').textContent = 'حُفظ المفتاح. بصمة المفتاح العام: ' + outcome.fingerprint;
    } catch (error) { result.textContent = error.message; generateKeyButton.disabled = false; }
  };

  const flowKeyGen = document.querySelector('#flow-key-generate');
  if (flowKeyGen) {
    flowKeyGen.onclick = async () => {
      const result = document.querySelector('#flow-key-result');
      flowKeyGen.disabled = true; result.textContent = 'يجري توليد المفتاح وحفظه... لن يعاد المفتاح الخاص.';
      try {
        const outcome = await api('compliance/issuer/key/generate', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        document.querySelector('#flow-key-result').textContent = 'حُفظ المفتاح. بصمة المفتاح العام: ' + outcome.fingerprint;
        document.querySelector('#flow-key-result').className = 'hint success';
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
        flowKeyGen.disabled = false;
      }
    };
  }

  // Migrate legacy
  const migrateButton = document.querySelector('#compliance-migrate-legacy');
  if (migrateButton) migrateButton.onclick = async () => {
    migrateButton.disabled = true;
    const result = document.querySelector('#compliance-migration-result');
    result.textContent = 'يجري نقل البيانات المشفرة...';
    try {
      const outcome = await api('compliance/certificate/migrate', {method:'POST', body:{}});
      await renderCompliance({api,shell,esc});
      const updatedResult = document.querySelector('#compliance-migration-result');
      if (updatedResult) updatedResult.textContent = outcome.migrated ? 'نُقلت بيانات الاعتماد وأزيلت من قاعدة البيانات.' : 'لا توجد بيانات قديمة للنقل.';
    } catch (error) { result.textContent = error.message; migrateButton.disabled = false; }
  };

  const activityForm = document.querySelector('#flow-business-activity-form');
  if (activityForm) activityForm.onsubmit = async event => {
    event.preventDefault();
    const input = activityForm.elements.business_activity;
    const button = activityForm.querySelector('button');
    const activity = input.value.trim();
    let result = document.querySelector('#flow-business-activity-result');
    if (!activity) {
      result.textContent = 'أدخل النشاط التجاري.';
      result.className = 'hint error';
      input.focus();
      return;
    }
    button.disabled = true;
    input.readOnly = true;
    result.textContent = 'جارٍ حفظ النشاط التجاري…';
    result.className = 'hint';
    try {
      await api('settings/company',{method:'PUT',body:{business_activity:activity}});
      await renderCompliance({api,shell,esc});
      result = document.querySelector('#flow-business-activity-result');
      const saved = document.querySelector('#flow-business-activity').defaultValue;
      if (saved !== activity) throw Error('تعذر تأكيد النشاط التجاري المحفوظ.');
      result.textContent = 'تم حفظ النشاط التجاري والتحقق منه.';
      result.className = 'hint success';
    } catch (error) {
      result.textContent = error.message;
      result.className = 'hint error';
    } finally {
      button.disabled = false;
      input.readOnly = false;
    }
  };

  // CSR generation
  const generateCsrButton = document.querySelector('#compliance-generate-csr');
  if (generateCsrButton) generateCsrButton.onclick = async () => {
    const result = document.querySelector('#compliance-csr-result');
    generateCsrButton.disabled = true; result.textContent = 'يجري إنشاء CSR...';
    try {
      const outcome = await api('compliance/csr/generate', {method:'POST', body:{}});
      await renderCompliance({api,shell,esc});
      const csrResult = document.querySelector('#compliance-csr-result');
      if (csrResult) csrResult.textContent = 'تم إنشاء CSR. بصمة المفتاح: ' + outcome.fingerprint + '. إذا كان لديك رمز OTP سابق فأدخل رمزًا جديدًا بعد إنشاء CSR جديد.';
    } catch (error) { result.textContent = error.message; generateCsrButton.disabled = false; }
  };

  const flowCsrGen = document.querySelector('#flow-csr-generate');
  if (flowCsrGen) {
    flowCsrGen.onclick = async () => {
      const result = document.querySelector('#flow-csr-result');
      flowCsrGen.disabled = true; result.textContent = 'يجري إنشاء CSR...';
      try {
        const outcome = await api('compliance/csr/generate', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        const csrResult = document.querySelector('#flow-csr-result');
        if (csrResult) {
          csrResult.textContent = 'تم إنشاء CSR. بصمة المفتاح: ' + outcome.fingerprint + '. إذا كان لديك رمز OTP سابق فأدخل رمزًا جديدًا بعد إنشاء CSR جديد.';
          csrResult.className = 'hint success';
        }
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
        flowCsrGen.disabled = false;
      }
    };
  }

  // CSR verify
  const flowCsrVerify = document.querySelector('#flow-csr-verify');
  if (flowCsrVerify) {
    flowCsrVerify.onclick = async () => {
      const result = document.querySelector('#flow-csr-verify-result');
      flowCsrVerify.disabled = true; result.textContent = 'جاري التحقق من CSR...';
      try {
        const state = await api('compliance/status');
        const outcome = await api('compliance/csr/verify', {method:'POST', body:{csrPem: state.csr_pem}});
        result.textContent = outcome.valid ? 'CSR صالح ومطابق للمتطلبات.' : 'CSR غير صالح: ' + JSON.stringify(outcome);
        result.className = outcome.valid ? 'hint success' : 'hint error';
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
      } finally {
        flowCsrVerify.disabled = false;
      }
    };
  }

  // CSR download
  const downloadCsrButton = document.querySelector('#compliance-download-csr');
  if (downloadCsrButton) downloadCsrButton.onclick = async () => {
    const result = document.querySelector('#compliance-csr-result');
    try {
      const state = await api('compliance/status');
      if (state.csr_pem) {
        const blob = new Blob([state.csr_pem], {type:'application/pkcs10'});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'zatca-csr.pem';
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        URL.revokeObjectURL(url);
        result.textContent = 'تم تنزيل CSR.';
      } else { result.textContent = 'لا يوجد CSR للتنزيل.'; }
    } catch (error) { result.textContent = error.message; }
  };

  const flowCsrDownload = document.querySelector('#flow-csr-download');
  if (flowCsrDownload) {
    flowCsrDownload.onclick = async () => {
      const result = document.querySelector('#flow-csr-result');
      try {
        const state = await api('compliance/status');
        if (state.csr_pem) {
          const blob = new Blob([state.csr_pem], {type:'application/pkcs10'});
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = 'zatca-csr.pem';
          document.body.appendChild(a); a.click(); document.body.removeChild(a);
          URL.revokeObjectURL(url);
          result.textContent = 'تم تنزيل CSR.';
          result.className = 'hint success';
        } else {
          result.textContent = 'لا يوجد CSR للتنزيل.';
          result.className = 'hint error';
        }
      } catch (error) {
        result.textContent = error.message;
        result.className = 'hint error';
      }
    };
  }

  // CSR delete
  const deleteCsrButton = document.querySelector('#compliance-delete-csr');
  if (deleteCsrButton) deleteCsrButton.onclick = async () => {
    if (!window.confirm('سيتم حذف CSR الحالي وبصمته وإبطال OTP السابق وحالة التحقق المرتبطة به. لن يتم حذف المفتاح أو ملف وحدة الإصدار أو بيانات المنشأة أو بيئة الربط. هل تريد المتابعة؟')) return;
    const result = document.querySelector('#compliance-csr-result');
    deleteCsrButton.disabled = true; result.textContent = 'جاري حذف CSR...'; result.className = 'hint';
    try {
      const outcome = await api('compliance/csr/delete', { method: 'POST', body: {} });
      result.textContent = outcome.message || 'تم حذف CSR.';
      result.className = 'hint success';
      await renderCompliance({ api, shell, esc });
    } catch (error) {
      result.textContent = error.message;
      result.className = 'hint error';
      deleteCsrButton.disabled = false;
    }
  };

  const flowCsrDelete = document.querySelector('#flow-csr-delete');
  if (flowCsrDelete) flowCsrDelete.onclick = async () => {
    if (!window.confirm('سيتم حذف CSR الحالي وبصمته وإبطال OTP السابق وحالة التحقق المرتبطة به. لن يتم حذف المفتاح أو ملف وحدة الإصدار أو بيانات المنشأة أو بيئة الربط. هل تريد المتابعة؟')) return;
    const result = document.querySelector('#flow-csr-delete-result') || document.querySelector('#flow-csr-result');
    flowCsrDelete.disabled = true; result.textContent = 'جاري حذف CSR...'; result.className = 'hint';
    try {
      const outcome = await api('compliance/csr/delete', { method: 'POST', body: {} });
      result.textContent = outcome.message || 'تم حذف CSR.';
      result.className = 'hint success';
      await renderCompliance({ api, shell, esc });
    } catch (error) {
      result.textContent = error.message;
      result.className = 'hint error';
      flowCsrDelete.disabled = false;
    }
  };

  const reinitialize=document.querySelector('#compliance-reinitialize');
  const confirmReinitialize=message=>new Promise(resolve=>{
    const dialog=document.createElement('dialog');
    dialog.setAttribute('aria-labelledby','reinitialize-confirm-title');
    dialog.innerHTML='<form method="dialog"><h2 id="reinitialize-confirm-title">إعادة الربط من البداية</h2><p></p><button value="cancel" autofocus>إلغاء</button> <button value="confirm" class="danger">تأكيد</button></form>';
    dialog.querySelector('p').textContent=message;
    dialog.addEventListener('close',()=>{
      dialog.remove();
      resolve(dialog.returnValue==='confirm');
    },{once:true});
    document.body.append(dialog);
    dialog.showModal();
  });
  if(reinitialize)reinitialize.onclick=async()=>{
    if(!await confirmReinitialize('ستُحذف بيانات دورة الربط المحلية، بما فيها المفتاح وCSR والشهادات ونتائج الامتثال. ستبقى الفواتير والقيود. في بيئة التطوير ستُؤرشف الطلبات غير المحسومة محلياً إن أمكن، ولن يُرسل طلب إلغاء إلى الهيئة. هل تريد المتابعة؟'))return;
    const result=document.querySelector('#compliance-reinitialize-result');
    reinitialize.disabled=true;
    result.textContent='جارٍ إعادة تهيئة دورة الربط…';
    let outcome;
    try{
      outcome=await api('compliance/issuer/reinitialize',{method:'POST',body:{confirm:true}});
    }catch(error){
      result.textContent=error.message;
      reinitialize.disabled=false;
      return;
    }
    try{
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-reinitialize-result').textContent=outcome.recovered
        ?'تم استرداد الاستجابة المحفوظة. راجع حالة الربط الحالية.'
        :outcome.sandboxArchived?'أُرشفت أدلة دورة Sandbox. ابدأ دورة الربط الجديدة من الخطوة الأولى.'
        :outcome.sandboxArchiveUnavailable?'بدأت دورة جديدة. تعذر إنشاء أرشيف Sandbox محلي، وسُجل ذلك في سجل التدقيق.'
        :'تمت إعادة التهيئة. ابدأ من الخطوة الأولى بحفظ بيئة التسجيل.';
    }catch{
      result.textContent='أعد فتح صفحة الربط لعرض الحالة المحدّثة.';
    }
  };

  // Revoke local
  const revokeLocal=document.querySelector('#compliance-revoke-local');
  if(revokeLocal)revokeLocal.onclick=async()=>{
    if(!window.confirm('إيقاف هذه الشهادة محلياً يوقف إصدار وإرسال الفواتير التنظيمية. هل تريد المتابعة؟'))return;
    revokeLocal.disabled=true;
    try{
      await api('compliance/certificate/revoke',{method:'POST',body:{}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-csr-result').textContent='تم إيقاف الشهادة محلياً';
    }catch(error){
      document.querySelector('#compliance-csr-result').textContent=error.message;
      revokeLocal.disabled=false;
    }
  };

  // Activate issuance
  const activateIssuance=document.querySelector('#activate-issuance');
  if(activateIssuance)activateIssuance.onclick=async()=>{
    const result=document.querySelector('#activate-issuance-result');
    if(!confirm('تفعيل بيئة الإصدار المسجلة قد يتطلب إعادة تشغيل التطبيق. متابعة؟'))return;
    activateIssuance.disabled=true;
    try{
      const outcome=await api('settings/compliance',{method:'PUT',body:{mode:csid.environment,confirm:true}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#activate-issuance-result').textContent=outcome.restart_required?'تم حفظ البيئة. أغلق التطبيق وافتحه مجدداً.':'تم حفظ بيئة الإصدار';
    }catch(error){result.textContent=error.message;activateIssuance.disabled=false;}
  };

  // Run queue
  document.querySelector('#compliance-run').onclick = async () => {
    const btn = document.querySelector('#compliance-run'), result = document.querySelector('#compliance-run-result');
    btn.disabled = true; result.textContent = 'يجري تشغيل الدفعة...';
    try {
      const outcome = await api('compliance/queue/run', {method:'POST', body:{limit:20}});
      const issues = [...outcome.clearance, ...outcome.reporting].filter(item => !['accepted','issued'].includes(item.state));
      await renderCompliance({api,shell,esc});
      result.textContent = 'اكتمل التشغيل: ' + outcome.clearance.length + ' تخليص و' + outcome.reporting.length + ' إبلاغ.' + (issues.length ? ' تحتاج مراجعة: ' + issues.map(item => '#'+item.id+' '+item.state+(item.reason?' — '+item.reason:'')).join('؛') : '');
    } catch (error) { result.textContent = error.message; } finally { if (btn.isConnected) btn.disabled = false; }
  };

  // Authority diagnostics originate from the server's sanitized error response.
  const formatAuthorityError=error=>{
    const details=error?.details||{};
    const parts=[];
    if(details.zatcaErrorCode)parts.push('ZATCA: '+details.zatcaErrorCode);
    if(details.zatcaErrorMessage)parts.push(details.zatcaErrorMessage);
    if(Array.isArray(details.zatcaValidationErrors)&&details.zatcaValidationErrors.length)parts.push('تفاصيل الرفض: '+details.zatcaValidationErrors.join('؛ '));
    const message=parts.length?parts.join(' — '):(error?.message||'فشل الطلب');
    return message+(Number.isInteger(error?.httpStatus)?' (HTTP '+error.httpStatus+')':'');
  };
  const formatComplianceRequestError=error=>{
    const source=error?.details?.source;
    const label=source==='authority'?'رد الهيئة':source==='transport'?'تعذر تأكيد رد الهيئة':'تحقق التطبيق المحلي';
    return label+' — '+formatAuthorityError(error);
  };
  const keepComplianceRequestError=error=>{
    const message=formatComplianceRequestError(error);
    lastComplianceRequestFailure={context:requestContext,message};
    return message;
  };

  // CSID request helpers
  const submitCsid=async(button,path,body,pending,success)=>{
    const result=document.querySelector('#compliance-csid-result');
    button.disabled=true;
    result.textContent=pending;
    const signal=AbortSignal.timeout(90000);
    let outcome;
    try {
      outcome=await api(path,{method:'POST',body,signal});
      if(!outcome?.csid?.csid)throw Error('تعذر قراءة نتيجة الطلب. راجع حالة الشهادة قبل إعادة الطلب');
    } catch(error) {
      result.textContent=signal.aborted
        ? 'انتهت مهلة انتظار النتيجة. راجع حالة الشهادة قبل إعادة الطلب'
        : path==='compliance/csid/compliance'?keepComplianceRequestError(error):formatAuthorityError(error);
      button.disabled=false;
      return;
    }
    if (path === 'compliance/csid/compliance') {
      const otpInput = document.querySelector('#compliance-otp');
      if (otpInput) otpInput.value = '';
    }
    const confirmation=success+outcome.csid.csid;
    result.textContent=confirmation;
    if(!result.isConnected)return;
    const refreshSignal=AbortSignal.timeout(30000);
    try {
      await renderCompliance({api,shell,esc,loadSignal:refreshSignal});
      document.querySelector('#compliance-csid-result').textContent=confirmation;
    } catch {
      const current=document.querySelector('#compliance-csid-result');
      if(current)current.textContent=confirmation+' — تعذر تحديث عرض الحالة. افتح صفحة الامتثال مجدداً';
    }
  };

  // Request CSID compliance (with OTP from Fatoora)
  const requestCsidCompliance=document.querySelector('#compliance-request-csid-compliance');
  if(requestCsidCompliance)requestCsidCompliance.onclick=()=>{
    const otpInput=document.querySelector('#compliance-otp');
    const otp=otpInput.value.trim();
    if(!/^\d{6}$/.test(otp)){
      document.querySelector('#compliance-csid-result').textContent='أدخل رمز الربط المكون من ستة أرقام';
      return;
    }
    return submitCsid(requestCsidCompliance,'compliance/csid/compliance',{otp},
      'يجري طلب CSID الامتثال…','تم الحصول على CSID الامتثال: ');
  };

  // Request CSID production
  const requestCsidProduction=document.querySelector('#compliance-request-csid-production');
  if(requestCsidProduction)requestCsidProduction.onclick=()=>submitCsid(
    requestCsidProduction,'compliance/csid/production',{},
    'يجري طلب CSID الإنتاج…','تم الحصول على CSID الإنتاج: ');

  // Renew CSID
  const renewCsid=document.querySelector('#compliance-renew-csid');
  if(renewCsid)renewCsid.onclick=async()=>{
    const result=document.querySelector('#compliance-csid-result');
    const field=document.querySelector('#compliance-otp');
    const otp=field.value.trim();
    if(!/^\d{6}$/.test(otp)){result.textContent='أدخل رمز التجديد المكوّن من ستة أرقام';return;}
    field.value='';
    return submitCsid(renewCsid,'compliance/csid/renew',{otp},
      'يجري طلب التجديد…','تم تجديد شهادة التشغيل: ');
  };

  // Compliance samples generation
  const sampleKeys = samples.map(sample=>sample.key);
  const generateSamples=document.querySelector('#generate-compliance-samples');
  const submitSamples=document.querySelector('#submit-compliance-samples');
  const sampleResult=document.querySelector('#compliance-samples-result');
  if(generateSamples)generateSamples.onclick=async()=>{
    generateSamples.disabled=true;submitSamples.disabled=true;
    try{
      const outcome=await api('compliance/csid/samples',{method:'POST',body:{}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-samples-result').textContent='دفعة الامتثال جاهزة: '+outcome.documents.length+' مستندات للاختيار';
    }catch(error){sampleResult.textContent=error.message;}finally{generateSamples.disabled=false;}
  };
  if(submitSamples)submitSamples.onclick=async()=>{
    if(!requiredDocumentKeys.length || sampleKeys.length!==requiredDocumentKeys.length || !requiredDocumentKeys.every(key=>sampleKeys.includes(key))||!confirm('إرسال المستندات المطلوبة إلى الهيئة في بيئة التسجيل المختارة؟'))return;
    submitSamples.disabled=true;generateSamples.disabled=true;
    let passed=0;const failures=[];
    try{
      for(const key of sampleKeys){
        sampleResult.textContent='يجري فحص '+key;
        try{
          const result=await api('compliance/csid/check',{method:'POST',body:{key}});
          if(result.passed)passed++;else { failures.push(complianceCheckMessage(result.attempt)); break; }
        }catch(error){failures.push(key+': '+error.message);break;}
      }
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-samples-result').textContent='اجتاز '+passed+' من 6'+(failures.length?' — '+failures.join('؛ '):'');
    }catch(error){sampleResult.textContent=error.message;}finally{if(submitSamples.isConnected){submitSamples.disabled=false;generateSamples.disabled=false;}}
  };

  const checkSource=document.querySelector('#onboarding-check-source');
  const checkFile=document.querySelector('#onboarding-check-xml');
  const checkFileLabel=document.querySelector('#onboarding-check-xml-label');
  if(checkSource)checkSource.onchange=()=>{
    checkFile.hidden=checkFileLabel.hidden=checkSource.value!=='external';
  };
  const checkSubmit=document.querySelector('#onboarding-check-submit');
  if(checkSubmit)checkSubmit.onclick=async()=>{
    const result=document.querySelector('#compliance-csid-result');
    checkSubmit.disabled=true;
    try{
      let body;
      if(checkSource.value==='external'){
        const file=checkFile.files[0];
        if(!file||file.size>2000000)throw Error('اختر مستند XML للامتثال لا يتجاوز 2 ميغابايت');
        body={xml:await file.text()};
      } else {
        body={key:checkSource.value};
      }
      if(!confirm('سيُفحص المستند ويُرسل إلى الهيئة في بيئة التسجيل المختارة. متابعة؟'))return;
      const outcome=await api('compliance/csid/check',{method:'POST',body});
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-csid-result').textContent=outcome.passed?'قبلت الهيئة مستند الامتثال':complianceCheckMessage(outcome.attempt);
    }catch(error){result.textContent=error.message;}finally{if(checkSubmit.isConnected)checkSubmit.disabled=false;}
  };

  // Flow OTP verify
  const flowOtpVerify = document.querySelector('#flow-otp-verify');
  if (flowOtpVerify) {
    flowOtpVerify.onclick = async () => {
      const codeInput = document.querySelector('#flow-otp-code');
      const result = document.querySelector('#flow-otp-result');
      if(window.__onboardingFlowRunning){
        result.textContent='يوجد طلب ربط جارٍ. انتظر النتيجة.';
        return;
      }
      const code = codeInput?.value?.trim() || '';
      if (!/^\d{6}$/.test(code)) {
        result.textContent = 'أدخل رمز OTP صحيح (6 أرقام).';
        result.className = 'hint error';
        return;
      }
      flowOtpVerify.disabled = true;
      codeInput.readOnly = true;
      result.textContent = 'جارٍ تسجيل الرمز في الذاكرة…';
      try {
        await api('compliance/otp/verify', {method:'POST', body:{otp: code}});
        result.textContent = 'أُدخل الرمز. يجري طلب شهادة الامتثال للتحقق منه لدى الهيئة.';
        await runAutomatedOnboardingFlow({api, shell, esc, renderCompliance, flowState, codeInput});
      } catch (error) {
        result.textContent = keepComplianceRequestError(error);
        result.className = 'hint error';
      } finally {
        flowOtpVerify.disabled = false;
        codeInput.readOnly = false;
        if(codeInput.isConnected)codeInput.focus();
      }
    };
  }

  // Automated onboarding flow: runs after OTP verification
  async function runAutomatedOnboardingFlow({api, shell, esc, renderCompliance, flowState, codeInput}) {
    window.__onboardingFlowRunning = true;

    // Determine starting step based on current state
    const certRequest = flowState.details?.certRequest || {status:'not_requested'};
    const complianceCsid = flowState.details?.csid?.compliance;
    const checksRun = flowState.details?.checksRun;
    const productionCsid = flowState.details?.csid?.production;

    let startStep = 7;
    if (complianceCsid) startStep = 8;
    if (checksRun?.allPassed) startStep = 9;
    if (productionCsid) startStep = 10;

    const stepLabels = {7:'طلب شهادة الامتثال',8:'فحص مستندات الامتثال',9:'طلب شهادة التشغيل',10:'فحص الجاهزية'};
    const updateStep = (stepId, message, isError = false) => {
      const summary = document.querySelector('#flow-onboarding-result');
      if(!summary)return;
      summary.hidden = false;
      summary.textContent = stepLabels[stepId] + ' — ' + message;
      summary.className = isError ? 'hint error' : 'hint';
      const el = document.querySelector(`#flow-step-${stepId}-status`);
      if (el) {
        el.textContent = message;
        el.className = isError ? 'hint error' : 'hint success';
      }
    };

    const setButtonState = (btnId, disabled, text) => {
      const btn = document.querySelector(btnId);
      if (btn) {
        btn.disabled = disabled;
        if (text) btn.textContent = text;
      }
    };

    // Disable manual buttons during automation
    const manualButtons = ['#flow-cert-request', '#flow-cert-check', '#flow-cert-get-csid', '#flow-prod-request', '#flow-readiness-check'];
    manualButtons.forEach(id => setButtonState(id, true));

    try {
      // Step 7: Request compliance certificate
      if (startStep <= 7) {
        updateStep(7, 'جاري طلب شهادة الامتثال...');
        setButtonState('#flow-cert-request', true, 'جاري الطلب...');
        let outcome = await api('compliance/certificate/request', {method:'POST', body:{}});
        if(!outcome?.csid?.csid)throw Error('تعذر قراءة نتيجة الطلب. راجع حالة الشهادة قبل إعادة الطلب');
        codeInput.value = '';
        lastComplianceRequestFailure=undefined;
        await renderCompliance({api,shell,esc});
        updateStep(7, 'تم الحصول على CSID الامتثال: ' + outcome.csid.csid);
        startStep = 8;
      }

      // Step 8: Run 6 compliance checks
      if (startStep <= 8) {
        updateStep(8, 'جاري تشغيل فحوصات الامتثال المطلوبة...');
        let outcome = await api('compliance/checks/run', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        if (outcome.allPassed) {
          updateStep(8, 'اجتازت جميع فحوصات الامتثال المطلوبة ✓');
          startStep = 9;
        } else {
          const failed = outcome.results.find(r => !r.passed);
          updateStep(8, complianceCheckMessage(failed?.attempt), true);
          setButtonState('#flow-cert-request', false, 'طلب شهادة الامتثال (CSID الامتثال)');
          throw new Error(complianceCheckMessage(failed?.attempt));
        }
      }

      // Step 9: Request production certificate
      if (startStep <= 9) {
        updateStep(9, 'جاري طلب شهادة التشغيل...');
        setButtonState('#flow-prod-request', true, 'جاري الطلب...');
        let outcome = await api('compliance/production/request', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        updateStep(9, 'تم الحصول على CSID الإنتاج: ' + outcome.csid.csid);
        startStep = 10;
      }

      // Step 10: Check readiness
      if (startStep <= 10) {
        updateStep(10, 'جاري فحص الجاهزية النهائية...');
        let outcome = await api('compliance/readiness/check', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        if (outcome.ready) {
          updateStep(10, `النظام جاهز للتفعيل. اضغط «${activationLabel}» للمتابعة.`);
        } else {
          const failed = outcome.checks.filter(c => c.required && !c.passed).map(c => c.name).join('، ');
          updateStep(10, 'متطلبات ناقصة: ' + failed, true);
        }
      }
    } catch (error) {
      if (startStep === 9 && flowState.onboarding_environment === 'sandbox') {
        try {
          await renderCompliance({api,shell,esc});
          if (document.querySelector('#flow-sandbox-example-passed')) return;
        } catch { /* Preserve the request error when the status cannot be refreshed. */ }
      }
      updateStep(startStep, startStep===7?keepComplianceRequestError(error):formatAuthorityError(error), true);
      manualButtons.forEach(id => setButtonState(id, false));
      const retry = document.querySelector('#flow-otp-verify');
      if (retry) retry.disabled = false;
    } finally {
      window.__onboardingFlowRunning = false;
    }
  }

  const resumeChecks = document.querySelector('#flow-checks-resume');
  if (resumeChecks) resumeChecks.onclick = async () => {
    const status = document.querySelector('#flow-step-8-status');
    resumeChecks.disabled = true;
    status.textContent = 'جاري استكمال فحوصات المستندات...';
    try {
      const outcome = await api('compliance/checks/run', {method:'POST', body:{}});
      await renderCompliance({api,shell,esc});
      const updatedStatus = document.querySelector('#flow-step-8-status');
      if (updatedStatus) updatedStatus.textContent = outcome.allPassed ? 'اجتازت المستندات المطلوبة' :
        complianceCheckMessage(outcome.results.find(result => !result.passed)?.attempt);
    } catch (error) {
      status.textContent = formatAuthorityError(error);
    } finally {
      resumeChecks.disabled = false;
    }
  };

  // Flow certificate request
  const flowCertRequest = document.querySelector('#flow-cert-request');
  if (flowCertRequest) {
    flowCertRequest.onclick = async () => {
      let result = document.querySelector('#flow-cert-result');
      flowCertRequest.disabled = true; result.textContent = 'جاري طلب شهادة الامتثال...';
      try {
        const outcome = await api('compliance/certificate/request', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = outcome.message;
          result.className = 'hint success';
        }
      } catch (error) {
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = keepComplianceRequestError(error);
          result.className = 'hint error';
        }
        flowCertRequest.disabled = false;
      }
    };
  }

  // Flow cert check
  const flowCertCheck = document.querySelector('#flow-cert-check');
  if (flowCertCheck) {
    flowCertCheck.onclick = async () => {
      let result = document.querySelector('#flow-cert-result');
      flowCertCheck.disabled = true; result.textContent = 'جاري التحقق من حالة الطلب...';
      try {
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = 'تم تحديث الحالة.';
          result.className = 'hint success';
        }
      } catch (error) {
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = formatAuthorityError(error);
          result.className = 'hint error';
        }
      } finally {
        flowCertCheck.disabled = false;
      }
    };
  }

  // Flow cert get CSID
  const flowCertGetCsid = document.querySelector('#flow-cert-get-csid');
  if (flowCertGetCsid) {
    flowCertGetCsid.onclick = async () => {
      let result = document.querySelector('#flow-cert-result');
      flowCertGetCsid.disabled = true; result.textContent = 'جاري الحصول على CSID...';
      try {
        const outcome = await api('compliance/certificate/request', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = 'تم الحصول على CSID الامتثال: ' + outcome.csid.csid;
          result.className = 'hint success';
        }
      } catch (error) {
        result = document.querySelector('#flow-cert-result');
        if (result) {
          result.textContent = formatAuthorityError(error);
          result.className = 'hint error';
        }
        flowCertGetCsid.disabled = false;
      }
    };
  }

  // Flow production request
  const flowProdRequest = document.querySelector('#flow-prod-request');
  if (flowProdRequest) {
    flowProdRequest.onclick = async () => {
      let result = document.querySelector('#flow-prod-result');
      flowProdRequest.disabled = true; result.textContent = 'جاري طلب شهادة التشغيل...';
      try {
        const outcome = await api('compliance/production/request', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-prod-result');
        if (result) {
          result.textContent = outcome.message;
          result.className = 'hint success';
        }
      } catch (error) {
        if (flowState.onboarding_environment === 'sandbox') {
          try {
            await renderCompliance({api,shell,esc});
            if (document.querySelector('#flow-sandbox-example-passed')) return;
          } catch { /* Keep the original request error visible. */ }
        }
        result = document.querySelector('#flow-prod-result');
        if (result) {
          result.textContent = error.message;
          result.className = 'hint error';
        }
        flowProdRequest.disabled = false;
      }
    };
  }

  // Flow readiness check
  const flowReadinessCheck = document.querySelector('#flow-readiness-check');
  if (flowReadinessCheck) {
    flowReadinessCheck.onclick = async () => {
      let result = document.querySelector('#flow-readiness-result');
      flowReadinessCheck.disabled = true; result.textContent = 'جاري فحص الجاهزية...';
      try {
        const outcome = await api('compliance/readiness/check', {method:'POST', body:{}});
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-readiness-result');
        if (result) {
          result.textContent = outcome.summary;
          result.className = outcome.ready ? 'hint success' : 'hint error';
        }
      } catch (error) {
        result = document.querySelector('#flow-readiness-result');
        if (result) {
          result.textContent = error.message;
          result.className = 'hint error';
        }
      } finally {
        flowReadinessCheck.disabled = false;
      }
    };
  }

  // Guided issuance activation uses the registered environment.
  const flowProdActivate = document.querySelector('#flow-prod-activate');
  if (flowProdActivate) {
    flowProdActivate.onclick = async () => {
      let result = document.querySelector('#flow-readiness-result');
      if (!canActivate || !confirm(csid.environment === 'production'
        ? 'تأكيد تفعيل وضع الإنتاج؟ هذا الإجراء نهائي ويجعل النظام يصدر فواتير رسمية للهيئة.'
        : `تأكيد ${activationLabel}؟`)) return;
      flowProdActivate.disabled = true; result.textContent = 'جارٍ تفعيل بيئة الإصدار...';
      try {
        const outcome = await api('settings/compliance', {method:'PUT', body:{mode: csid.environment, confirm: true}});
        await renderCompliance({api,shell,esc});
        result = document.querySelector('#flow-readiness-result');
        if (result) {
          result.textContent = outcome.restart_required ? 'حُفظت البيئة. يلزم إعادة تشغيل التطبيق.' : 'تم تفعيل بيئة الإصدار.';
          result.className = 'hint success';
        }
      } catch (error) {
        result = document.querySelector('#flow-readiness-result');
        if (result) {
          result.textContent = error.message;
          result.className = 'hint error';
        }
        flowProdActivate.disabled = false;
      }
    };
  }

  // Verify audit
  document.querySelector('#verify-audit').onclick = async () => {
    const btn = document.querySelector('#verify-audit'), result = document.querySelector('#audit-result');
    btn.disabled = true; result.textContent = 'يجري فحص السجل...';
    try { 
      const checked = await api('compliance/audit/verify'); 
      if (checked.valid) {
        result.textContent = 'اجتاز الفحص المحلي حتى الحدث ' + checked.tip.id;
        result.className = 'hint success';
      } else {
        result.textContent = 'كشف الفحص خللاً: ' + checked.message + ' (السجل رقم ' + checked.recordId + ')';
        result.className = 'hint error';
      }
    } catch (error) { 
      result.textContent = error.message; 
      result.className = 'hint error';
    } finally { 
      btn.disabled = false; 
    }
  };

  const queueAction = row => {
    const base='/api/compliance/queue/'+encodeURIComponent(row.invoice_id);
    if(row.operation==='clearance'&&row.accounting_status==='issued'&&row.has_cleared_xml)return '<a href="'+base+'/cleared-xml" download>تنزيل XML المعتمد</a>';
    if (row.state !== 'blocked') return '';
    const reason = String(row.last_error || '');
    if (reason.startsWith('auth:')) return '<button type="button" class="compliance-retry" data-retry="'+esc(row.invoice_id)+'">إعادة للطابور</button>';
    if (row.operation !== 'clearance' || !reason.startsWith('transport:')) return '';
    const saved=row.has_clearance_response
      ? '<button type="submit" name="outcome" value="saved" formnovalidate>التحقق من رد الهيئة المحفوظ وإكمال التخليص</button>'
      : '<p>رد التخليص غير محفوظ في البرنامج. نزّل تفاصيل الطلب وأرسلها إلى الهيئة للاستعلام عن النتيجة.</p>'+
        '<a href="'+base+'/clearance-details" download>تنزيل تفاصيل الطلب</a> · '+
        '<a href="https://zatca.gov.sa/ar/E-Invoicing/FailureNotifications/Pages/VerifyTaxpayer.aspx" target="_blank" rel="noopener noreferrer">إخطار هيئة الزكاة والضريبة والجمارك بالتعطل</a>';
    return '<details><summary>تسوية التخليص</summary><form data-clearance-reconciliation="'+esc(row.invoice_id)+'">'+saved+
      '<label>مرجع الرد من الهيئة<input name="reference" maxlength="160" required></label>'+
      '<label>ملف XML المعتمد<input type="file" name="clearedXml" accept=".xml,application/xml,text/xml"></label>'+
      '<button type="submit" name="outcome" value="cleared">اعتماد الرد المحفوظ</button>'+
      '<button type="submit" name="outcome" value="not_received">تأكيد عدم استلام الهيئة وإعادة الطلب</button>'+
      '<p role="status"></p></form></details>';
  };

  // Initialize paged views
  pagedView({api,listId:'compliance-queue-list',fetchFn:()=>api('compliance/queue'),renderRow:r=>'<tr><td>'+esc(r.number||'—')+'</td><td>'+(r.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td><span class="status '+(r.state==='accepted'?'issued':r.state==='rejected'?'compliance-failed':'draft')+'">'+esc(stateLabels[r.state]||r.state)+'</span><small class="compliance-substatus">محاسبي: '+esc(r.accounting_status)+'</small></td><td>'+esc(r.last_error||'—')+'</td><td>'+queueAction(r)+'</td></tr>'});
  pagedView({api,listId:'compliance-attempt-list',fetchFn:()=>api('compliance/attempts'),renderRow:r=>'<tr><td>'+esc(r.number||'—')+'</td><td>'+(r.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td>'+esc(stateLabels[r.outcome]||r.outcome)+'</td><td>'+esc(r.response_code??'—')+'</td><td>'+esc(dateLabel(r.finished_at))+'</td><td><details><summary>عرض التفاصيل</summary><pre class="compliance-response" dir="auto">'+esc(r.response_summary)+'</pre></details></tr>'});

  document.querySelector('#compliance-queue-list')?.addEventListener('submit',async event=>{
    const form=event.target.closest('form[data-clearance-reconciliation]');
    if(!form)return;
    event.preventDefault();
    const outcome=event.submitter?.value;
    if(!['saved','cleared','not_received'].includes(outcome))return;
    const status=form.querySelector('[role=status]');
    const button=event.submitter;
    const file=form.elements.clearedXml.files[0];
    if(outcome==='cleared'&&!file){status.textContent='أرفق ملف XML المعتمد.';return;}
    if(outcome==='not_received'&&!window.confirm('هل أكدت الهيئة أن الطلب لم يصل؟'))return;
    button.disabled=true;
    try{
      const body={outcome:outcome==='saved'?'cleared':outcome,reference:form.elements.reference.value.trim()};
      if(outcome==='saved')body.useSaved=true;
      if(outcome==='cleared')body.clearedXml=await file.text();
      if(outcome==='not_received')body.confirm=true;
      await api('compliance/queue/'+form.dataset.clearanceReconciliation+'/reconcile-clearance',{method:'POST',body});
      await renderCompliance({api,shell,esc});
    }catch(error){status.textContent=error.message;button.disabled=false;}
  });

  // Retry buttons delegation
  document.body.addEventListener('click', async e => {
    const btn = e.target.closest('.compliance-retry');
    if (!btn) return;
    const invoiceId = btn.dataset.retry;
    btn.disabled = true; btn.textContent = 'جاري الإعادة...';
    try {
      await api('compliance/queue/'+invoiceId+'/retry', {method:'POST'});
      await renderCompliance({api,shell,esc});
    } catch (error) {
      btn.disabled = false; btn.textContent = 'إعادة للطابور';
      alert(error.message);
    }
  });

  // Build flow HTML
  function buildFlowHtml() {
    const FLOW_STEPS = [
      {id:1,key:'environment',title:'اختيار البيئة وحفظها',desc:'اختر وضع التشغيل: تطوير، محاكاة، أو إنتاج'},
      {id:2,key:'company',title:'استكمال بيانات المنشأة',desc:'أكمل بيانات المنشأة واحفظ النشاط التجاري'},
      {id:3,key:'issuer',title:'تعريف وحدة الإصدار',desc:'أنشئ ملف الوحدة المحلية (معرف، نطاق، ربط ضريبي)'},
      {id:4,key:'key',title:'توليد المفتاح وحمايته',desc:'ولّد مفتاح ECDSA داخل مخزن DPAPI المحمي'},
      {id:5,key:'csr',title:'إنشاء CSR والتحقق منه',desc:'أنشئ طلب توقيع شهادة وتحقق من صحته'},
      {id:6,key:'otp',title:'الحصول على OTP وإدخاله',desc:'اطلب رمز التحقق من الهيئة وأدخله'},
      {id:7,key:'cert',title:'طلب شهادة الامتثال',desc:'احصل على CSID الامتثال من الهيئة'},
      {id:8,key:'acceptance',title:'تنفيذ فحوصات الامتثال',desc:'أكمل قائمة القبول (16 اختبارًا) مع الأدلة'},
      {id:9,key:'production',title:'طلب شهادة الإنتاج',desc:'احصل على CSID الإنتاج بعد اجتياز القبول'},
      {id:10,key:'readiness',title:'التحقق من الجاهزية وتفعيل الإصدار',desc:'تأكد من اكتمال المتطلبات وفعل الإنتاج بموافقة المالك'},
    ];

    function isErrorForStep(error, stepId) {
      const stepErrors = {
        1: ['بيئة'],
        2: ['النشاط التجاري في الخطوة الثانية','منشأة','ضريبي','سجل','عنوان','مدينة','حي','شارع','مبنى'],
        3: ['وحدة الإصدار','ملف الوحدة','ربط','ضريبي'],
        4: ['مفتاح','DPAPI','ECDSA'],
        5: ['CSR','طلب توقيع'],
        6: ['OTP','رمز التحقق'],
        7: ['شهادة الامتثال','CSID الامتثال'],
        8: ['قبول','اختبار','دليل'],
        9: ['شهادة الإنتاج','CSID الإنتاج'],
        10: ['جاهزية','إنتاج','محرك','تفعيل'],
      };
      const keywords = stepErrors[stepId] || [];
      return keywords.some(k => error.includes(k));
    }

    return FLOW_STEPS.map(step => {
      const details = flowState.details || {};
      const stepErrors = (flowState.errors || []).filter(e => isErrorForStep(e, step.id));
      const compliance = details.complianceCsid;
      const production = details.productionCsid;
      const checks = details.complianceChecks || {};
      const matchedChecks = requiredDocumentKeys.length > 0 && requiredDocumentKeys.every(k => checks[k]?.passed === true);
      const stepData = details[step.key] || {};
      let statusClass = step.id < flowState.step ? 'completed' : step.id === flowState.step ? 'current' : 'pending';
      let statusText = step.id < flowState.step ? 'مكتمل محليًا' : step.id === flowState.step ? 'الحالي' : 'غير مهيأة';
      let actionHtml = '';

      if (step.id === flowState.step && stepErrors.length > 0) statusText = 'بيانات ناقصة';

      // Derive displayed status from the API's actual field names; never infer
      // official acceptance merely from step progression or generic active state.
      const verifiedLocally = (step.id === 4 && details.key?.configured) ||
        (step.id === 5 && details.csr?.generated && !state.csr_regeneration_required) ||
        (step.id === 6 && details.otp?.status === 'entered');
      if (verifiedLocally) {
        statusClass = 'completed';
        statusText = 'تم التحقق محليًا';
      }
      if (step.id === 7 && compliance?.status === 'active') {
        statusClass = 'completed';
        statusText = 'شهادة الامتثال محفوظة';
      }
      if (step.id === 8 && matchedChecks && step.id < flowState.step) {
        statusClass = 'completed';
        statusText = 'فحوصات المستندات المطلوبة مكتملة';
      }
      if (step.id === 9 && production?.status === 'active') {
        statusClass = 'completed';
        statusText = 'شهادة الإنتاج محفوظة';
      }
      if (step.id === 10 && details.productionReady === true && flowState.stepStatus === 'completed') {
        statusClass = 'completed';
        statusText = 'الجاهزية مكتملة';
      }

      const stepRejection = stepData.rejection || stepData.error;
      if (stepRejection) {
        statusText = step.id === 9 && flowState.onboarding_environment === 'sandbox' ? 'شهادة التشغيل غير مفعّلة' : 'خطأ في خطوة الربط';
        statusClass = 'rejected';
      }
      if (step.id === 8 && step.id === flowState.step &&
          Object.values(checks).some(c => c?.passed === false)) {
        statusText = 'فشل فحص مستند';
        statusClass = 'rejected';
      }

      if (step.id === 1) {
        const onboardingEnv = flowState.onboarding_environment || 'simulation';
        const envLocked = Boolean(state.csr_generated || csid.compliance);
        actionHtml = `
          <div class="flow-action">
            <label>بيئة التسجيل
              <select id="flow-env-select" ${envLocked?'disabled':''}>
                <option value="simulation" ${onboardingEnv==='simulation'?'selected':''}>محاكاة</option>
                <option value="sandbox" ${onboardingEnv==='sandbox'?'selected':''}>مطوّرون (Sandbox)</option>
                <option value="production" ${onboardingEnv==='production'?'selected':''}>إنتاج</option>
              </select>
            </label>
            <button class="p" id="flow-env-save" ${envLocked?'disabled':''}>حفظ البيئة</button>
            <p id="flow-env-result" role="status" class="hint">${envLocked?esc('تم قفل بيئة التسجيل بعد إنشاء CSR أو الحصول على اعتماد الامتثال.'):''}</p>
          </div>`;
      } else if (step.id === 2) {
        actionHtml = `
          <div class="flow-action">
            <p class="hint">أكمل بيانات المنشأة في <a href="#settings" id="flow-company-link">الإعدادات ← بيانات المنشأة</a></p>
            ${state.seller_errors.length?'<ul class="compliance-errors">'+state.seller_errors.map(e=>'<li>'+esc(e)+'</li>').join('')+'</ul>':''}
            <form id="flow-business-activity-form">
              <label for="flow-business-activity">النشاط التجاري للربط مع الهيئة</label>
              <input id="flow-business-activity" name="business_activity" type="text" required maxlength="256" value="${esc(stepData.business_activity || '')}">
              <button class="p" type="submit">حفظ النشاط التجاري</button>
              <p id="flow-business-activity-result" role="status" class="hint"></p>
            </form>
          </div>`;
      } else if (step.id === 3) {
        if (!issuer) {
          actionHtml = `
            <div class="flow-action">
              <form id="flow-issuer-form">
                <label>اسم الوحدة الداخلي<input id="flow-issuer-name" maxlength="100" required placeholder="خادم المنشأة الرئيسي"></label>
                <label>نطاق الخادم
                  <select id="flow-issuer-scope">
                    <option value="central_server">خادم مركزي للمنشأة</option>
                    <option value="independent_branch">خادم فرع مستقل</option>
                  </select>
                </label>
                <button class="p" type="submit">إنشاء ملف وحدة الإصدار</button>
                <p id="flow-issuer-result" role="status"></p>
              </form>
            </div>`;
        } else if (!issuer.company_vat_matches) {
          actionHtml = `
            <div class="flow-action">
              <p class="compliance-error">الرقم الضريبي (<strong>${esc(issuer.company_vat_number)}</strong>) لا يطابق بيانات المنشأة (<strong>${esc(state.company.vat_number)}</strong>).</p>
              <p class="hint">صحح بيانات المنشأة ثم حدث ملف الوحدة.</p>
              <button class="p" id="flow-issuer-update">تحديث ربط الرقم الضريبي</button>
              <p id="flow-issuer-result" role="status"></p>
            </div>`;
        } else {
          actionHtml = `<p class="compliance-ok">ملف الوحدة: <strong>${esc(issuer.name)}</strong> (${esc(issuerScopeLabels[issuer.scope])})، رقم ضريبي: ${esc(issuer.company_vat_number)} — مطابق ✓</p>`;
        }
      } else if (step.id === 4) {
        if (!issuerKey?.configured) {
          actionHtml = `
            <div class="flow-action">
              <button class="p" id="flow-key-generate" ${issuer && issuer.company_vat_matches && !state.certificate_migration_required?'':'disabled'} title="توليد مفتاح ECDSA داخل مخزن DPAPI">توليد مفتاح ECDSA داخل مخزن DPAPI</button>
              <p id="flow-key-result" role="status">${esc(issuerKey?.error||'')}</p>
              <p class="hint">يحمي DPAPI المفتاح ضمن حساب Windows الحالي. النسخ العادية تشمل قاعدة البيانات فقط.</p>
            </div>`;
        } else {
          actionHtml = `<p class="compliance-ok">المفتاح مولد ومحفوظ. بصمة المفتاح العام: <code>${esc(issuerKey.fingerprint)}</code></p>`;
        }
      } else if (step.id === 5) {
        const csrPem = state.csr_pem;
        if (!csrPem) {
          actionHtml = `
            <div class="flow-action">
              <button class="p" id="flow-csr-generate" ${issuer && issuerKey?.state==='generated' && issuer.company_vat_matches?'':'disabled'} title="توليد طلب توقيع شهادة (CSR)">إنشاء CSR</button>
              <p id="flow-csr-result" role="status"></p>
            </div>`;
        } else {
          const canDeleteCsr = !csid.compliance && !csid.production;
          actionHtml = `
            <div class="flow-action">
              <p class="compliance-ok">CSR مولد. بصمة المفتاح: <code>${esc(state.csr_fingerprint)}</code></p>
              <button class="p" id="flow-csr-verify" ${state.csr_regeneration_required?'disabled':''}>التحقق من CSR</button>
              <button id="flow-csr-download">تنزيل CSR</button>
              <button id="flow-csr-delete" class="danger" ${canDeleteCsr?'':'disabled'} title="حذف CSR الحالي وإعادة إنشائه">حذف CSR</button>
              <p id="flow-csr-verify-result" role="status"></p>
              <p id="flow-csr-delete-result" role="status"></p>
            </div>`;
        }
      } else if (step.id === 6) {
        const otpData = flowState.details?.otp || {status:'not_entered'};
        if (otpData.status !== 'verified') {
          actionHtml = `
            <div class="flow-action">
              <label>أدخل رمز OTP من بوابة فاتورة (6 أرقام)<input id="flow-otp-code" type="text" inputmode="numeric" autocomplete="off" maxlength="6" pattern="[0-9]{6}" placeholder="123456" style="pointer-events:auto;user-select:text;-webkit-user-select:text;"></label>
              <button class="p" id="flow-otp-verify">طلب شهادة الامتثال بالرمز</button>
              <p id="flow-otp-result" role="status"></p>
              <p class="hint">احصل على رمز OTP من بوابة فاتورة للبيئة المختارة.</p>
            </div>`;
        } else {
          actionHtml = `<p class="compliance-ok">تم التحقق من OTP بنجاح في ${esc(dateLabel(otpData.verified_at))}.</p>`;
        }
      } else if (step.id === 7) {
        const certRequest = flowState.details?.certRequest || {status:'not_requested'};
        const complianceCsid = csid.compliance;
        if (!complianceCsid) {
          if (certRequest.status === 'requested') {
            actionHtml = `
              <div class="flow-action">
                <p class="hint">طلب شهادة الامتثال قيد المعالجة...</p>
                <button class="p" id="flow-cert-check">التحقق من حالة الطلب</button>
                <p id="flow-cert-result" role="status"></p>
                <p id="flow-step-7-status" class="hint"></p>
              </div>`;
          } else if (certRequest.status === 'approved') {
            actionHtml = `
              <div class="flow-action">
                <p class="compliance-ok">تمت الموافقة على شهادة الامتثال. احصل على CSID الامتثال.</p>
                <button class="p" id="flow-cert-get-csid">الحصول على CSID الامتثال</button>
                <p id="flow-cert-result" role="status"></p>
                <p id="flow-step-7-status" class="hint"></p>
              </div>`;
          } else {
            actionHtml = `
              <div class="flow-action">
                <button class="p" id="flow-cert-request">طلب شهادة الامتثال (CSID الامتثال)</button>
                <p id="flow-cert-result" role="status"></p>
                <p class="hint">يتطلب OTP محقق مسبقاً.</p>
                <p id="flow-step-7-status" class="hint"></p>
              </div>`;
          }
        } else {
          actionHtml = `<p class="compliance-ok">CSID الامتثال نشط: <code>${esc(complianceCsid.csid)}</code> (انتهاء: ${esc(dateLabel(complianceCsid.expires_at))})</p><p id="flow-step-7-status" class="hint success">مكتمل</p>`;
        }
      } else if (step.id === 8) {
        const outstandingChecks = (csid.checkAttempts || []).filter(attempt => attempt.outcome !== 'passed');
        actionHtml = `
          <div class="flow-action">
            <strong class="compliance-score">${acceptance.passed} / ${acceptance.total}</strong>
            <div class="table-scroll"><table><thead><tr><th>#</th><th>معيار القبول</th><th>النطاق</th><th>الحالة</th><th>الدليل</th></tr></thead><tbody>${acceptanceRows}</tbody></table></div>
            <p class="hint">الحالة الحالية ${acceptance.pending} بنداً قيد التنفيذ. لا يوجد زر لتسجيل نجاح يدوي؛ يجب ربط النتيجة باختبار فعلي وسجل دليل موثوق.</p>
            ${outstandingChecks.length ? `<ul>${outstandingChecks.map(attempt => `<li>${esc(complianceCheckMessage(attempt))}</li>`).join('')}</ul>` : ''}
            ${flowState.step === 8 ? '<button class="p" id="flow-checks-resume">استكمال فحص المستندات</button>' : ''}
            <p id="flow-step-8-status" class="hint" role="status"></p>
          </div>`;
      } else if (step.id === 9) {
        const productionCsid = csid.production;
        const sandbox = flowState.onboarding_environment === 'sandbox';
        const certificateLabel = sandbox ? 'طلب شهادة تشغيل Sandbox' : 'طلب CSID الإنتاج';
        const sandboxCertificateActive = productionCsid?.status === 'active' && productionCsid.environment === 'sandbox';
        const sandboxExamplePassed = sandbox && stepData.sandboxTestPassed === true;
        if (sandbox) {
          const passed = sandboxExamplePassed || sandboxCertificateActive;
          const testResult = passed ? 'نجح اختبار طلب الشهادة في Sandbox'
            : stepRejection ? 'تعذّر قبول نتيجة اختبار طلب الشهادة في Sandbox' : 'اختبار طلب الشهادة في Sandbox بانتظار نتيجة';
          const certificateState = sandboxCertificateActive
            ? 'شهادة التشغيل محفوظة ونشطة في Sandbox'
            : sandboxExamplePassed ? 'أعادت البوابة شهادة تحمل مفتاح المثال. شهادة التشغيل غير مفعّلة للوحدة.'
              : stepRejection ? 'شهادة التشغيل غير مفعّلة للوحدة. ' + stepRejection : 'شهادة التشغيل غير مفعّلة للوحدة.';
          actionHtml = `<div class="flow-action">
            <p ${sandboxExamplePassed ? 'id="flow-sandbox-example-passed"' : ''} class="${passed ? 'compliance-ok' : 'hint'}">${esc(testResult)}</p>
            <p class="${stepRejection ? 'flow-error' : 'hint'}">${esc(certificateState)}</p>
          </div>`;
        }
        if (!productionCsid) {
          actionHtml += `
            <div class="flow-action">
              <button class="p" id="flow-prod-request" ${!sandboxExamplePassed && flowState.step===9 && csid.compliance?.status==='active' && csid.compliance.environment===flowState.onboarding_environment?'':'disabled'} title="${esc(certificateLabel)}">${esc(certificateLabel)}</button>
              <p id="flow-prod-result" role="status"></p>
              <p class="hint">يتطلب شهادة امتثال نشطة واجتياز فحوص المستندات المطلوبة في بيئة الربط.</p>
              <p id="flow-step-9-status" class="hint"></p>
            </div>`;
        } else {
          actionHtml += `<p class="compliance-ok">CSID الإنتاج نشط: <code>${esc(productionCsid.csid)}</code> (انتهاء: ${esc(dateLabel(productionCsid.expires_at))})</p><p id="flow-step-9-status" class="hint success">مكتمل</p>`;
        }
      } else if (step.id === 10) {
        const checks = flowState.details?.readiness?.checks || [];
        actionHtml = `
          <div class="flow-action">
            <div class="readiness-checks">
              ${checks.map(c=>`<div class="check ${c.passed?'passed':'failed'}"><span class="check-name">${esc(c.name)}</span><span class="check-status">${c.passed?'✓':'✗'}</span><span class="check-msg">${esc(c.message)}</span></div>`).join('')}
            </div>
            <button class="p" id="flow-readiness-check" ${flowState.step===10?'':'disabled'}>إعادة فحص الجاهزية</button>
            <button class="p" id="flow-prod-activate" ${canActivate?'':'disabled'}>${esc(activationLabel)} (تأكيد المالك)</button>
            <p id="flow-readiness-result" role="status"></p>
          </div>`;
      }

      return `
        <article class="flow-step ${statusClass}" data-step="${step.id}">
          <div class="flow-step-header">
            <span class="flow-step-number">${step.id}</span>
            <div class="flow-step-title">
              <h4>${esc(step.title)}</h4>
              <p class="flow-step-desc">${esc(step.desc)}</p>
            </div>
            <span class="flow-step-status ${statusClass}">${esc(statusText)}</span>
          </div>
          <div class="flow-step-content" ${step.id > flowState.step && !(step.id === 8 && acceptance.items.some(item => item.evidence)) ? 'hidden' : ''}>
            ${actionHtml}
            ${stepRejection && !(step.id === 9 && flowState.onboarding_environment === 'sandbox') ? `<div class="flow-rejection" role="alert"><strong>${step.id === 9 ? 'تعذّر حفظ شهادة التشغيل' : 'رفض الهيئة'}</strong><span>${esc(typeof stepRejection === 'string' ? stepRejection : (stepRejection.errorMessage || stepRejection.message || JSON.stringify(stepRejection)))}</span>${stepRejection.errorCode ? `<code>${esc(stepRejection.errorCode)}</code>` : ''}</div>` : ''}
            ${flowState.errors.filter(e => isErrorForStep(e, step.id)).map(e => `<p class="flow-error">${esc(e)}</p>`).join('')}
            ${stepErrors.length > 0 && step.id === flowState.step ? `<div class="flow-missing-fields"><strong>الخانات المطلوبة:</strong><ul>${stepErrors.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }
}
