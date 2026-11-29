export async function renderPriceLevels({api,shell,esc,money,S}){
 const $=s=>document.querySelector(s);
 shell(`<h1>مستويات الأسعار</h1><div id="pl-error" class="msg" hidden></div>
 <section class="card"><h2>إضافة مستوى</h2><div class="row"><label>الكود<input id="pl-code" dir="ltr" maxlength="30"></label><label>الاسم<input id="pl-name"></label><button id="pl-add" class="p">إضافة</button></div><p class="hint">المستويان الأساسيان (retail التجزئة و wholesale الجملة) محميان من التغيير أو التعطيل.</p></section>
 <section class="card"><h2>المستويات</h2><div id="pl-list"></div></section>
 <section class="card"><h2>ربط قائمة سعر بعميل</h2><div class="row"><label>العميل<input id="pl-party" type="number" min="1" placeholder="رقم العميل"></label><label>المستوى<select id="pl-level"></select></label><label>من<input id="pl-from" type="date"></label><label>إلى<input id="pl-to" type="date"></label><button id="pl-link" class="p">ربط</button></div><div id="pl-parties"></div></section>`);
 const showError=e=>{const el=$('#pl-error');if(el){el.textContent=e.message;el.hidden=false;}};
 const $$=s=>document.querySelectorAll(s);
 const guard=fn=>async(...args)=>{try{await fn(...args);}catch(e){showError(e);}};
 const table=(head,rows,actions=false)=>'<div class="table-scroll"><table><thead><tr>'+head.map(x=>'<th>'+esc(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map((x,i)=>'<td>'+(actions&&i===r.length-1?x:esc(x))+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
 const load=async()=>{try{const rows=await api('price-levels');$('#pl-list').innerHTML=table(['الكود','الاسم','أساسي','الحالة',''],rows.map(l=>[l.code,l.name_ar,l.is_builtin?'نعم':'لا',l.active?'مفعّل':'موقوف',`${l.is_builtin?'':`<button data-toggle="${esc(l.id)}" data-active="${esc(l.active)}">${l.active?'إيقاف':'تفعيل'}</button> <button data-del="${esc(l.id)}">حذف</button>`}`]),true);$('#pl-level').innerHTML=rows.filter(l=>l.active).map(l=>`<option value="${esc(l.id)}">${esc(l.name_ar)}</option>`).join('');$$('#pl-list [data-toggle]').forEach(b=>b.onclick=guard(async()=>{await api('price-levels/'+b.dataset.toggle,{method:'PUT',body:{active:b.dataset.active!=='1'}});await load();}));$$('#pl-list [data-del]').forEach(b=>b.onclick=guard(async()=>{if(!confirm('حذف المستوى؟'))return;await api('price-levels/'+b.dataset.del,{method:'DELETE'});await load();}));}catch(e){showError(e);}};
 $('#pl-add').onclick=guard(async()=>{await api('price-levels',{method:'POST',body:{code:$('#pl-code').value,name_ar:$('#pl-name').value}});$('#pl-code').value='';$('#pl-name').value='';await load();});
 const partyInput=$('#pl-party');
 const partyList=$('#pl-parties');
 let partyRequest=0;
 const loadParties=async()=>{
   const request=++partyRequest;
   const id=partyInput.value;
   partyList.replaceChildren();
   if(!id||!partyInput.validity.valid)return;
   const isCurrent=()=>partyList.isConnected&&request===partyRequest&&partyInput.value===id;
   try{
     const rows=await api('parties/'+Number(id)+'/price-lists');
     if(!isCurrent())return;
     partyList.innerHTML=table(['المستوى','من','إلى',''],rows.map(p=>[p.name_ar,p.valid_from,p.valid_to||'—',`<button data-unlink="${esc(p.id)}">إلغاء</button>`]),true);
     partyList.querySelectorAll('[data-unlink]').forEach(b=>b.onclick=guard(async()=>{
       if(!isCurrent())return;
       await api('price-lists/'+b.dataset.unlink,{method:'DELETE'});
       if(isCurrent())await loadParties();
     }));
   }catch(e){if(isCurrent())showError(e);}
 };
 $('#pl-link').onclick=guard(async()=>{await api('parties/'+Number($('#pl-party').value)+'/price-lists',{method:'POST',body:{level_id:Number($('#pl-level').value),valid_from:$('#pl-from').value,valid_to:$('#pl-to').value||null}});await loadParties();});
 partyInput.oninput=loadParties;
 await load();
}
