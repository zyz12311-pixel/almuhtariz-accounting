const stateLabels={blocked:'محجوب',ready:'جاهز',sending:'قيد الإرسال',accepted:'مقبول',rejected:'مرفوض',retry:'إعادة محاولة'};
const credentialLabels={valid:'سارية',expiring:'قريبة الانتهاء',expired:'منتهية',revoked:'ملغاة',unknown:'غير مؤكدة',unconfigured:'غير مهيأة'};
const issuerScopeLabels={central_server:'الخادم المركزي للمنشأة',independent_branch:'خادم فرع مستقل'};
const issuerKeyStateLabels={generated:'مولد ومحفوظ داخل DPAPI',missing:'لم يولّد بعد',identity_required:'أنشئ ملف الوحدة أولاً',identity_mismatch:'المخزن لا يطابق هوية الوحدة',invalid:'المفتاح المحفوظ غير صالح',unavailable:'DPAPI غير متاح على هذا الخادم'};
const csidTypeLabels={compliance:'CSID الامتثال',production:'CSID الإنتاج'};
const csidStatusLabels={active:'نشط',pending_csr:'في انتظار CSR',expired:'منتهي',revoked:'ملغى'};
const acceptanceStatusLabels={passed:'مجتاز',pending:'قيد التنفيذ',failed:'فاشل',not_started:'لم يبدأ'};
const modeLabels={development:'تطوير',simulation:'محاكاة',production:'إنتاج'};
const dateLabel=value=>value?new Date(value).toLocaleString('ar-SA-u-nu-latn'):'—';

export async function renderCompliance({api,shell,esc,loadSignal}){
  const [state,queuePage,attemptPage,acceptance,csid]=await Promise.all([
    api('compliance/status',{signal:loadSignal}),
    api('compliance/lists/queue',{signal:loadSignal}),
    api('compliance/attempts',{signal:loadSignal}),
    api('compliance/acceptance',{signal:loadSignal}),
    api('compliance/csid',{signal:loadSignal}),
  ]);
  const {pagedView}=await import('./paged-view.js');
  const credentialState=state.certificate_configured?(credentialLabels[state.credential.state]||'غير معروفة'):'غير مهيأة';
  const issuer=state.issuer_profile;
  const issuerKey=state.issuer_key;
  const issuerKeyState=issuerKey?.configured?(issuerKeyStateLabels[issuerKey.state]||'مولد'):issuerKeyStateLabels[issuerKey?.state]||'غير معروف';

  // Dynamic mode label
  const modeLabel = modeLabels[state.mode] || state.mode;

  // Dynamic production alert based on actual state
  let productionAlert = '';
  if (state.restart_required) {
    productionAlert = '<section class="compliance-alert" role="status"><strong>يلزم إعادة تشغيل التطبيق</strong><span>بيئة الإصدار المحددة: '+esc(modeLabel)+'</span></section>';
  } else if (state.mode !== 'production') {
    productionAlert = '<section class="compliance-alert" role="status"><strong>وضع التشغيل الحالي: '+esc(modeLabel)+'</strong><span>التطبيق يعمل في بيئة '+esc(modeLabel)+'. للانتقال إلى الإنتاج، يجب استكمال جميع متطلبات الهيئة.</span></section>';
  } else {
    const hasProductionCsid = csid.production?.status === 'active' && csid.production.environment === 'production';
    const engineReady = state.issuance_flow_configured && state.certificate_configured && state.key_configured && state.issuer_configured;
    const acceptancePassed = state.acceptance?.pending === 0 && state.acceptance?.passed === state.acceptance?.total;
    if (state.production_ready) {
      productionAlert = '<section class="compliance-alert" role="status" style="background:#e8f5e9;border-color:#4caf50;color:#2e7d32;"><strong>الإنتاج مفعّل وجاهز</strong><span>محرك الإصدار الرسمي جاهز، شهادة الإنتاج نشطة، وقائمة القبول مكتملة.</span></section>';
    } else if (hasProductionCsid && engineReady && acceptancePassed) {
      productionAlert = '<section class="compliance-alert" role="status" style="background:#fff3e0;border-color:#ff9800;color:#e65100;"><strong>الإنتاج مفعّل لكن المحرك غير جاهز</strong><span>يرجى التحقق من حالة محرك الإصدار والشهادة.</span></section>';
    } else if (hasProductionCsid) {
      productionAlert = '<section class="compliance-alert" role="status"><strong>CSID الإنتاج موجود لكن المحرك غير جاهز</strong><span>يجب تهيئة محرك الإصدار (مفتاح/شهادة/مخزن DPAPI) واستكمال اختبارات القبول.</span></section>';
    } else {
      productionAlert = '<section class="compliance-alert" role="status"><strong>الإنتاج مفعّل لكن CSID الإنتاج غير موجود</strong><span>يجب طلب CSID الإنتاج من الهيئة بعد استيفاء متطلبات CSID الامتثال.</span></section>';
    }
  }

  const metric=(label,value,detail)=>'<article class="card compliance-metric"><span>'+label+'</span><strong>'+esc(value)+'</strong><small>'+detail+'</small></article>';
  const queueRows=rows=>rows.map(row=>{
    const retry=row.state==='blocked'&&String(row.last_error||'').startsWith('auth:');
    const documentLink=row.accounting_status==='issued'?'<a href="/api/invoices/'+encodeURIComponent(row.invoice_id)+'/xml">XML النهائي</a>':'لا يوجد XML نهائي';
    return '<tr><td>'+esc(row.number||'—')+'</td><td>'+(row.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td><span class="status '+(row.state==='accepted'?'issued':row.state==='rejected'?'compliance-failed':'draft')+'">'+esc(stateLabels[row.state]||row.state)+'</span><small class="compliance-substatus">محاسبي: '+esc(row.accounting_status)+'</small></td><td>'+esc(row.last_error||'—')+'</td><td>'+documentLink+(retry?'<button type="button" class="compliance-retry" data-retry="'+esc(row.invoice_id)+'">إعادة للطابور</button>':'')+'</td></tr>';
  }).join('');
  const attemptRows=rows=>rows.map(row=>'<tr><td>'+esc(row.number||'—')+'</td><td>'+(row.operation==='clearance'?'تخليص':'إبلاغ')+'</td><td>'+esc(stateLabels[row.outcome]||row.outcome)+'</td><td>'+esc(row.response_code??'—')+'</td><td>'+esc(dateLabel(row.finished_at))+'</td><td><details><summary>عرض التفاصيل</summary><pre class="compliance-response" dir="auto">'+esc(row.response_summary)+'</pre></details></tr>').join('');

  // Dynamic acceptance rows based on actual state
  const acceptanceRows=acceptance.items.map((item,index)=>{
    const itemStatus = acceptanceStatusLabels[item.status] || item.status || 'قيد التنفيذ';
    const statusClass = item.status === 'passed' ? 'issued' : item.status === 'failed' ? 'compliance-failed' : 'draft';
    const evidence = item.evidence ? esc(item.evidence) : 'لا يوجد دليل مسجل';
    return '<tr><td>'+(index+1)+'</td><td>'+esc(item.label)+'</td><td>'+esc(item.scope)+'</td><td><span class="status '+statusClass+'">'+esc(itemStatus)+'</span></td><td>'+evidence+'</td></tr>';
  }).join('');

  const csidCard=(csid,type)=>{const c=csid[type];if(!c)return'<p class="hint">'+csidTypeLabels[type]+' غير مطلوب بعد.</p>';return'<dl class="compliance-facts"><div><dt>CSID</dt><dd dir="ltr">'+esc(c.csid)+'</dd></div><div><dt>الحالة</dt><dd><span class="status '+(c.status==='active'?'issued':'draft')+'">'+esc(csidStatusLabels[c.status]||c.status)+'</span></dd></div><div><dt>تاريخ الطلب</dt><dd>'+esc(dateLabel(c.requested_at))+'</dd></div><div><dt>تاريخ الانتهاء</dt><dd>'+esc(dateLabel(c.expires_at))+'</dd></div>'+(c.compliance_csid?'<div><dt>CSID الامتثال المرجعي</dt><dd dir="ltr">'+esc(c.compliance_csid)+'</dd></div>':'')+'</dl>';};
  shell(`<header class="page-heading compliance-heading"><div><span class="eyebrow">مركز قيادة الربط</span><h1>الفوترة والهيئة</h1><p>حالة مستقلة لوحدة الإصدار والاعتماد التنظيمي؛ لا تؤثر على حالة القيود المحاسبية.</p></div><span class="status draft">بيئة ${esc(modeLabel)}</span></header>
  ${productionAlert}
  <section class="grid compliance-metrics" aria-label="ملخص حالات الامتثال">
    ${metric('الفواتير المعتمدة',Number(state.counts.cleared)+Number(state.counts.reported),'تخليص وإبلاغ مقبولان')}
    ${metric('الفواتير المعلقة',state.counts.pending,'جاهزة أو قيد الإرسال أو إعادة المحاولة')}
    ${metric('مرفوضة أو محجوبة',Number(state.counts.rejected)+Number(state.counts.blocked),'تحتاج مراجعة المالك')}
    ${metric('اختبارات القبول',state.acceptance?.passed+' / '+state.acceptance?.total, state.acceptance?.pending > 0 ? state.acceptance.pending+' بند قيد التنفيذ' : 'مكتملة')}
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
 ${state.certificate_migration_required?'<div class="compliance-alert" role="status"><strong>بيانات قديمة غير محمية في قاعدة البيانات</strong><span>انقلها إلى مخزن DPAPI قبل أي إعداد آخر. لن تظهر قيم الشهادة أو المفتاح.</span><button type="button" id="compliance-migrate-legacy">نقل إلى مخزن DPAPI</button></div>':''}
     <p id="compliance-migration-result" role="status"></p>
     <div class="compliance-actions">
       <button type="button" id="compliance-generate-csr" ${issuer&&issuerKey?.state==='generated'&&issuer.company_vat_matches?'':'disabled'} title="توليد طلب توقيع شهادة (CSR)">إنشاء CSR</button>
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
       <option value="simulation" ${csid.environment!=='production'?'selected':''}>المحاكاة</option>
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
       <label for="compliance-otp">رمز الربط أو التجديد من منصة فاتورة</label><input id="compliance-otp" type="password" inputmode="numeric" autocomplete="off" maxlength="6" pattern="[0-9]{6}" /><button type="button" class="p" id="compliance-request-csid-compliance" ${state.csr_generated && !csid.compliance && issuer && issuer.registration_status==='not_registered'?'':'disabled'} title="طلب CSID الامتثال">طلب CSID الامتثال</button>
       <button type="button" class="p" id="compliance-request-csid-production" ${csid.compliance && csid.compliance.status==='active' && !csid.production && ['388:01','381:01','383:01','388:02','381:02','383:02'].every(k=>csid.checks?.[k]?.passed)?'':'disabled'} title="طلب شهادة التشغيل للبيئة المختارة">طلب CSID الإنتاج</button>
       <button type="button" class="p" id="compliance-renew-csid" ${csid.production?.environment===state.mode&&!csid.certificate_revoked?'':'disabled'}>طلب تجديد</button>
     </div>
     <button type="button" id="activate-issuance" ${!csid.production||state.mode!=='development'?'disabled':''}>تفعيل بيئة الإصدار المسجلة</button>
     <p id="activate-issuance-result" role="status"></p>
     <h4>فحوصات مستندات الامتثال</h4>
     <div class="table-scroll"><table><thead><tr><th>المستند</th><th>النتيجة</th></tr></thead><tbody>
     ${[['388:01','فاتورة قياسية'],['381:01','إشعار دائن قياسي'],['383:01','إشعار مدين قياسي'],['388:02','فاتورة مبسطة'],['381:02','إشعار دائن مبسط'],['383:02','إشعار مدين مبسط']].map(([k,label])=>'<tr><td>'+esc(label)+'</td><td>'+ (csid.checks?.[k]?.passed?'مقبول':esc(csid.checks?.[k]?.status||'لم يفحص'))+'</td></tr>').join('')}
     </tbody></table></div>
     <button type="button" id="generate-compliance-samples" ${!csid.compliance||csid.production?'disabled':''}>توليد مستندات الامتثال الستة</button>
     <button type="button" id="submit-compliance-samples" disabled>توقيع وفحص المستندات الستة</button>
     <p id="compliance-samples-result" role="status"></p>
     <label for="onboarding-check-xml">مستند XML مخصص للامتثال</label>
     <input id="onboarding-check-xml" type="file" accept=".xml,application/xml,text/xml" ${!csid.compliance||csid.production?'disabled':''}/>
     <button type="button" id="onboarding-check-submit" ${!csid.compliance||csid.production?'disabled':''}>توقيع وفحص المستند</button>
     <p id="compliance-csid-result" role="status"></p>
     <p class="hint">اختر البيئة قبل إنشاء CSR، ثم أدخل رمز الربط الصادر للبيئة نفسها.</p>
    </article>
    <article class="card"><div class="section-heading"><h3>اختبارات الامتثال — قائمة القبول الجديدة</h3><p>النتائج السابقة لا تُحتسب ضمن هذه القائمة؛ يلزم دليل مولّد من مسار التطبيق نفسه.</p></div><strong class="compliance-score">${state.acceptance?.passed} / ${state.acceptance?.total}</strong></div>
      <div class="table-scroll"><table><thead><tr><th>#</th><th>معيار القبول</th><th>النطاق</th><th>الحالة</th><th>الدليل</th></tr></thead><tbody>${acceptanceRows}</tbody></table></div>
      <p class="hint">الحالة الحالية ${state.acceptance?.pending} بنداً قيد التنفيذ. لا يوجد زر لتسجيل نجاح يدوي؛ يجب ربط النتيجة باختبار فعلي وسجل دليل موثوق.</p>
    </article>
  </section>
  <section class="card"><div class="section-heading"><div><h3>طابور الاعتماد والإبلاغ</h3><p>الحالة التنظيمية منفصلة عن الحالة المحاسبية.</p></div><button type="button" class="p" id="compliance-run" ${state.issuance_flow_configured?'':'disabled'}>تشغيل الطابور</button></div>
    <p id="compliance-run-result" role="status"></p><div class="table-scroll"><table><thead><tr><th>المستند</th><th>المسار</th><th>الحالة / المحاسبة</th><th>آخر سبب</th><th>الإجراء</th></tr></thead><tbody id="compliance-queue-list"></tbody></table></div>
  </section>
  <section class="card"><div class="section-heading"><div><h3>سجل استجابات الهيئة</h3><p>محفوظات المحاولات والاستجابات، مع إظهار الملخص دون بيانات اعتماد.</p></div></div>
    <div class="table-scroll"><table><thead><tr><th>المستند</th><th>المسار</th><th>النتيجة</th><th>HTTP</th><th>الوقت</th><th>الاستجابة</th></tr></thead><tbody id="compliance-attempt-list"></tbody></table></div>
  </section>
  <section class="card"><h3>سلامة السجل</h3><p>حالة سجل التدقيق: ${state.audit_valid===null?'لم يُفحص بعد':state.audit_valid?'اجتاز الفحص المحلي':'يتطلب مراجعة'}</p><button type="button" id="verify-audit">فحص سجل التدقيق</button><p id="audit-result" role="status"></p></section>`);

 document.querySelector('#compliance-company-settings').onclick=()=>{sessionStorage.tab='company';};
 const generateKeyButton=document.querySelector('#compliance-generate-key');
 if(generateKeyButton)generateKeyButton.onclick=async()=>{
  const result=document.querySelector('#compliance-key-result');
  generateKeyButton.disabled=true;result.textContent='يجري توليد المفتاح وحفظه… لن يعاد المفتاح الخاص.';
  try{
   const outcome=await api('compliance/issuer/key/generate',{method:'POST',body:{}});
   await renderCompliance({api,shell,esc});
   document.querySelector('#compliance-key-result').textContent='حُفظ المفتاح. بصمة المفتاح العام: '+outcome.fingerprint;
  }
  catch(error){result.textContent=error.message;generateKeyButton.disabled=false;}
 };
 const issuerForm=document.querySelector('#compliance-issuer-form');
 issuerForm.onsubmit=async event=>{
  event.preventDefault();
  const button=issuerForm.querySelector('[type=submit]'),result=document.querySelector('#compliance-issuer-result');
  button.disabled=true;result.textContent='يجري حفظ ملف الوحدة المحلي…';
  try{
   const outcome=await api('compliance/issuer',{method:'PUT',body:{
    name:document.querySelector('#compliance-issuer-name').value.trim(),
    scope:document.querySelector('#compliance-issuer-scope').value,
   }});
   await renderCompliance({api,shell,esc});
   document.querySelector('#compliance-issuer-result').textContent=outcome.created?'أُنشئ ملف محلي غير مسجل لدى الهيئة.':'حُفظ الاسم الداخلي.';
  }
  catch(error){result.textContent=error.message;button.disabled=false;}
 };
 const migrateButton=document.querySelector('#compliance-migrate-legacy');
 if(migrateButton)migrateButton.onclick=async()=>{
  migrateButton.disabled=true;
  const result=document.querySelector('#compliance-migration-result');
  result.textContent='يجري نقل البيانات المشفرة…';
  try{
   const outcome=await api('compliance/certificate/migrate',{method:'POST',body:{}});
   await renderCompliance({api,shell,esc});
   const updatedResult=document.querySelector('#compliance-migration-result');
   if(updatedResult)updatedResult.textContent=outcome.migrated?'نُقلت بيانات الاعتماد وأزيلت من قاعدة البيانات.':'لا توجد بيانات قديمة للنقل.';
  }
  catch(error){result.textContent=error.message;migrateButton.disabled=false;}
 };
document.querySelector('#verify-audit').onclick=async()=>{
   const button=document.querySelector('#verify-audit'),result=document.querySelector('#audit-result');
   button.disabled=true;result.textContent='يجري فحص السجل…';
   try{const checked=await api('compliance/audit/verify');result.textContent=checked.valid?'اجتاز الفحص المحلي حتى الحدث '+checked.tip.id:'كشف الفحص خللاً؛ راجع السجل.';}
   catch(error){result.textContent=error.message;}finally{button.disabled=false;}
  };
  const generateCsrButton=document.querySelector('#compliance-generate-csr');
  if(generateCsrButton)generateCsrButton.onclick=async()=>{
   const result=document.querySelector('#compliance-csr-result');
   generateCsrButton.disabled=true;result.textContent='يجري إنشاء CSR…';
   try{
    const outcome=await api('compliance/csr/generate',{method:'POST',body:{}});
    await renderCompliance({api,shell,esc});
    document.querySelector('#compliance-csr-result').textContent='تم إنشاء CSR. بصمة المفتاح: '+outcome.fingerprint;
   }
   catch(error){result.textContent=error.message;generateCsrButton.disabled=false;}
  };
  const downloadCsrButton=document.querySelector('#compliance-download-csr');
  if(downloadCsrButton)downloadCsrButton.onclick=async()=>{
   const result=document.querySelector('#compliance-csr-result');
   try{
    const state=await api('compliance/status');
    if(state.csr_pem){
     const blob=new Blob([state.csr_pem],{type:'application/pkcs10'});
     const url=URL.createObjectURL(blob);
     const a=document.createElement('a');
     a.href=url;a.download='zatca-csr.pem';
     document.body.appendChild(a);a.click();document.body.removeChild(a);
     URL.revokeObjectURL(url);
     result.textContent='تم تنزيل CSR.';
    }else{result.textContent='لا يوجد CSR للتنزيل.';}
   }
   catch(error){result.textContent=error.message;}
  };
  document.querySelector('#compliance-run').onclick=async()=>{
  const button=document.querySelector('#compliance-run'),result=document.querySelector('#compliance-run-result');
  button.disabled=true;result.textContent='يجري تشغيل الدفعة…';
  try{
   const outcome=await api('compliance/queue/run',{method:'POST',body:{limit:20}});
   const issues=[...outcome.clearance,...outcome.reporting].filter(item=>!['accepted','issued'].includes(item.state));
   await renderCompliance({api,shell,esc});
   document.querySelector('#compliance-run-result').textContent='اكتمل التشغيل: '+outcome.clearance.length+' تخليص و'+outcome.reporting.length+' إبلاغ.'+(issues.length?' تحتاج مراجعة: '+issues.map(item=>'#'+item.id+' '+item.state+(item.reason?' — '+item.reason:'')).join('؛'):'');
  }
catch(error){result.textContent=error.message;}finally{if(button.isConnected)button.disabled=false;}
  };

  const activateIssuance=document.querySelector('#activate-issuance');
  if(activateIssuance)activateIssuance.onclick=async()=>{
    const result=document.querySelector('#activate-issuance-result');
    if(!confirm('تفعيل بيئة الإصدار المسجلة يتطلب قاعدة إصدار مستقلة وإعادة تشغيل التطبيق. متابعة؟'))return;
    activateIssuance.disabled=true;
    try{
      const outcome=await api('settings/compliance',{method:'PUT',body:{mode:csid.environment}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#activate-issuance-result').textContent=outcome.restart_required?'تم حفظ البيئة. أغلق التطبيق وافتحه مجدداً.':'تم حفظ بيئة الإصدار';
    }catch(error){result.textContent=error.message;activateIssuance.disabled=false;}
  };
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
        : error.message;
      button.disabled=false;
      return;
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
  const requestCsidCompliance=document.querySelector('#compliance-request-csid-compliance');
  if(requestCsidCompliance)requestCsidCompliance.onclick=()=>{
    const otpInput=document.querySelector('#compliance-otp');
    const otp=otpInput.value.trim();
    if(!/^\d{6}$/.test(otp)){
      document.querySelector('#compliance-csid-result').textContent='أدخل رمز الربط المكون من ستة أرقام';
      return;
    }
    otpInput.value='';
    return submitCsid(requestCsidCompliance,'compliance/csid/compliance',{otp},
      'يجري طلب CSID الامتثال…','تم الحصول على CSID الامتثال: ');
  };
  let samples=[];
  const generateSamples=document.querySelector('#generate-compliance-samples');
  const submitSamples=document.querySelector('#submit-compliance-samples');
  const sampleResult=document.querySelector('#compliance-samples-result');
  if(generateSamples)generateSamples.onclick=async()=>{
    generateSamples.disabled=true;submitSamples.disabled=true;
    try{
      const outcome=await api('compliance/csid/samples',{method:'POST',body:{}});
      samples=outcome.documents;
      sampleResult.textContent='تم توليد '+samples.length+' مستندات امتثال مستقلة دون تسجيل محاسبي';
      submitSamples.disabled=samples.length!==6;
    }catch(error){sampleResult.textContent=error.message;}finally{generateSamples.disabled=false;}
  };
  if(submitSamples)submitSamples.onclick=async()=>{
    if(samples.length!==6||!confirm('إرسال المستندات الستة إلى الهيئة في بيئة التسجيل المختارة؟'))return;
    submitSamples.disabled=true;generateSamples.disabled=true;
    let passed=0;const failures=[];
    try{
      for(const sample of samples){
        sampleResult.textContent='يجري فحص '+sample.key;
        try{
          const result=await api('compliance/csid/check',{method:'POST',body:{xml:sample.xml}});
          if(result.passed)passed++;else failures.push(sample.key);
        }catch(error){failures.push(sample.key+': '+error.message);break;}
      }
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-samples-result').textContent='اجتاز '+passed+' من 6'+(failures.length?' — '+failures.join('؛ '):'');
    }catch(error){sampleResult.textContent=error.message;}finally{if(submitSamples.isConnected){submitSamples.disabled=false;generateSamples.disabled=false;}}
  };
  const checkSubmit=document.querySelector('#onboarding-check-submit');
  if(checkSubmit)checkSubmit.onclick=async()=>{
    const result=document.querySelector('#compliance-csid-result');
    checkSubmit.disabled=true;
    try{
      const file=document.querySelector('#onboarding-check-xml').files[0];
      if(!file||file.size>2000000)throw Error('اختر مستند XML للامتثال لا يتجاوز 2 ميغابايت');
      if(!confirm('سيتم توقيع مستند الامتثال وإرساله إلى الهيئة في البيئة المختارة. متابعة؟'))return;
      const outcome=await api('compliance/csid/check',{method:'POST',body:{xml:await file.text()}});
      await renderCompliance({api,shell,esc});
      document.querySelector('#compliance-csid-result').textContent=outcome.passed?'قبلت الهيئة مستند الامتثال':'لم يجتز المستند فحص الامتثال';
    }catch(error){result.textContent=error.message;}finally{if(checkSubmit.isConnected)checkSubmit.disabled=false;}
  };
  const requestCsidProduction=document.querySelector('#compliance-request-csid-production');
  if(requestCsidProduction)requestCsidProduction.onclick=()=>submitCsid(
    requestCsidProduction,'compliance/csid/production',{},
    'يجري طلب CSID الإنتاج…','تم الحصول على CSID الإنتاج: ');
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

  let queueView;
 queueView=await pagedView({
  api,path:'compliance/lists/queue',body:document.querySelector('#compliance-queue-list'),initial:queuePage,renderRows:queueRows,
  bindRows:()=>document.querySelectorAll('[data-retry]').forEach(button=>button.onclick=async()=>{
   button.disabled=true;
   try{const result=await api('compliance/queue/'+encodeURIComponent(button.dataset.retry)+'/retry',{method:'POST',body:{}});document.querySelector('#compliance-run-result').textContent=result.message;await queueView.reload();}
   catch(error){document.querySelector('#compliance-run-result').textContent=error.message;button.disabled=false;}
  }),
 });
 await pagedView({api,path:'compliance/attempts',body:document.querySelector('#compliance-attempt-list'),initial:attemptPage,renderRows:attemptRows});
}
