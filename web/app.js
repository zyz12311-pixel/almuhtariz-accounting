import { invoiceIssued, pendingInvoiceMessage } from './invoice-outcome.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = { state: null, ui: {}, parties: [], items: [], pos: [] };

// Detect Electron environment
var isElectron = typeof window !== 'undefined' && window.electronAPI?.isElectron;

// Safe window.open replacement for printing
function openPrintWindow(url) {
  if (isElectron && window.electronAPI?.printInvoice) {
    var match = url.match(/\/api\/invoices\/([^\/]+)\/html/);
    var profileMatch = url.match(/profile=([^&]+)/);
    if (match) {
      window.electronAPI.printInvoice(match[1], profileMatch ? profileMatch[1] : 'accountant');
      return;
    }
  }
  // Fallback for browser
  window.open(url, '_blank');
}

// Centralized focus management for barcode scanner
let barcodeFocusScheduled = false;
function requestBarcodeFocus() {
  if (barcodeFocusScheduled) return;
  barcodeFocusScheduled = true;
  requestAnimationFrame(() => {
    barcodeFocusScheduled = false;
    const input = document.getElementById('barcode-input');
    if (input && !input.disabled && document.activeElement !== input) {
      input.focus({ preventScroll: true });
      input.select();
    }
  });
}
function setTrackingItem(row,item){
 const previous=row.trackingItem;
 if(previous?.id!==item?.id||previous?.item_unit_id!==item?.item_unit_id)row.dataset.tracking='[]';
 row.trackingItem=item;const button=$('[data-sale-tracking]',row);button.hidden=!item||!['lot','serial'].includes(item.tracking_mode);
 const count=JSON.parse(row.dataset.tracking||'[]').length;button.textContent=count?'الهويات ('+count+')':'دفعات أو تسلسلات';
}
function updatePosPrice(row){
  const item=row.trackingItem;
  if(!item)return;
  const level=$('#pos-price-level')?.value||'retail';
  const base=level==='wholesale'&&item.scale_mode!=='price'?item.wholesale_price??item.unit_price:item.unit_price;
  const cap=Number(S.posPricing?.manual_price_cap||0);
  const canManual=Boolean(S.posPricing?.manual_price) && item.item_kind==='service' && item.scale_mode!=='price';
  const priceCell=$('.u',row)?.parentElement;
  if(priceCell){
    const existing=$('.pos-override',row);
    if(canManual && !existing){
      priceCell.insertAdjacentHTML('beforeend','<label class="line-discount">سعر يدوي للخدمة<input class="pos-override" type="number" min="0" step="0.01" max="'+cap+'"></label>');
      $('.pos-override',row).oninput=()=>{$('.q',row).dispatchEvent(new Event('input',{bubbles:true}));};
    } else if(!canManual && existing){
      existing.closest('label')?.remove();
    } else if(existing){
      existing.max=String(cap);
    }
  }
  const override=$('.pos-override',row)?.value;
  $('.u',row).value=override===''||override==null?base:override;
}


async function api(p, o = {}) {
  const r = await fetch('/api/' + p, { method: o.method || 'GET', headers: o.body ? { 'content-type': 'application/json' } : {}, body: o.body ? JSON.stringify(o.body) : undefined, signal: o.signal });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { error: t }; }
  if (!r.ok) {
    const error = new Error(j.error || 'خطأ');
    if (j.details && typeof j.details === 'object' && !Array.isArray(j.details)) error.details = j.details;
    if (Number.isInteger(j.httpStatus)) error.httpStatus = j.httpStatus;
    throw error;
  }
  return j;
}
const msg = (t, ok) => { const m = $('#msg'); if (m) { m.className = 'msg' + (ok ? ' ok' : ''); m.textContent = t; m.hidden = !t; } };
const newSaleRequestId=()=>{if(globalThis.crypto?.randomUUID)return globalThis.crypto.randomUUID();const bytes=new Uint8Array(16);globalThis.crypto.getRandomValues(bytes);bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;const h=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);};
const localScope = () => S.state?.installation_id && S.state?.user ? S.state.installation_id+':'+S.state.user.id : null;
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { msg(e.message); } };

const nf = () => new Intl.NumberFormat('ar-SA-u-nu-' + (S.ui.digits === 'arab' ? 'arab' : 'latn'), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = v => nf().format(Number(v));
const fdate = d => d ? new Date(d + 'T00:00:00').toLocaleDateString('ar-SA-u-nu-' + (S.ui.digits === 'arab' ? 'arab' : 'latn') + '-ca-' + (S.ui.calendar === 'hijri' ? 'islamic-umalqura' : 'gregory')) : '';

function applyUI() {
  const u = S.ui, d = document.documentElement, dark = u.theme === 'dark' || (u.theme === 'auto' && matchMedia('(prefers-color-scheme:dark)').matches);
  d.dataset.theme = dark ? 'dark' : 'light'; d.dataset.density = u.density; d.dataset.sidebar = u.sidebar;
  d.style.setProperty('--accent', u.accent); d.style.setProperty('--fs', u.fontScale); d.style.setProperty('--r', u.radius + 'px');
  d.style.setProperty('--font', { system: 'Tahoma,"Segoe UI",Arial,sans-serif', serif: '"Traditional Arabic","Times New Roman",serif', mono: 'Consolas,monospace' }[u.font] || 'Tahoma,sans-serif');
}

const ICONS = { costcenters:'◈', pricelevels:'⇧', dashboard:'▦', invoices:'▤', new:'＋', parties:'♙', items:'◇', reports:'▥', settings:'⚙', pos:'▣',purchases:'⇣',vouchers:'⇄',journals:'≡',stocktakes:'✓',shifts:'◷',sync:'↻',compliance:'◈',print:'▧',quotes:'▱',ledger:'☷' };
const NAV = [['costcenters', 'مراكز التكلفة'], ['pricelevels', 'مستويات الأسعار'], ['dashboard', 'نظرة عامة'], ['invoices', 'المبيعات والفواتير'], ['quotes','عروض الأسعار'], ['new', 'فاتورة جديدة'], ['pos', 'نقطة البيع'], ['parties', 'العملاء والموردون'], ['items', 'الأصناف والخدمات'], ['purchases','المشتريات'], ['vouchers','القبض والصرف'], ['journals','القيود المحاسبية'], ['ledger','دفتر الأستاذ وكشف الطرف'], ['stocktakes','الجرد'], ['shifts','الورديات'], ['sync','ربط السحابة'], ['reports', 'التقارير المالية'], ['compliance','الفوترة والهيئة'], ['print', 'إعدادات الطباعة'], ['settings', 'الإعدادات']];
const WORKSPACES = { trade: { name:'التجاري والخدمات', subtitle:'أعمالك اليومية، في مكان واحد', item:'صنف أو خدمة' }, events: { name:'الحفلات والمناسبات', subtitle:'فواتير تجهيزاتك وخدمات مناسباتك', item:'تجهيز أو خدمة' }, engineering: { name:'الهندسي والمقاولات', subtitle:'فواتير الأعمال والخدمات الهندسية', item:'بند أعمال أو خدمة' } };
const visibleWorkspace = key => key === 'trade'; // Temporary commercial-only rollout
const ACCOUNTANT_PAGES = new Set([
  'dashboard', 'invoices', 'quotes', 'new', 'parties', 'items', 'purchases',
  'vouchers', 'journals', 'ledger', 'stocktakes', 'shifts', 'reports', 'financial', 'costcenters', 'pricelevels'
]);
const OWNER_PAGES = new Set([...NAV.map(([key]) => key), 'financial']);
const canOpenLocalPage = (role, key) => {
  if (role === 'staff') return key === 'pos';
  if (role === 'accountant') return ACCOUNTANT_PAGES.has(key);
  return role === 'owner' && OWNER_PAGES.has(key);
};
let workspace = 'trade';
if (!WORKSPACES[workspace]) workspace = 'trade';
let portalExitPending = false;
function shell(body) {
  const previousNav = $('#app > .shell > nav');
  const navScroll = previousNav?.scrollTop ?? 0;
  const navScrollLeft = previousNav?.scrollLeft ?? 0;
  const cur = location.hash.slice(1) || (S.state.user.role === 'staff' ? 'pos' : 'dashboard'), w = WORKSPACES[workspace];
  $('#app').innerHTML = '<div class="shell"><nav aria-label="القائمة الرئيسية"><a class="brand" href="#'+(S.state.user.role==='staff'?'pos':'dashboard')+'"><img class="brand-logo" src="/assets/almuhtariz-logo.png" alt="شعار المحترز"><strong dir="rtl">المحترز للمحاسبة<small>وإدارة الأعمال</small></strong></a><div class="workspace-label">مساحة العمل</div><select id="workspace" aria-label="النشاط">' + Object.entries(WORKSPACES).filter(([key])=>visibleWorkspace(key)).map(([k,v])=>'<option value="'+k+'" '+(k===workspace?'selected':'')+'>'+v.name+'</option>').join('') + '</select><div class="nav-label">إدارة الأعمال</div>'+NAV.filter(([k]) => canOpenLocalPage(S.state.user.role, k)).map(([k,t])=>'<a class="'+(cur===k?'on':'')+'" href="#'+k+'" '+(cur===k?'aria-current="page"':'')+'><span class="nav-icon" aria-hidden="true">'+ICONS[k]+'</span>'+t+'</a>').join('')+'<div class="nav-bottom"><div class="profile"><span class="avatar">'+esc(S.state.user.username.slice(0,1))+'</span><div><b>'+esc(S.state.user.username)+'</b><small>'+({owner:'مالك المنشأة',accountant:'محاسب',staff:'موظف'}[S.state.user.role]||'')+'</small></div><button id="out" aria-label="تسجيل الخروج">↩</button></div></div></nav><main><header class="topbar"><div><span class="eyebrow">'+esc(w.name)+'</span><span class="top-divider">/</span><span>'+esc(NAV.find(([k])=>k===cur)?.[1]||'نظرة عامة')+'</span></div><div class="top-actions"><button type="button" id="return-portals" class="button" style="font-weight:700;border:1px solid currentColor;white-space:nowrap" aria-label="العودة إلى بوابات الدخول وتسجيل الخروج">← العودة إلى بوابات الدخول</button><span class="today">'+fdate(S.state.today)+'</span><a id="top-primary-action" class="button p" href="#new">＋ فاتورة جديدة</a></div></header><div class="content"><div id="msg" class="msg" role="status" hidden></div>'+(S.state.compliance_mode==='production'?'': '<div class="development-notice">'+(S.state.compliance_mode==='simulation'?'بيئة المحاكاة — المستندات غير صالحة للاستخدام الضريبي':'بيئة التطوير — المستندات غير صالحة للاستخدام الضريبي')+'</div>')+''+body+'</div><footer class="app-footer"><span dir="rtl">المحترز للمحاسبة</span><span>تفاصيل أقل. وضوح أكثر. · '+esc(S.state.version||'')+'</span></footer></main></div>';
  const nextNav = $('#app > .shell > nav');
  if(nextNav){nextNav.scrollTop=navScroll;nextNav.scrollLeft=navScrollLeft;}
  if(S.state.user.role==='staff'){$('#workspace').hidden=true;$('.workspace-label').hidden=true;$('#top-primary-action').href='#pos';$('#top-primary-action').textContent='نقطة البيع';}
  $('#workspace').onchange = e => { workspace=visibleWorkspace(e.target.value)?e.target.value:'trade';localStorage.setItem('smartz.workspace',workspace); route(); };
  const returnToPortals = guard(async () => {
    if(portalExitPending)return;
    portalExitPending=true;
    try {
    await api('logout', { method: 'POST', body: {} });
    delete sessionStorage.localAuthenticated;delete sessionStorage.skipActivityOnce;
    // Don't wait for IndexedDB cleanup - reload immediately
    // IndexedDB cleanup happens in background if available
    if (window.AlmuhtarizStore?.clearScope) {
      window.AlmuhtarizStore.clearScope(localScope()).catch(() => {});
    }
    history.replaceState(null,'',location.pathname+location.search);
    location.reload();
    } catch(error){portalExitPending=false;throw error;}
  });
  $('#out').onclick = returnToPortals;
  $('#return-portals').onclick = returnToPortals;
}

// ---------- الدخول والإعداد ----------

function openingScreen() {
 clearTimeout(S.openingTimer);
 const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
 if(reduced){S.introComplete=true;sessionStorage.almuhtarizOpened='1';return route();}
 $('#app').innerHTML='<section class="brand-opening" aria-label="افتتاح المحترز للمحاسبة"><div class="opening-grid" aria-hidden="true"></div><div class="opening-aura" aria-hidden="true"></div><button id="skip-opening" type="button">تجاوز الافتتاحية ←</button><div class="opening-identity"><div class="opening-emblem"><span class="opening-ring ring-first"></span><span class="opening-ring ring-second"></span><span class="opening-ring ring-third"></span><img src="/assets/almuhtariz-logo.png" alt="شعار المحترز"></div><div class="opening-line"></div><h1>المحترز للمحاسبة</h1><p>وإدارة الأعمال</p><span class="opening-signature">كل التفاصيل. في مكانها.</span></div></section>';
 let finished=false;const finish=()=>{if(finished)return;finished=true;clearTimeout(S.openingTimer);S.introComplete=true;sessionStorage.almuhtarizOpened='1';route();};
 $('#skip-opening').onclick=finish;S.openingTimer=setTimeout(finish,1800);
}

function activityScreen() {
 const portals={owner:{label:'دخول المالك',hint:'الإدارة والتقارير والإعدادات',icon:"<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6'><path d='M12 3l7 3v5c0 5-3 8.5-7 10-4-1.5-7-5-7-10V6l7-3z'/><path d='M9 12l2 2 4-4'/></svg>"},accountant:{label:'دخول المحاسب',hint:'المحاسبة والتقارير والقيود',icon:"<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6'><rect x='4' y='3' width='16' height='18' rx='2'/><path d='M8 7h8M8 11h8M8 15h5'/></svg>"},staff:{label:'دخول موظف نقطة البيع',hint:'نقطة البيع والفواتير فقط',icon:"<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6'><path d='M4 7h16v13H4zM7 7V4h10v3M8 12h8M8 16h5'/></svg>"}};
 const savedMotion=localStorage.getItem('almuhtariz.motion');
 const motion=savedMotion===null?!matchMedia('(prefers-reduced-motion: reduce)').matches:savedMotion==='on';
 const cube=(name)=>'<div class="entry-cube '+name+'"><div class="entry-cube-spin">'+['front','back','right','left','top','bottom'].map(face=>'<i class="cube-face cube-'+face+'"></i>').join('')+'</div></div>';
 $('#app').innerHTML='<section class="activity-start saas-entry" data-motion="'+(motion?'on':'off')+'"><div class="entry-ambient" aria-hidden="true"><div class="entry-glow glow-one"></div><div class="entry-glow glow-two"></div><div class="entry-grid"></div><div class="entry-orbit orbit-one"></div><div class="entry-orbit orbit-two"></div></div><div class="entry-shell"><header class="entry-header"><a class="entry-brand" href="#" aria-label="المحترز للمحاسبة"><img src="/assets/almuhtariz-logo.png" alt="شعار المحترز"><span><b>المحترز للمحاسبة</b><small>وإدارة الأعمال</small></span></a><div class="entry-header-tools"><span class="entry-local"><i></i> داخل شبكة الفرع</span><button id="entry-motion" type="button" aria-pressed="'+motion+'">'+(motion?'إيقاف الحركة ⏸':'تشغيل الحركة ▶')+'</button></div></header><div class="entry-hero"><div class="entry-copy"><div class="entry-eyebrow"><span></span> بوابة الدخول الرئيسية</div><h1>المحترز.<br><em>للمحاسبة وإدارة الأعمال.</em></h1><p>اختر بوابة الدخول المناسبة لدورك، ثم أدخل بيانات الحساب.<br>يتم التحقق من الدور في الخادم قبل إنشاء الجلسة.</p><div class="entry-feature-line"><span>واجهة عربية</span><i>·</i><span>مالك ومحاسب ونقطة بيع</span><i>·</i><span>تشغيل محلي</span></div></div><div class="entry-visual" aria-hidden="true"><div class="entry-visual-halo"></div><div class="entry-scene"><div class="brand-core"><div class="brand-core-ring ring-a"></div><div class="brand-core-ring ring-b"></div><div class="brand-core-disc"><img src="/assets/almuhtariz-logo.png" alt=""></div><span class="brand-core-spark"></span></div><div class="entry-chart-panel"><div class="scene-panel-heading"><i></i><i></i><i></i><span></span></div><div class="scene-chart"><b style="--bar:.28"></b><b style="--bar:.48"></b><b style="--bar:.39"></b><b style="--bar:.65"></b><b style="--bar:.57"></b><b style="--bar:.83"></b><b style="--bar:1"></b></div><div class="scene-panel-lines"><span></span><span></span></div></div><div class="entry-receipt-panel"><span class="scene-check">✓</span><div><i></i><i></i><i></i></div><span class="scene-receipt-dot"></span></div><div class="entry-stack"><i></i><i></i><i></i></div>'+cube('cube-large')+cube('cube-small')+'<div class="entry-motion-orbit"><i></i></div><div class="entry-scene-ring"></div></div></div></div><div class="entry-choose-label"><span>اختر بوابة الدخول</span><span class="entry-choice-line"></span><small>قبل فتح نموذج الدخول</small></div><div class="activity-options portal-gate-options">'+Object.entries(portals).map(([key,card],i)=>'<button type="button" class="activity-option portal-gate-option" data-portal="'+key+'"><span class="entry-card-top"><span class="activity-symbol">'+card.icon+'</span><span class="entry-card-number">0'+(i+1)+'</span></span><span class="entry-card-body"><span class="activity-title">'+card.label+'</span><span class="activity-description">'+card.hint+'</span></span><span class="activity-enter">فتح نموذج الدخول <i>↗</i></span></button>').join('')+'</div><footer class="entry-footer"><span>المحترز للمحاسبة <i>© 2026</i></span><span>يتم التحقق من الدور في الخادم قبل إنشاء الجلسة</span><span class="entry-footer-sign">صُمّم لوضوح أعمالك <i>✦</i></span></footer></div></section>';
 if(S.state.mode==='cloud'){$('.entry-local').textContent='نسخة سحابية';$('.entry-feature-line').lastElementChild.textContent='اتصال سحابي';}
 $$('[data-portal]').forEach(button=>button.onclick=async()=>{const portal=button.dataset.portal;if(!portals[portal])return;if(S.state.user){try{await api('logout',{method:'POST',body:{}});delete sessionStorage.localAuthenticated;delete sessionStorage.skipActivityOnce;S.state=await api('state');}catch(error){alert(error.message);return;}}workspace='trade';localStorage.setItem('smartz.workspace',workspace);S.selectedPortal=portal;S.activitySelected=true;route();});
 $('#entry-motion').onclick=()=>{const screen=$('.saas-entry'),button=$('#entry-motion'),enabled=screen.dataset.motion!=='on';screen.dataset.motion=enabled?'on':'off';localStorage.setItem('almuhtariz.motion',enabled?'on':'off');button.setAttribute('aria-pressed',String(enabled));button.textContent=enabled?'إيقاف الحركة ⏸':'تشغيل الحركة ▶';};
}

function authScreen() {
 const setup=S.state.setup_needed;
 const motion=localStorage.getItem('almuhtariz.motion')!=='off'&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
 const portals={owner:{label:'المالك',hint:'الإدارة والتقارير والإعدادات',dest:'dashboard'},accountant:{label:'المحاسب',hint:'المحاسبة والتقارير',dest:'dashboard'},staff:{label:'موظف نقطة البيع',hint:'نقطة البيع فقط',dest:'pos'}};
 const selected=S.selectedPortal;
 const portal=selected&&portals[selected]?selected:'owner';
 $('#app').innerHTML='<section class="auth-entry" data-motion="'+(motion?'on':'off')+'"><div class="auth-ambient" aria-hidden="true"></div><div class="auth-layout"><header class="auth-header"><a href="#" id="auth-home" class="entry-brand"><img src="/assets/almuhtariz-logo.png" alt="شعار المحترز"><span><b>المحترز للمحاسبة</b><small>وإدارة الأعمال</small></span></a><button id="back-activities" type="button">تغيير البوابة ←</button></header><div class="auth-story"><span class="auth-eyebrow">'+esc(portals[portal].label)+'</span><h1>خطوتك القادمة،<br><em>أكثر وضوحًا.</em></h1><p>حساباتك وعملاؤك وفواتيرك.<br>كل التفاصيل في مساحة عملك.</p><div class="auth-emblem" aria-hidden="true"><span></span><img src="/assets/almuhtariz-logo.png" alt=""></div><div class="auth-local"><i></i> متصل بخادم الفرع المحلي</div></div><section class="auth-panel"><div class="auth-panel-heading"><span class="eyebrow">'+(setup?'لنبدأ معًا':'بوابة '+esc(portals[portal].label))+'</span><h2>'+(setup?'أنشئ مساحة أعمالك':'سجّل دخولك')+'</h2><p>'+(setup?'بيانات بسيطة لتجهيز منشأتك وحساب المالك.':'أدخل بيانات حساب '+esc(portals[portal].label)+'. يتم التحقق من الدور في الخادم قبل إنشاء الجلسة.')+'</p></div><div id="msg" class="msg" role="status" hidden></div><form id="login-form"><input type="hidden" name="portal" value="'+esc(portal)+'">'+(setup?'<label for="co">اسم المنشأة<input id="co" name="company" autocomplete="organization" placeholder="اسم منشأتك" required></label>':'')+'<label for="u">اسم المستخدم<input id="u" name="username" autocomplete="username" placeholder="أدخل اسم المستخدم" required></label><label for="p">كلمة المرور</label><div class="password-field"><input id="p" name="password" type="password" autocomplete="'+(setup?'new-password':'current-password')+'" placeholder="'+(setup?'8 أحرف على الأقل':'أدخل كلمة المرور')+'" '+(setup?'minlength="8"':'')+' required><button id="toggle-password" type="button" aria-pressed="false" aria-label="إظهار كلمة المرور">إظهار</button></div><button class="auth-submit" type="submit" id="go">'+(setup?'إنشاء وبدء العمل':'دخول '+esc(portals[portal].label))+' <span>←</span></button><p class="auth-form-note">'+(setup?'سيكون هذا الحساب مالك المنشأة. يمكنك إضافة فريقك لاحقًا.':'إذا كان الحساب لا يطابق هذه البوابة، سيرفض الخادم تسجيل الدخول قبل إنشاء الجلسة.')+'</p></form><div class="auth-panel-footer"><span>'+esc(portals[portal].label)+'</span><span>المحترز للمحاسبة</span></div></section><footer class="auth-footer">أعمال متعددة. هوية واحدة.</footer></div></section>';
 if(S.state.mode==='cloud'){
   $('#u').type='email';$('#u').placeholder='البريد الإلكتروني لحساب التطبيق';
   $('label[for="u"]').firstChild.textContent='البريد الإلكتروني';
   $('.auth-local').textContent='الدخول السحابي عبر Supabase';
   $('.auth-form-note').textContent='يتم التحقق من عضويتك ودورك في الخادم قبل إنشاء الجلسة. اختيار بوابة غير مطابقة يرفض الدخول.';
 }
 const back=e=>{e.preventDefault();S.activitySelected=false;S.selectedPortal=null;activityScreen();};$('#back-activities').onclick=back;$('#auth-home').onclick=back;
 $('#toggle-password').onclick=()=>{const input=$('#p'),button=$('#toggle-password'),show=input.type==='password';input.type=show?'text':'password';button.textContent=show?'إخفاء':'إظهار';button.setAttribute('aria-pressed',String(show));button.setAttribute('aria-label',show?'إخفاء كلمة المرور':'إظهار كلمة المرور');};
 $('#login-form').onsubmit=guard(async e=>{e.preventDefault();const button=$('#go'),label=button.innerHTML;button.disabled=true;button.textContent='جارٍ تجهيز مساحة عملك…';try{const selectedPortal=$('input[name="portal"]')?.value||portal;const body={username:$('#u').value.trim(),password:$('#p').value};if(setup)await api('setup',{method:'POST',body:{...body,company_name:$('#co').value.trim(),activity:workspace}});else body.portal=selectedPortal;const login=await api('login',{method:'POST',body});sessionStorage.skipActivityOnce='1';sessionStorage.localAuthenticated='1';S.selectedPortal=null;location.hash='#'+(login.destination||(login.role==='staff'?'pos':'dashboard'));location.reload();}finally{button.disabled=false;button.innerHTML=label;}});
}

// ---------- الصفحات ----------
const pages = {
  async quotes(){return(await import('./quotations.js')).renderQuotations({api,shell,esc,money});},
  async purchases(){return (await import('./commercial.js')).renderCommercial('purchases',{api,shell,esc,money,S});},
  async vouchers(){return (await import('./commercial.js')).renderCommercial('vouchers',{api,shell,esc,money,S});},
  async ledger(){return(await import('./ledger-page.js')).renderLedger({api,shell,esc,money,S});},
  async journals(){return (await import('./commercial.js')).renderCommercial('journals',{api,shell,esc,money,S});},
  async financial(){return (await import('./financial-reports.js')).renderFinancial({api,shell,esc,money,S});},
  async costcenters(){return (await import('./cost-centers.js')).renderCostCenters({api,shell,esc,money,S});},
  async pricelevels(){return (await import('./price-levels.js')).renderPriceLevels({api,shell,esc,money,S});},
  async shifts(){return (await import('./operations.js')).renderOperations('shifts',{api,shell,esc,money,S});},
  async stocktakes(){return (await import('./operations.js')).renderOperations('stocktakes',{api,shell,esc,money,S});},
  async sync(){return (await import('./sync-settings.js')).renderSync({api,shell,esc});},
  async dashboard() {
    const [d, invoicePage] = await Promise.all([api('dashboard'),api('lists/invoices?page_size=5')]), L=S.state.license, w=WORKSPACES[workspace];
    const drafts={length:d.drafts}, recent=invoicePage.rows;
    shell('<div class="page-heading"><div><span class="eyebrow">نظرة عامة</span><h1>كل شيء أوضح، كل يوم.</h1><p>'+w.subtitle+'</p></div><a class="text-link" href="#reports">عرض التقارير ←</a></div>'+
    (L.readOnly?'<div class="msg">الترخيص للقراءة فقط. يمكنك عرض بياناتك وتصديرها من الإعدادات.</div>':'')+
    '<div class="grid metrics"><div class="card kpi"><div class="metric-label">مبيعات الشهر <span class="metric-icon">↗</span></div><b class="num">'+money(d.sales)+' <small>ر.س</small></b><span>قبل ضريبة القيمة المضافة</span></div><div class="card kpi"><div class="metric-label">ضريبة المبيعات <span class="metric-icon">٪</span></div><b class="num">'+money(d.vat)+' <small>ر.س</small></b><span>صافي الشهر بعد الإشعارات</span></div><div class="card kpi"><div class="metric-label">مستندات الشهر <span class="metric-icon">▤</span></div><b>'+d.invoices+'</b><span>الفواتير والإشعارات الصادرة</span></div></div>'+
    '<div class="dashboard-layout"><section class="card recent-card"><div class="section-heading"><div><h3>آخر العمليات</h3><p>مستنداتك الأخيرة وحالة كل مستند</p></div><a href="#invoices">عرض الكل ←</a></div>'+ (recent.length?'<div class="table-scroll"><table><thead><tr><th>المستند</th><th>العميل</th><th>الحالة</th><th>القيمة</th></tr></thead><tbody>'+recent.map(i=>'<tr><td><a href="/api/invoices/'+i.id+'/html" target="_blank" rel="noopener">'+esc(i.number||'مسودة #'+i.id)+'</a><small class="cell-sub">'+(i.type==='381'?'إشعار دائن':'فاتورة مبيعات')+'</small></td><td>'+esc(i.party||'عميل نقدي')+'</td><td><span class="status '+(i.status==='issued'?'issued':'draft')+'">'+(i.status==='issued'?'صادرة':'مسودة')+'</span></td><td class="num">'+money(i.total)+'</td></tr>').join('')+'</tbody></table></div>':'<div class="empty-state"><span class="empty-icon">▤</span><h3>أول فاتورة، بداية أوضح</h3><p>أضف بنودك وراجع الإجمالي ثم أصدر فاتورتك.</p><a class="button p" href="#new">إنشاء أول فاتورة</a></div>')+'</section><aside><section class="card quick-card"><span class="eyebrow">خطوتك التالية</span><h3>أنجزها ببساطة</h3><a class="quick-action" href="#new"><span>＋</span><div><b>إنشاء فاتورة</b><small>بيع نقدي أو بنكي أو آجل</small></div><i>←</i></a><a class="quick-action" href="#parties"><span>♙</span><div><b>إضافة عميل</b><small>احتفظ ببياناته للفواتير القادمة</small></div><i>←</i></a><a class="quick-action" href="#items"><span>◇</span><div><b>إضافة '+w.item+'</b><small>اختيار أسرع عند إنشاء الفاتورة</small></div><i>←</i></a></section><section class="card attention"><span class="eyebrow">متابعة العمل</span><h3>'+(drafts.length?drafts.length+' مسودة للمراجعة':'جاهز لخطوتك القادمة')+'</h3><p>'+(drafts.length?'راجع المسودات قبل إصدارها.':'ابدأ بإضافة العملاء والأصناف لتسريع عملك اليومي.')+'</p><a href="#'+(drafts.length?'invoices':'items')+'">'+(drafts.length?'مراجعة الفواتير':'إدارة الأصناف والخدمات')+' ←</a></section></aside></div>'+
    '<div class="local-status"><span class="status issued">يعمل على خادم الفرع</span><span>المزامنة السحابية غير مهيأة · '+(S.state.sync?.pending || 0)+' عملية إصدار محفوظة في قائمة الإرسال</span></div><div class="workspace-note">المخزون التجاري والمشتريات والجرد متاحة في قوائمها.</div>');
  },
  async invoices() {
    const result=await api('lists/invoices'),rows=result.rows;const {pagedView}=await import('./paged-view.js');
    const invoiceHtml=rows=>rows.map(r => `<tr data-invoice data-status="${r.status}" data-type="${r.type}" data-search="${esc((r.number || 'مسودة') + ' ' + (r.party || ''))}"><td>${esc(r.number || 'مسودة')}</td><td>${r.document_code==='383'?'إشعار مدين':r.type==='381'?'إشعار دائن':r.invoice_kind==='standard'?'فاتورة ضريبية':'فاتورة مبسطة'}</td><td>${fdate(r.issue_date)}</td><td>${fdate(r.due_date)}</td><td>${esc(r.party || '')}</td>
    <td class="num">${money(r.total)}</td><td><a href="/api/invoices/${r.id}/html" target="_blank">طباعة</a>
    ${r.type === '388' && r.document_code!=='383' && r.status === 'issued' && S.state.user.role !== 'staff' ? ` · <a href="#" data-cn="${r.id}">إشعار دائن</a> · <a href="#" data-dn="${r.id}">إشعار مدين</a>` : ''}${r.status === 'draft' ? ` · <a href="#" data-is="${r.id}">إصدار</a>` : ''}</td></tr>`).join('') || '<tr><td colspan=7>لا توجد فواتير</td></tr>';
    shell(`<div class="page-heading"><div><span class="eyebrow">المبيعات</span><h1>الفواتير</h1><p>ابحث عن مستنداتك وراجع حالتها في مكان واحد</p></div></div><div class="toolbar"><input id="invoice-search" type="search" aria-label="البحث في الفواتير" placeholder="ابحث برقم الفاتورة أو اسم العميل"><select id="invoice-status" aria-label="حالة الفاتورة"><option value="all">جميع الحالات</option><option value="issued">صادرة</option><option value="draft">مسودات</option><option value="credit">إشعارات دائنة</option></select></div><div class="card"><table><thead><tr><th>الرقم</th><th>النوع</th><th>التاريخ</th><th>الاستحقاق</th><th>العميل</th><th>الإجمالي</th><th></th></tr></thead><tbody id="invoice-list">
    ${invoiceHtml(rows)}</tbody></table></div>`);
    const bindInvoices=()=>{
    $$('[data-is]').forEach(a => a.onclick = guard(async e => { e.preventDefault(); const invoice = await api(`invoices/${a.dataset.is}`); if (!(await reviewInvoice('الإجمالي ' + money(invoice.total / 100) + ' ر.س', invoice.lines.length))) return; const result=await api(`invoices/${a.dataset.is}/issue`, { method: 'POST', body: {} }); if(!invoiceIssued(result)) { msg(pendingInvoiceMessage(result)); return; } await pages.invoices(); }));
    $$('[data-dn]').forEach(a=>a.onclick=guard(async e=>{e.preventDefault();debitDialog(a.dataset.dn);}));
    $$('[data-cn]').forEach(a => a.onclick = guard(async e => { e.preventDefault(); creditDialog(a.dataset.cn); }));
    };
    await pagedView({api,path:'lists/invoices',body:$('#invoice-list'),renderRows:invoiceHtml,initial:result,searchInput:$('#invoice-search'),filters:[{input:$('#invoice-status'),key:'status'}],bindRows:bindInvoices});
  },
  async new() {
    const isCashier=S.state.user.role==='staff',isPos=location.hash.slice(1)==='pos'||isCashier;
    const [parties,points,pricing]=await Promise.all([api(isPos?'pos/customers':'parties'),api(isPos?'pos/points':'pos'),isPos?api('pos/pricing'):null]);
    S.parties=parties;S.pos=points;
    S.items=[];
    if(!isPos)S.parties=S.parties.filter(p=>['customer','both'].includes(p.kind));
    shell(`<h1>فاتورة جديدة</h1><div class="card"><div class="row"><label>العميل<select id="party"><option value="">— بدون —</option>${S.parties.map(p => `<option value="${p.id}">${esc(p.name_ar)}</option>`).join('')}</select></label>
    <label>نقطة البيع<select id="pos">${S.pos.filter(p => p.active).map(p => `<option value="${p.id}">${esc(p.name)} (${esc(p.prefix)})</option>`).join('')}</select></label>
    <label>نوع الفاتورة<select id="invoice-kind"><option value="">حسب بيانات العميل</option><option value="standard">فاتورة ضريبية</option><option value="simplified">فاتورة ضريبية مبسطة</option></select></label><label>تاريخ التوريد<input id="supply-date" type="date" value="${S.state.today}"></label><label>مدة الاستحقاق (أيام)<input id="payment-terms-days" type="number" min="0" max="3650" step="1" value="0"></label><label>تاريخ الاستحقاق<input id="due-date" type="date"></label><label>الدفع<select id="pay"><option value="cash">نقدًا</option><option value="bank">بنك</option><option value="credit">آجل</option></select></label></div>
    ${(pricing?.wholesale||(pricing?.allowed_price_levels&&pricing.allowed_price_levels.length))?'<label>مستوى سعر السلة<select id="pos-price-level"><option value="retail">تجزئة</option><option value="wholesale">جملة</option></select></label><p class="hint">تُحسب الوحدة بسعر التجزئة عند ترك سعر الجملة فارغًا.</p>':''}
    <table id="ln"><thead><tr><th>الوصف</th><th>الكمية</th><th>السعر</th><th>ضريبة %</th><th>الإجمالي</th><th></th></tr></thead><tbody></tbody></table>
    <p class="hint">زر «اختيار صنف» يربط البند بالمخزون والوحدة. الوصف المكتوب دون اختيار صنف بند حر غير مخزني.</p><datalist id="dl">${S.items.map(i => `<option value="${esc(i.name_ar)}">`).join('')}</datalist>
    <div class="row" style="margin-top:10px"><button id="add">+ بند</button><div class="num" id="tt" style="flex:2;text-align:end;font-weight:700"></div></div>
    <div class="row" style="margin-top:12px"><button class="p" id="issue">إصدار الفاتورة</button><button id="draft">حفظ كمسودة</button></div></div>`);
    const tb = $('#ln tbody');
    if(isPos){const sel=$('#pos-price-level');if(sel){const levels=await api('price-levels');const allowed=pricing?.allowed_price_levels||[];sel.innerHTML=levels.filter(l=>l.active&&(l.is_builtin||allowed.includes(l.code))).map(l=>`<option value="${l.code}">${esc(l.name_ar)}</option>`).join('');}}
    const addRow = () => { const tr = document.createElement('tr');
      tr.innerHTML = `<td><input list="dl" class="d" style="width:100%"><button type="button" data-sale-tracking hidden>دفعات أو تسلسلات</button></td><td><input class="q" type="number" value="1" min="0" step="any" style="width:80px"></td><td><input class="u" type="number" value="0" min="0" step="any" style="width:100px"></td><td><input class="v" type="number" value="15" style="width:70px"><select class="tc" aria-label="الفئة الضريبية"><option value="S">أساسية</option><option value="Z">صفرية</option><option value="E">معفاة</option><option value="O">خارج النطاق</option></select><input class="ec" placeholder="VATEX-SA-…" aria-label="رمز الإعفاء" hidden><input class="er" placeholder="سبب الإعفاء" aria-label="سبب الإعفاء" hidden></td><td class="num t">0.00</td><td><button class="d">×</button></td>`;
      $('[data-sale-tracking]',tr).onclick=guard(async()=>{const item=tr.trackingItem;if(!item)return;const factor=item.unit_factor_micro||item.units?.find(u=>u.id===item.item_unit_id)?.factor_micro||1000000;const {editTracking}=await import('./tracking-editor.js');const result=await editTracking({api,esc,mode:item.tracking_mode,itemId:item.id,posId:Number($('#pos').value),forSale:true,expectedQty:Number($('.q',tr).value)*factor/1000000,initial:JSON.parse(tr.dataset.tracking||'[]')});if(result!==null){tr.dataset.tracking=JSON.stringify(result);setTrackingItem(tr,item);$('.q',tr).dispatchEvent(new Event('input',{bubbles:true}));}});
      tr.oninput = e => { if (e.target.classList.contains('d')) { const it = S.items.find(i => i.name_ar === e.target.value); tr.dataset.itemId=it?String(it.id):'';tr.dataset.itemUnitId=it?.item_unit_id?String(it.item_unit_id):'';setTrackingItem(tr,it);if (it) { $('.u', tr).value = it.unit_price; $('.v', tr).value = it.vat_rate;$('.tc',tr).value=it.tax_category||'S';$('.ec',tr).value=it.exemption_code||'';$('.er',tr).value=it.exemption_reason||''; } }if(e.target.classList.contains('tc'))$('.v',tr).value=$('.tc',tr).value==='S'?15:0;$('.ec',tr).hidden=$('.tc',tr).value==='S';$('.er',tr).hidden=$('.tc',tr).value==='S';calc(); };
      if(!isPos){const pick=document.createElement('button');pick.type='button';pick.textContent='اختيار صنف';$('.d',tr).after(pick);pick.onclick=guard(async()=>{const {chooseItem}=await import('./choose-item.js'),item=await chooseItem({api,esc,units:true});if(!item)return;S.items=S.items.filter(i=>i.id!==item.id||i.item_unit_id!==item.item_unit_id);S.items.push(item);$('.d',tr).value=item.name_ar;tr.dataset.itemId=item.id;tr.dataset.itemUnitId=item.item_unit_id||'';setTrackingItem(tr,item);$('.u',tr).value=item.unit_price;$('.v',tr).value=item.vat_rate;$('.tc',tr).value=item.tax_category||'S';$('.ec',tr).value=item.exemption_code||'';$('.er',tr).value=item.exemption_reason||'';$('.ec',tr).hidden=$('.tc',tr).value==='S';$('.er',tr).hidden=$('.tc',tr).value==='S';calc();});$('.u',tr).parentElement.insertAdjacentHTML('beforeend','<label class="line-discount">خصم %<input class="disc" type="number" value="0" min="0" max="100" step="0.01" aria-label="نسبة خصم الوحدة"></label>');}
      if(isPos){
        for(const selector of ['.d','.u','.v','.ec','.er'])$(selector,tr).readOnly=true;
        $('.tc',tr).disabled=true;
        const priceCell=$('.u',tr).parentElement;
        const canManual=pricing.manual_price && tr.trackingItem?.item_kind==='service';
        if(canManual)priceCell.insertAdjacentHTML('beforeend','<label class="line-discount">سعر يدوي للخدمة<input class="pos-override" type="number" min="0" step="0.01" max="'+pricing.manual_price_cap+'"></label>');
        if(pricing.discount_limit>0)priceCell.insertAdjacentHTML('beforeend',`<label class="line-discount">خصم %<input class="disc" type="number" value="0" min="0" max="${pricing.discount_limit}" step="0.01"></label>`);
        if($('.pos-override',tr))$('.pos-override',tr).oninput=()=>updatePosPrice(tr);
      }
      $('button.d', tr).onclick = () => { tr.remove(); calc(); }; tb.append(tr); };
    const rows = () => $$('tr', tb).map(tr => ({ item_id:Number(tr.dataset.itemId)||null,item_unit_id:Number(tr.dataset.itemUnitId)||null, tracking:JSON.parse(tr.dataset.tracking||'[]'), description: $('.d', tr).value, qty: +$('.q', tr).value, unit_price: +$('.u', tr).value,discount_rate:Number($('.disc',tr)?.value||0), vat_rate:+$('.v',tr).value,tax_category:$('.tc',tr).value,exemption_code:$('.ec',tr).value,exemption_reason:$('.er',tr).value }));
    const calc=()=>{const lines=rows(),groups=new Map();let sub=0;$$('tr',tb).forEach((tr,index)=>{const line=lines[index],rate=Math.round(line.discount_rate*100),list=Math.round(line.unit_price*100),unit=list>=0&&Number.isSafeInteger(list)&&rate>=0&&rate<=10000?Number((BigInt(list)*BigInt(10000-rate)+5000n)/10000n):0,net=Math.round(line.qty*unit),vat=Math.round(net*line.vat_rate/100);sub+=net;const key=[line.tax_category,line.vat_rate,line.exemption_code].join('|');if(!groups.has(key))groups.set(key,{base:0,rate:line.vat_rate});groups.get(key).base+=net;$('.t',tr).textContent=money((net+vat)/100);});const vat=[...groups.values()].reduce((s,g)=>s+Math.round(g.base*g.rate/100),0);$('#tt').textContent='بعد خصم الوحدة: قبل الضريبة '+money(sub/100)+' + ضريبة '+money(vat/100)+' = '+money((sub+vat)/100);};
    $('#add').onclick = () => { addRow(); calc(); }; addRow(); calc();
    $('#pos-price-level')?.addEventListener('change',()=>{
      $$('tr',tb).forEach(updatePosPrice);
      calc();
    });
    const issueRequestId = newSaleRequestId();
    const save = draft => guard(async () => {
      if (isPos && Number($('#barcode-form')?.dataset.pending)) throw Error('انتظر اكتمال قراءة الباركود');
      if ($$('tr', tb).some(row => row.trackingItem?.unavailable)) throw Error('أزل البنود غير المتاحة من السلة قبل الإصدار');
      if(isPos&&$$('.disc,.pos-override',tb).some(input=>!input.reportValidity()))return;
      const lines = rows();
      if(isPos)$$('tr',tb).forEach((row,index)=>{
        lines[index].pos_discount=$('.disc',row)?.value||'0';
        lines[index].override_price=$('.pos-override',row)?.value||null;
        lines[index].scale_code=row.trackingItem?.scale_code;
        lines[index].scale_mode=row.trackingItem?.scale_mode;
      });
      if (!lines.length || lines.some(l => !l.description.trim() || !Number.isFinite(l.qty) || l.qty <= 0 || !Number.isFinite(l.unit_price) || l.unit_price < 0 || !Number.isFinite(l.vat_rate) || l.vat_rate < 0 || l.vat_rate > 100)) throw new Error('أكمل وصف كل بند والكمية والسعر ونسبة الضريبة');
      if ($('#pay').value === 'credit' && !$('#party').value) throw new Error('اختر العميل للفاتورة الآجلة');
      if (!draft && !(await reviewInvoice($('#tt').textContent, lines.length))) return;
      $('#issue').disabled = true; $('#draft').disabled = true;
      const dueDate=$('#due-date')?.value||undefined; const terms=Math.max(0,Number($('#payment-terms-days')?.value||0));
      let r; try { r = await api(isPos?'pos/sales':'invoices', { method: 'POST', body: { request_id:isPos?S.saleRequestId:draft?undefined:issueRequestId,price_level:isPos?$('#pos-price-level')?.value:undefined,invoice_kind:$('#invoice-kind').value||undefined,supply_date:$('#supply-date').value, due_date:dueDate, payment_terms_days:terms, lines, party_id: +$('#party').value || null, pos_id: +$('#pos').value, payment: $('#pay').value, draft } }); } catch(e) { $('#issue').disabled = false; $('#draft').disabled = false; throw e; }
      if (!draft && !invoiceIssued(r)) {
        $('#issue').disabled = false;
        msg(pendingInvoiceMessage(r));
        return;
      }
      if(isPos)await globalThis.AlmuhtarizStore?.remove(localScope(),'sale','drafts');
      if (!draft) openPrintWindow(`/api/invoices/${r.id}/html?profile=${location.hash.slice(1)==='pos'||S.state.user.role==='staff'?'pos':'accountant'}`); if(isPos){await pages.pos();msg('تم إصدار البيع وحفظه محليًا',true);}else location.hash='invoices'; });
    const syncDue=()=>{const d=$('#supply-date')?.value||S.state.today;const terms=Math.max(0,Number($('#payment-terms-days')?.value||0));if($('#due-date')&&!$('#due-date').dataset.manual){const dt=new Date(d+'T00:00:00Z');dt.setUTCDate(dt.getUTCDate()+terms);$('#due-date').value=dt.toISOString().slice(0,10);}};
    $('#supply-date')?.addEventListener('change',()=>{if($('#due-date'))$('#due-date').dataset.manual='';syncDue();});
    $('#payment-terms-days')?.addEventListener('input',()=>{if($('#due-date'))$('#due-date').dataset.manual='';syncDue();});
    $('#due-date')?.addEventListener('change',()=>{if($('#due-date'))$('#due-date').dataset.manual='1';});
    syncDue();
    $('#issue').onclick = save(false); $('#draft').onclick = save(true);
    if(!isPos){const {attachQuoteAction}=await import('./quotations.js');attachQuoteAction({api,rows,S,esc,onSaved:async()=>{location.hash='quotes';}});}
    if(isPos){$('#draft').hidden=true;$('#add').hidden=true;$('#invoice-kind').disabled=true;}
    return pricing;
  },
  async pos() {
    if(workspace!=='trade'&&S.state.user.role!=='staff'){shell('<div class="card"><h1>نقطة البيع التجارية</h1><p>اختر النشاط التجاري لفتح نقطة البيع وقراءة الباركود.</p><button id="open-trade" class="p">فتح القسم التجاري</button></div>');$('#open-trade').onclick=()=>{workspace='trade';localStorage.setItem('smartz.workspace',workspace);pages.pos();};return;}
    workspace='trade';S.saleRequestId=newSaleRequestId();const pricing=await pages.new();$('main h1').textContent='نقطة البيع التجارية';
    const catalog=document.createElement('section');catalog.className='card pos-catalog';
    catalog.innerHTML=`<div class="section-heading"><div><h3>امسح، أضف، أصدر</h3><p>قارئ باركود USB أو Bluetooth يعمل كلوحة مفاتيح وينهي القراءة بزر Enter.</p></div><span class="tag" id="local-storage-state">جارٍ تهيئة الذاكرة المحلية…</span></div>
    <form id="barcode-form" class="barcode-form"><label for="barcode-input">قراءة الباركود<input id="barcode-input" type="text" inputmode="text" autocomplete="off" spellcheck="false" placeholder="امسح الباركود أو اكتبه ثم اضغط Enter" dir="ltr" maxlength="80" disabled></label><button type="submit" class="p" disabled>إضافة الصنف</button><button type="button" id="clear-pos-cart" disabled>سلة جديدة</button></form>
    <div id="barcode-message" role="status" class="hint"></div><input id="pos-search" type="search" aria-label="البحث عن صنف" placeholder="ابحث بالاسم أو الكود أو الباركود" maxlength="100" disabled><div class="product-grid"></div>
    <div class="toolbar"><button type="button" id="pos-previous" disabled>السابق</button><span id="pos-results" role="status"></span><button type="button" id="pos-next" disabled>التالي</button></div>`;
    $('.content').insertBefore(catalog,$('.content .card'));
    const controls=document.createElement('section');controls.className='card row';controls.innerHTML='<button id="pos-shift-tools">فتح / إقفال الوردية</button><button id="pos-return-tools">مرتجع فاتورة</button>';catalog.before(controls);
    $('#pos-shift-tools').onclick=guard(async()=>{await (await import('./operations.js')).renderOperations('shifts',{api,shell,esc,money,S,dialog:$('#dlg')});});
    $('#pos-return-tools').onclick=guard(async()=>{await (await import('./operations.js')).renderPosReturn({api,esc,money,dialog:$('#dlg'),after:()=>pages.pos()});});

    const scanner=$('#barcode-input'), status=$('#barcode-message'), scope=localScope();
    const issue=$('#issue'), clear=$('#clear-pos-cart');
    let restoring=true;
    issue.disabled=true;
    const persist=()=>{
      if(restoring||!catalog.isConnected)return;
      const lines=$$('#ln tbody tr').filter(row=>row.dataset.itemId).map(row=>({
        item_id:Number(row.dataset.itemId),item_unit_id:Number(row.dataset.itemUnitId)||null,
        qty:Number($('.q',row).value),tracking:JSON.parse(row.dataset.tracking||'[]'),
        discount:$('.disc',row)?.value||'0',override:$('.pos-override',row)?.value||null,
        scale_code:row.trackingItem?.scale_code,scale_mode:row.trackingItem?.scale_mode,
      }));
      globalThis.AlmuhtarizStore?.put(scope,'sale',{request_id:S.saleRequestId,lines,price_level:$('#pos-price-level')?.value,pos_id:Number($('#pos').value),party_id:Number($('#party').value)||null,payment:$('#pay').value},'drafts');
    };
    const addItem=(item,quantity=item.scale_qty??1)=>{
      const rows=$$('#ln tbody tr');
      let row=item.scale_code?null:rows.find(row=>!row.trackingItem?.scale_code&&Number(row.dataset.itemId)===item.id&&(Number(row.dataset.itemUnitId)||null)===item.item_unit_id);
      if(row) quantity=Math.round((Number($('.q',row).value)+quantity)*1000000)/1000000;
      else {
        row=rows.find(row=>!row.dataset.itemId);
        if(!row){
          if(!restoring&&rows.length>=200)throw Error('الحد الأقصى 200 بند في السلة');
          $('#add').click();row=$$('#ln tbody tr').at(-1);
        }
      }
      row.dataset.itemId=String(item.id);row.dataset.itemUnitId=item.item_unit_id?String(item.item_unit_id):'';
      $('.d',row).value=item.name_ar;$('.q',row).value=quantity;$('.v',row).value=item.vat_rate;
      $('.q',row).readOnly=Boolean(item.scale_code);
      for(const input of $$('.disc,.pos-override',row))input.disabled=item.scale_mode==='price';
      $('.tc',row).value=item.tax_category||'S';$('.ec',row).value=item.exemption_code||'';$('.er',row).value=item.exemption_reason||'';
      setTrackingItem(row,item);updatePosPrice(row);$('.q',row).dispatchEvent(new Event('input',{bubbles:true}));
      return row;
    };
    $('#ln').addEventListener('input',persist);
    $('#ln').addEventListener('click',event=>{if(event.target.closest('button'))queueMicrotask(persist);});
    for(const id of ['party','pay','pos'])$('#'+id).addEventListener('change',persist);
    $('#pos-price-level')?.addEventListener('change',persist);
    clear.onclick=guard(async()=>{
      if(Number($('#barcode-form').dataset.pending))throw Error('انتظر اكتمال قراءة الباركود');
      const wasRestoring=restoring;
      restoring=true;
      clear.disabled=true;
      try {
        if(scope&&await globalThis.AlmuhtarizStore?.ready()){
          if(!await globalThis.AlmuhtarizStore.remove(scope,'sale','drafts'))throw Error('تعذر مسح السلة المحلية');
        }
        if(catalog.isConnected)await pages.pos();
      } finally {
        restoring=wasRestoring;
        clear.disabled=false;
      }
    });

    const ready=Boolean(await globalThis.AlmuhtarizStore?.ready());
    if(!catalog.isConnected)return;
    $('#local-storage-state').textContent=ready?'الذاكرة المحلية جاهزة':'الحفظ داخل المتصفح غير متاح';
    try {
      if(ready&&scope){
        void globalThis.AlmuhtarizStore.remove(scope,'catalog');
        const draft=await globalThis.AlmuhtarizStore.get(scope,'sale','drafts');
        const lines=(draft?.lines||[]).filter(line=>Number.isSafeInteger(line.item_id)&&line.item_id>0&&Number.isFinite(line.qty)&&line.qty>0&&line.qty<=1000000);
        if(lines.length){
          const key=line=>line.item_id+':'+(line.item_unit_id||0), found=new Map();
          for(let offset=0;offset<lines.length;offset+=200){
            const keys=lines.slice(offset,offset+200).map(key).join(',');
            const {rows}=await api('pos/catalog/selection?'+new URLSearchParams({keys}));
            for(const item of rows)found.set(item.id+':'+(item.item_unit_id||0),item);
          }
          if(!catalog.isConnected)return;
          if(typeof draft.request_id==='string')S.saleRequestId=draft.request_id;
          if(draft.price_level==='wholesale'&&pricing.wholesale)$('#pos-price-level').value='wholesale';
          let missing=0;
          for(const line of lines){
            const selected=found.get(key(line))||{id:line.item_id,item_unit_id:line.item_unit_id||null,name_ar:'بند غير متاح #'+line.item_id,unit_price:0,vat_rate:15,unavailable:true};
            const item=line.scale_code?{...selected,scale_code:line.scale_code,scale_mode:line.scale_mode}:selected;
            if(item.unavailable)missing++;
            const row=addItem(item,line.qty);
            if(item.scale_mode!=='price'){
              if($('.disc',row)&&Number(line.discount)<=pricing.discount_limit)$('.disc',row).value=line.discount||'0';
              if($('.pos-override',row))$('.pos-override',row).value=line.override??'';
            }
            updatePosPrice(row);
            $('.q',row).dispatchEvent(new Event('input',{bubbles:true}));
            if(Array.isArray(line.tracking)){row.dataset.tracking=JSON.stringify(line.tracking);setTrackingItem(row,item);}
          }
          if(S.pos.some(point=>point.id===draft.pos_id))$('#pos').value=draft.pos_id;
          if(S.parties.some(party=>party.id===draft.party_id))$('#party').value=draft.party_id;
          if(['cash','bank','credit'].includes(draft.payment))$('#pay').value=draft.payment;
          status.textContent=missing?'استُعيدت السلة. أزل البنود غير المتاحة قبل الإصدار.':'استُعيدت سلة غير مصدرة من هذا الجهاز.';
        }
      }
    } catch(error) {
      if(catalog.isConnected){clear.disabled=false;status.textContent='تعذرت استعادة السلة. أعد تحميل الصفحة للمحاولة مجددًا. '+error.message;}
      return;
    }
    if(!catalog.isConnected)return;
    restoring=false;
    clear.disabled=false;
    scanner.disabled=false;
    $('#barcode-form button[type=submit]').disabled=false;
    $('#pos-search').disabled=false;
    issue.disabled=!S.pos.length;
    if(!S.pos.length)msg('لم تُعيّن لك نقطة بيع مفعلة. راجع مالك المنشأة.');
    scanner.focus();
    const {mountPosCatalog}=await import('./pos-catalog.js');
    if(catalog.isConnected)await mountPosCatalog({root:catalog,api,esc,money,addItem,pricing});
  },
  async parties() {
    const rows=await api('parties');let editing=null;
    shell('<h1>العملاء والموردون</h1><div class="card"><div id="party-fields"></div><button class="p" id="save-party">حفظ العميل</button><button id="new-party">عميل جديد</button></div><div class="card"><table><thead><tr><th>الاسم</th><th>النوع</th><th>الرقم الضريبي</th><th></th></tr></thead><tbody>'+rows.map(p=>'<tr><td>'+esc(p.name_ar)+'</td><td>'+(p.entity_type==='business'?'منشأة':'فرد')+'</td><td>'+esc(p.vat_number||'')+'</td><td><button data-edit-party="'+p.id+'">تعديل</button></td></tr>').join('')+'</tbody></table></div>');
    const form=p=>{$('#party-fields').innerHTML='<div class="row">'+fld('name_ar','اسم العميل أو المورد',p.name_ar||'')+fld('entity_type','الصفة',p.entity_type||'individual','select',[['individual','فرد'],['business','منشأة']])+fld('kind','التعامل',p.kind||'customer','select',[['customer','عميل'],['supplier','مورد'],['both','عميل ومورد']])+'</div><div class="row">'+fld('vat_number','الرقم الضريبي إن كان مسجلًا',p.vat_number||'')+fld('phone','الهاتف',p.phone||'')+'</div><details '+(p.entity_type==='business'?'open':'')+'><summary>بيانات الفاتورة الضريبية والعنوان الوطني</summary><p class="hint">تُطلب للفاتورة الضريبية. إن لم يكن العميل مسجلًا ضريبيًا أدخل معرفه الآخر ونوعه.</p><div class="row">'+fld('id_scheme','نوع المعرف الآخر',p.id_scheme||'','select',[['','بدون'],['CRN','سجل تجاري'],['NAT','هوية وطنية'],['IQA','إقامة'],['PAS','جواز سفر'],['700','رقم موحد'],['OTH','آخر']])+fld('id_number','رقم المعرف الآخر',p.id_number||'')+'</div>'+fld('street','الشارع',p.street||'')+'<div class="row">'+fld('building_number','رقم المبنى',p.building_number||'')+fld('district','الحي',p.district||'')+'</div><div class="row">'+fld('city','المدينة',p.city||'')+fld('postal_code','الرمز البريدي',p.postal_code||'')+'</div>'+fld('country_code','الدولة',p.country_code||'SA','select',[['SA','السعودية']])+'</details>';};form({});
    $$('[data-edit-party]').forEach(b=>b.onclick=()=>{editing=Number(b.dataset.editParty);form(rows.find(p=>p.id===editing));});$('#new-party').onclick=()=>{editing=null;form({});};
    $('#save-party').onclick=guard(async()=>{await api('parties'+(editing?'/'+editing:''),{method:editing?'PUT':'POST',body:collect($('#party-fields'))});await pages.parties();msg('تم حفظ بيانات العميل',true);});
  },
  async items() { const {renderItems}=await import('./items.js');await renderItems({api,shell,esc,guard,msg,owner:S.state.user.role==='owner'}); },
  async compliance(){const {renderCompliance}=await import('./compliance.js');await renderCompliance({api,shell,esc});},
  async reports() {
    const tb = await api('reports/trial-balance'), t = S.state.today, m = t.slice(0, 8) + '01';
    shell(`<h1>التقارير</h1><p><a class="button p" href="#financial">التقارير المالية وتقييم المخزون ←</a></p><div class="card"><h3>إقرار ضريبة القيمة المضافة (مساعد للإعداد)</h3><div class="row"><label>من<input id="f" type="date" value="${m}"></label><label>إلى<input id="t" type="date" value="${t}"></label><button class="p" id="go">عرض</button></div><div id="vr"></div></div>
    <div class="card"><h3>ميزان المراجعة ${tb.balanced ? '<span class="tag">متوازن</span>' : '<span class="tag" style="background:#fee4e2">غير متوازن!</span>'}</h3><table><thead><tr><th>الحساب</th><th>مدين</th><th>دائن</th></tr></thead><tbody>
    ${tb.rows.map(r => `<tr><td>${r.code} ${esc(r.name)}</td><td class="num">${money(r.debit)}</td><td class="num">${money(r.credit)}</td></tr>`).join('')}
    <tr><th>الإجمالي</th><th class="num">${money(tb.total_debit)}</th><th class="num">${money(tb.total_credit)}</th></tr></tbody></table></div>`);
    $('#go').onclick = guard(async () => { const r = await api(`reports/vat?from=${$('#f').value}&to=${$('#t').value}`);
      $('#vr').innerHTML = `<table><thead><tr><th>النسبة</th><th>قيمة المبيعات</th><th>الضريبة</th></tr></thead><tbody>${r.sales_by_rate.map(x => `<tr><td>${x.rate}%</td><td class="num">${money(x.base)}</td><td class="num">${money(x.vat)}</td></tr>`).join('')}</tbody></table>
      <p>ضريبة المخرجات: <b class="num">${money(r.output_vat)}</b> · ضريبة المدخلات: <b class="num">${money(r.input_vat)}</b> · <b>الصافي المستحق: <span class="num">${money(r.net_due)}</span></b></p>
      <small>الأرقام مأخوذة من الدفاتر، وتُراجع مع المحاسب وتُطابَق مع نموذج الإقرار في بوابة الهيئة قبل التقديم.</small>`; });
  },
  async print() { sessionStorage.tab='invoice'; await pages.settings(); },
  async settings() {
    const owner = S.state.user.role === 'owner';
    const diagnosticsAvailable = owner && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
    const T = [['ui', 'الواجهة'], ['invoice', 'طباعة الفواتير'], ['company', 'الشركة'], ['pos', 'نقاط البيع'], ['users', 'المستخدمون'], ['sys', 'النسخ والترخيص']];
    if (diagnosticsAvailable) T.push(['certificate-diagnostics', 'تشخيص شهادة الإنتاج']);
    const tab = T.some(([key]) => key === sessionStorage.tab) ? sessionStorage.tab : 'ui';
    shell(`<h1>الإعدادات</h1>${owner ? '' : '<div class="msg">للمالك فقط</div>'}<div class="tabs">${T.map(([k, t]) => `<button class="${k === tab ? 'on' : ''}" data-t="${k}">${t}</button>`).join('')}</div><div id="tab"></div>`);
    $$('[data-t]').forEach(b => b.onclick = () => { sessionStorage.tab = b.dataset.t; pages.settings(); });
    if (tab === 'certificate-diagnostics' && diagnosticsAvailable) {
      const container = $('#tab');
      const { renderCertificateDiagnostics } = await import('./certificate-diagnostics.js');
      if (container.isConnected) renderCertificateDiagnostics(container, api);
    } else if (owner) await tabs[tab]();
  }
};

// ---------- حقول الإعدادات ----------
const fld = (k, label, v, type = 'text', opts) => type === 'select' ? `<label>${label}<select data-k="${k}">${opts.map(([a, b]) => `<option value="${a}" ${String(v) === String(a) ? 'selected' : ''}>${b}</option>`).join('')}</select></label>`
  : type === 'checkbox' ? `<label class="ck"><input type="checkbox" data-k="${k}" ${v ? 'checked' : ''}> ${label}</label>`
  : type === 'textarea' ? `<label>${label}<textarea data-k="${k}" rows="3">${esc(v)}</textarea></label>`
  : `<label>${label}<input data-k="${k}" type="${type}" value="${esc(v)}"></label>`;
const collect = root => Object.fromEntries($$('[data-k]', root).map(e => [e.dataset.k, e.type === 'checkbox' ? e.checked : e.type === 'number' || e.type === 'range' ? +e.value : e.value]));
const saveBtn = '<button class="p" id="save">حفظ</button>';


function companyFormMarkup(c) {
 return '<div class="company-form-grid"><div>'+fld('name_ar','اسم المنشأة',c.name_ar)+fld('name_en','الاسم بالإنجليزية',c.name_en)+'<div class="row">'+fld('vat_number','الرقم الضريبي',c.vat_number)+fld('cr_number','رقم السجل التجاري',c.cr_number)+'</div>'+fld('address','معلومات عنوان إضافية للطباعة',c.address)+'<h4>العنوان الوطني</h4>'+fld('street','الشارع',c.street)+'<div class="row">'+fld('building_number','رقم المبنى · 4 أرقام',c.building_number)+fld('district','الحي',c.district)+'</div><div class="row">'+fld('city','المدينة',c.city)+fld('postal_code','الرمز البريدي · 5 أرقام',c.postal_code)+'</div>'+fld('country_code','الدولة',c.country_code||'SA','select',[['SA','السعودية']])+'<div class="row">'+fld('seller_id_scheme','نوع معرف المنشأة',c.seller_id_scheme||'CRN','select',[['CRN','السجل التجاري'],['MOM','رخصة البلدية'],['MLS','رخصة الموارد البشرية'],['700','الرقم الموحد'],['SAG','رخصة الاستثمار'],['OTH','معرف آخر']])+fld('seller_id','قيمة المعرف · اتركه فارغًا لاستخدام السجل التجاري',c.seller_id)+'</div>'+'<div class="row">'+fld('phone','الهاتف',c.phone)+fld('email','البريد الإلكتروني',c.email)+'</div>'+'</div><div class="company-logo-panel"><img id="company-logo-preview" alt="معاينة شعار العميل" '+(c.logo?'src="'+esc(c.logo)+'"':'hidden')+'><label>شعار منشأة العميل<input id="company-logo-file" type="file" accept="image/png,image/jpeg,image/svg+xml,image/webp"></label><p class="hint">PNG أو JPG أو SVG أو WebP · حتى 1 ميجابايت</p><button id="remove-company-logo" type="button">إزالة الشعار</button></div></div><button class="p" id="save-company">حفظ بيانات المنشأة والشعار</button>';
}
function bindCompanyForm(c,onChange=()=>{}) {
 const form=$('#company-form');form.innerHTML=companyFormMarkup(c);let logo=c.logo||'';
 const value=()=>({...collect(form),logo});form.oninput=()=>onChange(value());
 const showLogo=()=>{const img=$('#company-logo-preview',form);img.hidden=!logo;if(logo)img.src=logo;else img.removeAttribute('src');onChange(value());};
 $('#company-logo-file',form).onchange=e=>{const file=e.target.files[0];if(!file)return;if(file.size>1000000)return msg('حجم الشعار أكبر من 1 ميجابايت');if(!['image/png','image/jpeg','image/svg+xml','image/webp'].includes(file.type))return msg('اختر ملف صورة مدعومًا');const reader=new FileReader();reader.onload=()=>{logo=reader.result;showLogo();};reader.readAsDataURL(file);};
 $('#remove-company-logo',form).onclick=()=>{logo='';$('#company-logo-file',form).value='';showLogo();};
 $('#save-company',form).onclick=guard(async()=>{const saved=await api('settings/company',{method:'PUT',body:value()});S.state.activity=saved.activity;if(visibleWorkspace(saved.activity)){workspace=saved.activity;localStorage.setItem('smartz.workspace',workspace);}onChange(saved);msg('تم حفظ بيانات المنشأة وشعارها للقالبين',true);});
}

const tabs = {
  async ui() {
    const u = await api('settings/ui'); S.ui = u;
    $('#tab').innerHTML = `<div class="card">${fld('theme', 'المظهر', u.theme, 'select', [['auto', 'تلقائي'], ['light', 'فاتح'], ['dark', 'داكن']])}
    <div class="row">${fld('accent', 'اللون الأساسي', u.accent, 'color')}${fld('fontScale', 'حجم الخط', u.fontScale, 'number')}${fld('radius', 'استدارة الزوايا', u.radius, 'number')}</div>
    <div class="row">${fld('density', 'الكثافة', u.density, 'select', [['comfortable', 'مريحة'], ['compact', 'مضغوطة']])}${fld('sidebar', 'مكان القائمة', u.sidebar, 'select', [['right', 'يمين'], ['left', 'يسار']])}
    ${fld('font', 'نوع الخط', u.font, 'select', [['system', 'عادي'], ['serif', 'نسخ'], ['mono', 'أحادي']])}</div>
    <div class="row">${fld('calendar', 'التقويم', u.calendar, 'select', [['gregorian', 'ميلادي'], ['hijri', 'هجري']])}${fld('digits', 'الأرقام', u.digits, 'select', [['latn', '123'], ['arab', '١٢٣']])}</div>${saveBtn}</div>`;
    $('#tab').oninput = () => { S.ui = { ...S.ui, ...collect($('#tab')) }; applyUI(); };
    $('#save').onclick = guard(async () => { S.ui = await api('settings/ui', { method: 'PUT', body: collect($('#tab')) }); applyUI(); msg('تم الحفظ', true); });
  },
  async invoice() {
    const profile=sessionStorage.printProfile==='pos'?'pos':'accountant', key=profile==='pos'?'invoice_pos':'invoice';
    const [s,c]=await Promise.all([api('settings/'+key),api('settings/company')]);

    // Default values for paper size presets
    const paperPresets = {
      A4: {paper:'A4',fontSize:13,marginTop:8,marginBottom:8,marginLeft:8,marginRight:8,showItemNo:true,showUnitPrice:true,showVatCol:true,logoPosition:'right',logoSize:90,qrSize:110,logoOffsetX:0,logoOffsetY:0,logoHeaderGap:8,headerPosition:'right',headerAlign:'right',headerOffsetX:0,headerOffsetY:0,headerCompanyNameSize:18,headerCompanyNameWeight:'700',headerDetailsSize:10,headerLineSpacing:1.6,headerTitleGap:10,qrOffsetX:0,qrOffsetY:0,totalsAlign:'left',totalsFontSize:11,totalsHighlight:true,totalsLineSpacing:1.2,totalsTableGap:10,footerAlign:'center',footerFontSize:9,footerFontWeight:'400',footerLineSpacing:1.5,footerOffsetX:0,footerOffsetY:0,colWidthNo:5,colWidthDesc:35,colWidthQty:12,colWidthUnitPrice:15,colWidthVat:10,colWidthTotal:23,headerFontSize:10,bodyFontSize:10,rowHeight:28,borderWidth:1,titleOffsetX:0,titleOffsetY:0,titleMarginTop:6,titleMarginBottom:6,fontWeight:'700'},
      A5: {paper:'A5',fontSize:12,marginTop:8,marginBottom:8,marginLeft:8,marginRight:8,showItemNo:true,showUnitPrice:true,showVatCol:true,logoPosition:'right',logoSize:80,qrSize:100,logoOffsetX:0,logoOffsetY:0,logoHeaderGap:8,headerPosition:'right',headerAlign:'right',headerOffsetX:0,headerOffsetY:0,headerCompanyNameSize:16,headerCompanyNameWeight:'700',headerDetailsSize:9,headerLineSpacing:1.5,headerTitleGap:8,qrOffsetX:0,qrOffsetY:0,totalsAlign:'left',totalsFontSize:10,totalsHighlight:true,totalsLineSpacing:1.2,totalsTableGap:8,footerAlign:'center',footerFontSize:9,footerFontWeight:'400',footerLineSpacing:1.5,footerOffsetX:0,footerOffsetY:0,colWidthNo:5,colWidthDesc:35,colWidthQty:12,colWidthUnitPrice:15,colWidthVat:10,colWidthTotal:23,headerFontSize:9,bodyFontSize:9,rowHeight:26,borderWidth:1,titleOffsetX:0,titleOffsetY:0,titleMarginTop:6,titleMarginBottom:6,fontWeight:'700'},
      '80mm': {paper:'80mm',fontSize:11,marginTop:3,marginBottom:3,marginLeft:3,marginRight:3,showItemNo:false,showUnitPrice:false,showVatCol:false,logoPosition:'center',logoSize:60,qrSize:100,logoOffsetX:0,logoOffsetY:0,logoHeaderGap:6,headerPosition:'center',headerAlign:'center',headerOffsetX:0,headerOffsetY:0,headerCompanyNameSize:14,headerCompanyNameWeight:'700',headerDetailsSize:9,headerLineSpacing:1.4,headerTitleGap:6,qrOffsetX:0,qrOffsetY:0,totalsAlign:'left',totalsFontSize:10,totalsHighlight:true,totalsLineSpacing:1.1,totalsTableGap:6,footerAlign:'center',footerFontSize:8,footerFontWeight:'400',footerLineSpacing:1.4,footerOffsetX:0,footerOffsetY:0,colWidthNo:5,colWidthDesc:40,colWidthQty:15,colWidthUnitPrice:15,colWidthVat:0,colWidthTotal:25,headerFontSize:9,bodyFontSize:9,rowHeight:22,borderWidth:1,titleOffsetX:0,titleOffsetY:0,titleMarginTop:6,titleMarginBottom:6,fontWeight:'700'}
    };

    const makeSlider = (key, label, value, min, max, step, unit='', suffix='') => {
      return `<label class="slider-field">${label}<div class="slider-row"><input type="range" data-slider="${key}" min="${min}" max="${max}" step="${step}" value="${esc(value)}"><input type="number" data-k="${key}" min="${min}" max="${max}" step="${step}" value="${esc(value)}" style="width:80px">${unit?`<span class="unit">${unit}</span>`:''}</div></label>`;
    };

    const makeSelect = (key, label, value, options) => `<label>${label}<select data-k="${key}">${options.map(([v,t])=>`<option value="${v}" ${String(value)===String(v)?'selected':''}>${t}</option>`).join('')}</select></label>`;

    const makeCheckbox = (key, label, value) => `<label class="ck"><input type="checkbox" data-k="${key}" ${value?'checked':''}> ${label}</label>`;

    const makeTextarea = (key, label, value) => `<label>${label}<textarea data-k="${key}" rows="3">${esc(value)}</textarea></label>`;

    const section = (title, id, content) => `
      <details class="print-section" id="${id}" open>
        <summary class="section-summary">
          <span>${title}</span>
          <div class="section-actions">
            <button type="button" class="reset-section" data-section="${id}" title="استعادة إعدادات هذا القسم">↺</button>
          </div>
        </summary>
        <div class="section-content">${content}</div>
      </details>`;

    // 1. الورق والهوامش
    const paperSection = section('الورق والهوامش', 'section-paper', `
      <label>مقاس الورق</label>
      <div class="paper-presets">
        <button type="button" data-paper="A4">A4 <small>مستند كامل</small></button>
        <button type="button" data-paper="A5">A5 <small>مستند مختصر</small></button>
        <button type="button" data-paper="80mm">80 mm <small>إيصال حراري</small></button>
      </div>
      ${makeSelect('paper','القياس المختار',s.paper,[['A4','A4 · 210 × 297 مم'],['A5','A5 · 148 × 210 مم'],['80mm','حراري · عرض 80 مم']])}
      <div class="row">
        ${makeSlider('fontSize','حجم الخط الأساسي (نقطة)',s.fontSize,8,24,0.5,'نقطة')}
        ${fld('accent','لون الطباعة',s.accent,'color')}
      </div>
      <h4>هوامش الورق (مم)</h4>
      <div class="row">${makeSlider('marginTop','أعلى',s.marginTop,0,25,0.5,'مم')}${makeSlider('marginBottom','أسفل',s.marginBottom,0,25,0.5,'مم')}</div>
      <div class="row">${makeSlider('marginRight','يمين',s.marginRight,0,25,0.5,'مم')}${makeSlider('marginLeft','يسار',s.marginLeft,0,25,0.5,'مم')}</div>
    `);

    // 2. الشعار
    const logoSection = section('الشعار', 'section-logo', `
      ${makeSelect('logoPosition','موقع الشعار',s.logoPosition,[['right','يمين'],['center','وسط'],['left','يسار']])}
      ${makeSlider('logoSize','حجم الشعار (بكسل)',s.logoSize,30,180,1,'بكسل')}
      <div class="row">${makeSlider('logoOffsetX','إزاحة أفقية',s.logoOffsetX,-50,50,1,'مم')}${makeSlider('logoOffsetY','إزاحة عمودية',s.logoOffsetY,-50,50,1,'مم')}</div>
      ${makeSlider('logoHeaderGap','المسافة بين الشعار والترويسة',s.logoHeaderGap,0,30,1,'مم')}
    `);

    // 3. ترويسة المنشأة
    const headerSection = section('ترويسة المنشأة', 'section-header', `
      ${makeSelect('headerPosition','موقع الترويسة',s.headerPosition,[['right','يمين'],['center','وسط'],['left','يسار']])}
      ${makeSelect('headerAlign','محاذاة نص الترويسة',s.headerAlign,[['right','يمين'],['center','وسط'],['left','يسار']])}
      <div class="row">${makeSlider('headerOffsetX','إزاحة أفقية',s.headerOffsetX,-50,50,1,'مم')}${makeSlider('headerOffsetY','إزاحة عمودية',s.headerOffsetY,-50,50,1,'مم')}</div>
      <div class="row">${makeSlider('headerCompanyNameSize','حجم خط اسم المنشأة',s.headerCompanyNameSize,8,28,0.5,'نقطة')}${makeSelect('headerCompanyNameWeight','سماكة خط اسم المنشأة',s.headerCompanyNameWeight,[['400','عادي'],['500','متوسط'],['600','شبه سميك'],['700','سميك']])}</div>
      ${makeSlider('headerDetailsSize','حجم خط بيانات المنشأة',s.headerDetailsSize,7,16,0.5,'نقطة')}
      ${makeSlider('headerLineSpacing','المسافة بين الأسطر',s.headerLineSpacing,1,2.4,0.1)}
      ${makeSlider('headerTitleGap','المسافة بين الترويسة وعنوان الفاتورة',s.headerTitleGap,0,30,1,'مم')}
    `);

    // 4. عنوان الفاتورة
    const titleSection = section('عنوان الفاتورة', 'section-title', `
      ${makeSelect('headerAlign','محاذاة العنوان',s.headerAlign,[['right','يمين'],['center','وسط'],['left','يسار']])}
      ${makeSlider('fontSize','حجم الخط',s.fontSize,8,24,0.5,'نقطة')}
      ${makeSelect('fontWeight','سماكة الخط',s.fontWeight || '700',[['400','عادي'],['500','متوسط'],['600','شبه سميك'],['700','سميك']])}
      <div class="row">${makeSlider('titleOffsetX','إزاحة أفقية',s.titleOffsetX || 0,-50,50,1,'مم')}${makeSlider('titleOffsetY','إزاحة عمودية',s.titleOffsetY || 0,-50,50,1,'مم')}</div>
      <div class="row">${makeSlider('titleMarginTop','المسافة قبل العنوان',s.titleMarginTop ?? 6,0,30,1,'مم')}${makeSlider('titleMarginBottom','المسافة بعد العنوان',s.titleMarginBottom ?? 6,0,30,1,'مم')}</div>
      ${makeTextarea('title','عنوان الفاتورة (القياسية)',s.title)}
      ${makeTextarea('creditTitle','عنوان إشعار الدائن',s.creditTitle)}
    `);

    // 5. جدول الأصناف
    const tableSection = section('جدول الأصناف', 'section-table', `
      <h4>عرض الأعمدة (%)</h4>
      <div class="row">${makeSlider('colWidthNo','#',s.colWidthNo,3,15,1,'%')}${makeSlider('colWidthDesc','الوصف',s.colWidthDesc,20,50,1,'%')}</div>
      <div class="row">${makeSlider('colWidthQty','الكمية',s.colWidthQty,8,20,1,'%')}${makeSlider('colWidthUnitPrice','سعر الوحدة',s.colWidthUnitPrice,10,25,1,'%')}</div>
      <div class="row">${makeSlider('colWidthVat','الضريبة %',s.colWidthVat,0,15,1,'%')}${makeSlider('colWidthTotal','الإجمالي',s.colWidthTotal,15,30,1,'%')}</div>
      <div class="row">
        ${makeSlider('headerFontSize','حجم خط العناوين',s.headerFontSize,7,14,0.5,'نقطة')}
        ${makeSlider('bodyFontSize','حجم خط المحتوى',s.bodyFontSize,7,14,0.5,'نقطة')}
      </div>
      <div class="row">${makeSlider('rowHeight','ارتفاع الصف',s.rowHeight,16,40,1,'بكسل')}${makeSlider('borderWidth','سماكة الحدود',s.borderWidth,0,3,0.5,'بكسل')}</div>
      <div class="row">${makeSlider('cellPadding','التباعد الداخلي',s.cellPadding,2,12,1,'بكسل')}${makeSlider('lineSpacing','تباعد الأسطر',s.lineSpacing,1,2.4,0.1)}</div>
      <div class="row">
        ${makeCheckbox('showItemNo','إظهار رقم البند',s.showItemNo)}
        ${makeCheckbox('showUnitPrice','إظهار سعر الوحدة',s.showUnitPrice)}
      </div>
      <div class="row">
        ${makeCheckbox('showVatCol','إظهار عمود الضريبة',s.showVatCol)}
        ${makeCheckbox('showPayment','إظهار طريقة الدفع',s.showPayment)}
      </div>
    `);

    // 6. الإجماليات
    const totalsSection = section('الإجماليات', 'section-totals', `
      ${makeSelect('totalsAlign','محاذاة مجموعة الإجماليات',s.totalsAlign,[['left','يسار'],['center','وسط'],['right','يمين']])}
      ${makeSlider('totalsFontSize','حجم خط الإجماليات',s.totalsFontSize,8,16,0.5,'نقطة')}
      ${makeCheckbox('totalsHighlight','إبراز الإجمالي النهائي',s.totalsHighlight)}
      ${makeSlider('totalsLineSpacing','التباعد بين الأسطر',s.totalsLineSpacing,1,2,0.1)}
      ${makeSlider('totalsTableGap','المسافة بين الجدول والإجماليات',s.totalsTableGap,0,30,1,'مم')}
    `);

    // 7. الكيوار QR
    const qrSection = section('الكيوار QR', 'section-qr', `
      ${makeSelect('qrPosition','موقع الكيوار',s.qrPosition,[['bottom-right','أسفل يمين'],['bottom-center','أسفل وسط'],['bottom-left','أسفل يسار']])}
      ${makeSlider('qrSize','حجم الكيوار (بكسل)',s.qrSize,80,180,1,'بكسل')}
      <div class="row">${makeSlider('qrOffsetX','إزاحة أفقية',s.qrOffsetX,-50,50,1,'مم')}${makeSlider('qrOffsetY','إزاحة عمودية',s.qrOffsetY,-50,50,1,'مم')}</div>
      <p class="hint">يتم المحافظة على المساحة البيضاء المحيطة بالكيوار ومنع تداخله مع الإجماليات أو التذييل.</p>
    `);

    // 8. التذييل
    const footerSection = section('التذييل والهوامش', 'section-footer', `
      ${makeSelect('footerAlign','محاذاة نص التذييل',s.footerAlign,[['left','يسار'],['center','وسط'],['right','يمين']])}
      ${makeSlider('footerFontSize','حجم الخط',s.footerFontSize,7,14,0.5,'نقطة')}
      ${makeSelect('footerFontWeight','سماكة الخط',s.footerFontWeight,[['400','عادي'],['500','متوسط'],['600','شبه سميك'],['700','سميك']])}
      ${makeSlider('footerLineSpacing','التباعد بين الأسطر',s.footerLineSpacing,1,2,0.1)}
      <div class="row">${makeSlider('footerOffsetX','إزاحة أفقية',s.footerOffsetX,-50,50,1,'مم')}${makeSlider('footerOffsetY','إزاحة عمودية',s.footerOffsetY,-50,50,1,'مم')}</div>
      ${makeTextarea('footerText','نص التذييل',s.footerText)}
      ${makeTextarea('terms','الشروط والأحكام',s.terms)}
      ${makeTextarea('watermark','العلامة المائية',s.watermark)}
      ${makeCheckbox('showSignature','إظهار سطر التوقيع',s.showSignature)}
    `);

    $('#tab').innerHTML = `
      <div class="print-intro">
        <div><span class="eyebrow">مركز الطباعة</span><h2>فاتورتك، على مقاس عملك</h2><p>قالبان مستقلان وبيانات منشأة واحدة. تعديل أحد القالبين لا يغيّر الآخر.</p></div>
        <div class="profile-switch">
          <button data-print-profile="accountant" class="${profile==='accountant'?'on':''}">▤ طباعة المحاسب</button>
          <button data-print-profile="pos" class="${profile==='pos'?'on':''}">▣ إيصال نقطة البيع</button>
        </div>
      </div>
      <details class="card identity-panel">
        <summary>بيانات المنشأة وشعار العميل <small>مشتركة بين القالبين</small></summary>
        <div id="company-form"></div>
      </details>
      <div class="split print-split">
        <section class="card print-controls" id="f">
          <div class="section-heading"><div><h3>${profile==='pos'?'قالب نقطة البيع':'قالب المحاسب'}</h3><p>يحفظ هذا القالب بشكل مستقل</p></div><span class="status issued">${profile==='pos'?'POS':'ACCOUNTING'}</span></div>
          ${paperSection}${logoSection}${headerSection}${titleSection}${tableSection}${totalsSection}${qrSection}${footerSection}
          <button class="p" id="save">حفظ القالب</button>
          <button id="reset-print" class="d" style="margin-right:8px">إلغاء التغييرات</button>
        </section>
        <aside class="print-preview">
          <div class="section-heading"><span id="preview-state">جاري تحميل المعاينة…</span></div>
          <iframe class="pv" id="pv" sandbox="allow-scripts allow-same-origin"></iframe>
        </aside>
      </div>
    `;

    let dirty=false,timer,version=0,companyDraft={...c};const form=$('#f'),frame=$('#pv'),previewState=$('#preview-state');

    const preview=()=>{clearTimeout(timer);const current=++version;timer=setTimeout(async()=>{try {const r=await fetch('/api/invoice-preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({profile,settings:collect(form),company:companyDraft})});const text=await r.text();if(current!==version||!frame.isConnected)return;if(!r.ok)throw new Error(JSON.parse(text).error||'تعذر عرض المعاينة');frame.srcdoc=text;previewState.textContent='معاينة '+(profile==='pos'?'نقطة البيع':'المحاسب');}catch(e){if(current===version){previewState.textContent=e.message;}}},180);};

    bindCompanyForm(c,data=>{companyDraft=data;preview();});

    // Paper preset buttons
    $$('[data-paper]').forEach(b=>b.onclick=()=>{
      const paper=b.dataset.paper;
      const values=paperPresets[paper];
      Object.entries(values).forEach(([k,v])=>{
        const el=$('[data-k="'+k+'"]',form);
        if(el){if(el.type==='checkbox')el.checked=v;else if(el.tagName==='SELECT')el.value=v;else el.value=v;}
        const slider=$('[data-slider="'+k+'"]',form);
        if(slider)slider.value=v;
      });
      dirty=true;preview();
    });

    // Set min/max/step for all number/range inputs
    const limits={
      fontSize:[8,24,.5],logoSize:[30,180,1],logoOffsetX:[-50,50,1],logoOffsetY:[-50,50,1],logoHeaderGap:[0,30,1],
      headerOffsetX:[-50,50,1],headerOffsetY:[-50,50,1],headerCompanyNameSize:[8,28,.5],headerDetailsSize:[7,16,.5],headerLineSpacing:[1,2.4,.1],headerTitleGap:[0,30,1],
      marginTop:[0,25,.5],marginBottom:[0,25,.5],marginLeft:[0,25,.5],marginRight:[0,25,.5],
      qrSize:[80,180,1],qrOffsetX:[-50,50,1],qrOffsetY:[-50,50,1],
      lineSpacing:[1,2.4,.1],cellPadding:[2,12,1],
      colWidthNo:[3,15,1],colWidthDesc:[20,50,1],colWidthQty:[8,20,1],colWidthUnitPrice:[10,25,1],colWidthVat:[0,15,1],colWidthTotal:[15,30,1],
      headerFontSize:[7,14,.5],bodyFontSize:[7,14,.5],rowHeight:[16,40,1],borderWidth:[0,3,.5],
      totalsFontSize:[8,16,.5],totalsLineSpacing:[1,2,.1],totalsTableGap:[0,30,1],
      footerFontSize:[7,14,.5],footerLineSpacing:[1,2,.1],footerOffsetX:[-50,50,1],footerOffsetY:[-50,50,1],
      titleOffsetX:[-50,50,1],titleOffsetY:[-50,50,1],titleMarginTop:[0,30,1],titleMarginBottom:[0,30,1]
    };
    Object.entries(limits).forEach(([k,v])=>{
      $$('[data-k="'+k+'"]',form).forEach(el=>{
        if(el.tagName==='INPUT' && (el.type==='number' || el.type==='range')){el.min=v[0];el.max=v[1];el.step=v[2];}
      });
    });

    // Sync range and number inputs
    form.addEventListener('input', e => {
      if(e.target.type === 'range'){
        const num = form.querySelector('input[type="number"][data-k="'+e.target.dataset.slider+'"]');
        if(num) num.value = e.target.value;
      }else if(e.target.type === 'number' && e.target.dataset.k){
        const range = form.querySelector('input[type="range"][data-slider="'+e.target.dataset.k+'"]');
        if(range) range.value = e.target.value;
      }
      dirty=true;preview();
    });

    // Section reset buttons
    $$('.reset-section', form).forEach(btn=>{
      btn.onclick = () => {
        const sectionId = btn.dataset.section;
        const preset = paperPresets[$('[data-k="paper"]',form).value];
        const sectionEl = $('#'+sectionId, form);
        const keys = Object.keys(preset);
        $$('[data-k]', sectionEl).forEach(el=>{
          const k = el.dataset.k;
          if(keys.includes(k)){
            const v = preset[k];
            if(el.type==='checkbox')el.checked=v;
            else if(el.tagName==='SELECT')el.value=v;
            else el.value=v;
            // sync range
            const range = sectionEl.querySelector('input[type="range"][data-slider="'+k+'"]');
            const num = sectionEl.querySelector('input[type="number"][data-k="'+k+'"]');
            if(range) range.value=v;
            if(num) num.value=v;
          }
        });
        dirty=true;preview();
      };
    });

    // Reset all to defaults
    $('#reset-print').onclick=()=>tabs.invoice();

    // Profile switch
    $$('[data-print-profile]').forEach(b=>b.onclick=()=>{if(b.dataset.printProfile===profile)return;if(dirty)return msg('احفظ القالب أو اضغط إلغاء التغييرات قبل الانتقال للقالب الآخر');sessionStorage.printProfile=b.dataset.printProfile;tabs.invoice();});

    $('#save').onclick=guard(async()=>{await api('settings/'+key,{method:'PUT',body:collect(form)});dirty=false;msg('تم حفظ قالب '+(profile==='pos'?'نقطة البيع':'المحاسب')+' وحده',true);preview();});
    preview();
  },async company() {
    const c=await api('settings/company');$('#tab').innerHTML='<div class="card"><h3>بيانات منشأة العميل</h3><p class="hint">هذه البيانات وشعار العميل تظهر في المستندات. شعار المحترز خاص بالتطبيق.</p><div id="company-form"></div></div>';bindCompanyForm(c);
  },
  async pos() {
    const [p,scale] = await Promise.all([api('pos'),api('settings/pos_scale')]), L = S.state.license;
    $('#tab').innerHTML = `<div class="card"><p>المرخّص: <b>${L.max_pos === null ? 'غير محدود (تجريبي)' : esc(L.max_pos)}</b> نقطة بيع. كل نقطة لها بادئة في رقم الفاتورة وتتشارك سلسلة الفرع.</p><div class="row"><label>الاسم<input id="n"></label><label>البادئة (A, B…)<input id="x" maxlength="6"></label><button class="p" id="add">إضافة نقطة</button></div></div>
    <div class="card"><table><tbody>${p.map(r => `<tr><td>${esc(r.name)}</td><td>${esc(r.prefix)}</td><td>${r.active ? 'مفعّلة' : 'موقوفة'}</td><td><a href="#" data-p="${r.id}" data-a="${r.active ? 0 : 1}">${r.active ? 'إيقاف' : 'تفعيل'}</a></td></tr>`).join('')}</tbody></table></div>`;
    $('#add').onclick = guard(async () => { await api('pos', { method: 'POST', body: { name: $('#n').value, prefix: $('#x').value } }); tabs.pos(); });
    $$('[data-p]').forEach(a => a.onclick = guard(async e => { e.preventDefault(); await api('pos/' + a.dataset.p, { method: 'PUT', body: { active: a.dataset.a === '1' } }); tabs.pos(); }));
    $('#tab').insertAdjacentHTML('beforeend',`<form id="pos-scale-settings" class="card"><h3>ملصقات الميزان</h3><p class="hint">صيغة من 13 رقمًا. بادئة من رقمين، رمز الصنف من خمسة أرقام، ثم خمسة أرقام للوزن بالجرام أو سعر العبوة بالهللة قبل الضريبة، ورقم تحقق في النهاية.</p><div class="row"><label>محتوى الملصق<select name="mode"><option value="off">معطّل</option><option value="weight">الوزن بالجرام</option><option value="price">السعر قبل الضريبة</option></select></label><label>بادئة الملصق<input name="prefix" value="${esc(scale.prefix)}" pattern="2[0-9]" maxlength="2" dir="ltr" required></label><button class="p">حفظ ضبط الميزان</button></div><p class="hint">أدخل رمز الميزان في بطاقة الصنف بالكيلوجرام. ملصق السعر يعتمد سعر التجزئة لكل كيلوجرام لحساب الوزن ويثبت قيمة العبوة قبل الضريبة.</p></form>`);
    const form=$('#pos-scale-settings');
    form.elements.mode.value=scale.mode;
    form.onsubmit=guard(async event=>{
      event.preventDefault();
      await api('settings/pos_scale',{method:'PUT',body:Object.fromEntries(new FormData(form))});
      msg('تم حفظ ضبط الميزان',true);
    });
  },
  async users() {
    const [users,points]=await Promise.all([api('users'),api('pos')]);const options=points.filter(p=>p.active).map(p=>'<option value="'+p.id+'">'+esc(p.name)+'</option>').join('');
    $('#tab').innerHTML='<div class="card"><h3>المستخدمون وصلاحيات نقطة البيع</h3><div class="row"><label>اسم المستخدم<input id="n"></label><label>كلمة المرور (8+)<input id="p" type="password" autocomplete="new-password"></label><label>الدور<select id="r"><option value="staff">عامل نقطة بيع فقط</option><option value="accountant">محاسب</option><option value="owner">مالك</option></select></label><label>نقطة بيع العامل<select id="user-pos">'+options+'</select></label><button class="p" id="add">إضافة المستخدم</button></div><p class="hint">عامل نقطة البيع لا يدخل المحاسبة أو الإعدادات أو إدارة الأصناف. يُصدر مبيعات الأصناف بالأسعار المسجلة ويطبع مبيعاته فقط.</p></div><div class="card"><table><thead><tr><th>المستخدم</th><th>الدور</th><th>نقطة البيع المسموحة</th></tr></thead><tbody>'+users.map(u=>'<tr><td>'+esc(u.username)+'</td><td>'+({owner:'مالك',accountant:'محاسب',staff:'عامل نقطة بيع'}[u.role])+'</td><td>'+(u.role==='staff'?'<select data-user-point="'+u.id+'">'+points.filter(p=>p.active).map(p=>'<option value="'+p.id+'" '+(u.pos_ids.includes(p.id)?'selected':'')+'>'+esc(p.name)+'</option>').join('')+'</select><button data-save-access="'+u.id+'">حفظ الصلاحية</button>':'—')+'</td></tr>').join('')+'</tbody></table></div>';
    $('#add').onclick=guard(async()=>{await api('users',{method:'POST',body:{username:$('#n').value,password:$('#p').value,role:$('#r').value,pos_id:Number($('#user-pos').value)}});await tabs.users();msg('تم إنشاء المستخدم وصلاحياته',true);});
    $('#tab thead tr').insertAdjacentHTML('beforeend','<th scope="col">إدارة الحساب</th>');
    $$('#tab tbody tr').forEach((row,index)=>{
      const user=users[index];
      const actions=row.insertCell();
      if(user.role==='owner'){
        actions.textContent='حساب محمي';
        return;
      }
      actions.innerHTML=`<details><summary>تعديل</summary>
        <form class="row">
          <label>اسم المستخدم<input name="username" value="${esc(user.username)}" required></label>
          <label>كلمة مرور جديدة (اختياري)<input name="password" type="password" minlength="8" autocomplete="new-password"></label>
          <button class="p" type="submit">حفظ التعديل</button>
        </form>
      </details><button type="button" data-delete-user>حذف</button>`;
      const form=$('form',actions);
      form.onsubmit=guard(async event=>{
        event.preventDefault();
        await api('users/'+user.id,{method:'PUT',body:Object.fromEntries(new FormData(form))});
        await tabs.users();
        msg('تم حفظ تعديل المستخدم',true);
      });
      $('[data-delete-user]',actions).onclick=guard(async()=>{
        if(!window.confirm(`حذف حساب «${user.username}»؟ سيتوقف دخوله وسيبقى سجل عملياته محفوظًا.`))return;
        await api('users/'+user.id,{method:'DELETE',body:{}});
        await tabs.users();
        msg('تم حذف حساب المستخدم',true);
      });
    });
    $$('[data-save-access]').forEach(button=>button.onclick=guard(async()=>{await api('users/'+button.dataset.saveAccess+'/pos-access',{method:'PUT',body:{pos_ids:[Number($('[data-user-point="'+button.dataset.saveAccess+'"]').value)]}});msg('تم تحديث نقطة البيع المسموحة',true);}));
    const workers=users.filter(user=>user.role==='staff');
    if(workers.length)$('#tab').insertAdjacentHTML('beforeend',`<div class="card"><h3>الأسعار والخصم للعامل</h3><p class="hint">التعديل اليدوي للسعر متاح للمالك والمحاسب.</p>${workers.map(user=>`<div class="row" data-pos-pricing="${user.id}"><b>${esc(user.username)}</b><label>حد خصم البند %<input data-limit type="number" min="0" max="100" step="0.01" required value="${user.pos_discount_limit/100}"></label><label><input data-wholesale type="checkbox" ${user.pos_wholesale?'checked':''}> السماح بسعر الجملة</label><button data-save-pricing>حفظ صلاحيات السعر</button></div>`).join('')}</div>`);
    $$('[data-pos-pricing]').forEach(row=>{
      $('[data-save-pricing]',row).onclick=guard(async()=>{
        const limit=$('[data-limit]',row);
        if(!limit.reportValidity())return;
        await api('users/'+row.dataset.posPricing+'/pos-pricing',{method:'PUT',body:{discount_limit:limit.value,wholesale:$('[data-wholesale]',row).checked}});
        msg('تم حفظ صلاحيات السعر والخصم',true);
      });
    });
  },
  async sys() {
    const L = (await api('state')).license;
    const isTrial = L.status === 'trial' || L.status === 'local' || !L.customer;
    const licenseLabel = isTrial ? 'نسخة محلية (غير مسجلة)' : (L.customer || 'ترخيص مهني');
    $('#tab').innerHTML = `<div class="card"><h3>الترخيص</h3><p>الحالة: <b>${esc(L.status)}</b> · العميل: ${esc(licenseLabel)} · نقاط البيع: ${L.max_pos == null ? 'غير محدود' : esc(L.max_pos)} · المستخدمون: ${L.max_users == null ? 'غير محدود' : esc(L.max_users)} · ينتهي: ${esc(L.expires || '—')}</p>
    <label>الصق ملف الترخيص (JSON)<textarea id="lic" rows="4"></textarea></label><button id="al">تفعيل الترخيص</button></div>
    <div class="card"><h3>النسخ الاحتياطي</h3><p>نزّل نسخة كاملة من البيانات واحفظها خارج هذا الجهاز بانتظام.</p><a href="/api/backup"><button class="p">تنزيل نسخة احتياطية</button></a></div>`;
    $('#al').onclick = guard(async () => { await api('license', { method: 'POST', body: JSON.parse($('#lic').value) }); location.reload(); });
  }
};

// ---------- إشعار دائن ----------
async function debitDialog(id){const d=$('#dlg'),requestId=newSaleRequestId();d.innerHTML='<h3>إشعار مدين · زيادة على الفاتورة الأصلية</h3><p class="hint">لخدمة إضافية خاضعة للنسبة الأساسية 15%. التصحيح بالنقص يتم بإشعار دائن.</p><label>وصف الخدمة<input id="debit-description"></label><label>القيمة قبل الضريبة<input id="debit-value" type="number" min="0.01" step="0.01"></label><label>السبب<input id="debit-reason"></label><div id="debit-error" class="msg" hidden></div><div class="row"><button class="p" id="debit-confirm">إصدار الإشعار المدين</button><button id="debit-cancel">إلغاء</button></div>';d.showModal();$('#debit-cancel').onclick=()=>d.close();$('#debit-confirm').onclick=async()=>{try{const response=await api('invoices/'+id+'/debit-note',{method:'POST',body:{request_id:requestId,reason:$('#debit-reason').value,lines:[{description:$('#debit-description').value,qty:1,unit_price:$('#debit-value').value,vat_rate:15}]}});if(!invoiceIssued(response))throw new Error(pendingInvoiceMessage(response));d.close();openPrintWindow('/api/invoices/'+response.id+'/html');pages.invoices();}catch(e){$('#debit-error').textContent=e.message;$('#debit-error').hidden=false;}};}

async function creditDialog(id) {
  const inv = await api('invoices/' + id), d = $('#dlg'), requestId = newSaleRequestId();
  d.innerHTML = `<h3>إشعار دائن للفاتورة ${esc(inv.number)}</h3><table><thead><tr><th>البند</th><th>المتبقي</th><th>الكمية المرجعة</th></tr></thead><tbody>
  ${inv.lines.map(l => `<tr><td>${esc(l.description)}</td><td>${l.remaining}</td><td><input type="number" min="0" max="${l.remaining}" step="any" value="0" data-l="${l.line_no}" style="width:90px"></td></tr>`).join('')}</tbody></table>
  <label>سبب الإشعار<input id="rs"></label><div id="dm" class="msg" hidden></div><div class="row"><button class="p" id="ok">إصدار</button><button id="x">إلغاء</button></div>`;
  d.showModal(); $('#x', d).onclick = () => d.close();
  const {attachReturnTracking}=await import('./tracking-editor.js');
  for(const input of $$('[data-l]',d)){const line=inv.lines.find(l=>l.line_no===Number(input.dataset.l));attachReturnTracking({api,esc,line,input,incoming:true,onError:error=>{const out=$('#dm',d);out.textContent=error.message;out.hidden=false;}});}
  $('#ok', d).onclick = async () => { try { const lines = $$('[data-l]', d).filter(i => +i.value > 0).map(i => ({ line_no: +i.dataset.l, qty: +i.value, tracking:JSON.parse(i.dataset.tracking||'[]') }));
    if (!lines.length) throw new Error('حدد كمية واحدة على الأقل للإرجاع');
    const r = await api(`invoices/${id}/credit-note`, { method: 'POST', body: { request_id:requestId,lines, reason: $('#rs', d).value } }); if(!invoiceIssued(r))throw new Error(pendingInvoiceMessage(r)); d.close(); openPrintWindow(`/api/invoices/${r.id}/html`); pages.invoices();
  } catch (e) { const m = $('#dm', d); m.textContent = e.message; m.hidden = false; } };
}


async function reviewInvoice(total, count) {
  const d = $('#dlg');
  d.innerHTML = '<span class="eyebrow">الخطوة الأخيرة</span><h3>راجع الفاتورة قبل إصدارها</h3><p class="hint">'+count+' بنود. بعد الإصدار تُحفظ الفاتورة ويصبح التصحيح بإشعار دائن.</p><div class="review-total">'+esc(total)+'</div><div class="row"><button class="p" id="confirm-issue">تأكيد وإصدار الفاتورة</button><button id="back-to-edit">العودة للتعديل</button></div>';
  return new Promise(resolve => { let done=false; const finish=v=>{if(done)return;done=true;d.close();resolve(v);}; $('#confirm-issue',d).onclick=()=>finish(true); $('#back-to-edit',d).onclick=()=>finish(false);d.oncancel=()=>finish(false); d.onclose=()=>{if(!done){done=true;resolve(false);}}; d.showModal(); });
}

// ---------- التشغيل ----------
let routeRunning=false, routePending=false;
async function route() {
 if(portalExitPending)return;
 routePending=true;
 if(routeRunning)return;
 routeRunning=true;
 try {
   while(routePending&&!portalExitPending){routePending=false;await renderRoute();}
 } finally {routeRunning=false;}
}
async function renderRoute() {
 if(S.state.mode==='cloud' && S.state.user){const cloud=await import('./cloud-workspace.js');return cloud.renderCloudWorkspace(S.state,api);}
 if(S.state?.user?.role==='staff'){workspace='trade';S.activitySelected=true;if(location.hash!=='#pos')history.replaceState(null,'','#pos');}
 if (!S.introComplete && sessionStorage.almuhtarizOpened !== '1') return openingScreen();
 if (!S.activitySelected) return activityScreen();
 if (!S.state.user) return authScreen();
 const role = S.state.user.role;
 const fallback = role === 'staff' ? 'pos' : 'dashboard';
 const requested = location.hash.slice(1);
 const page = canOpenLocalPage(role, requested) ? requested : fallback;
 if (requested && requested !== page) history.replaceState(null, '', '#' + page);
 try {
   await pages[page]();
 } catch (error) {
   if(!routePending&&!portalExitPending)shell(`<div class="msg" role="alert">${esc(error.message)}</div><button type="button" id="retry-page">إعادة المحاولة</button>`);
   const retry=$('#retry-page');if(retry)retry.onclick=()=>route();
 }
}
(async () => {
  S.state = await api('state');
  localStorage.removeItem('almuhtariz.portal');
  if(S.state.mode!=='cloud' && S.state.user && sessionStorage.skipActivityOnce!=='1' && sessionStorage.localAuthenticated!=='1'){
    await api('logout',{method:'POST',body:{}}); S.state=await api('state');
  }
  if (visibleWorkspace(S.state.activity)) workspace=S.state.activity;
  if (sessionStorage.skipActivityOnce==='1' || (S.state.user && sessionStorage.localAuthenticated==='1')) { S.activitySelected=true; delete sessionStorage.skipActivityOnce; }
  if (S.state.user && S.state.mode!=='cloud') { S.ui = await api('preferences/ui'); applyUI(); }
  addEventListener('hashchange', route); route();
})().catch(e => {
  $('#app').innerHTML = `<main class="auth"><h1>المحترز للمحاسبة وإدارة الأعمال</h1><div class="msg" role="alert">${esc(e.message)}</div><button id="retry-start">إعادة المحاولة</button></main>`;
  $('#retry-start').onclick = () => location.reload();
});

