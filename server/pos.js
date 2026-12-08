import {trackingInput} from './tracking.js';
import crypto from 'node:crypto';
import { createInvoice } from './core.js';
import { assertSupported } from './compliance.js';
import { tx } from './db.js';
import {scaledInteger} from './money.js';
import {nowRiyadh} from './lib.js';
import {activeShift} from './operations.js';
import {appendAudit} from './audit.js';
import {scaleLabel} from './pos-scale.js';
import {posPoint,companyActivity} from './activity.js';
import {itemPriceAtLevel,resolvePartyLevel} from './price-levels.js';

export function posPricing(db, user) {
 if(user.role!=='staff')return {discount_limit:100,wholesale:true,override:true,manual_price:true,manual_price_cap:null,allowed_price_levels:null};
 const permissions=db.prepare('SELECT pos_discount_limit,pos_wholesale,pos_manual_price,pos_manual_price_cap,allowed_price_levels FROM users WHERE id=?').get(user.id);
 let allowed=[];try{allowed=JSON.parse(permissions?.allowed_price_levels||'[]');}catch{allowed=[];}
 return {
  discount_limit:(permissions?.pos_discount_limit||0)/100,
  wholesale:Boolean(permissions?.pos_wholesale),
  override:Boolean(permissions?.pos_manual_price),
  manual_price:Boolean(permissions?.pos_manual_price),
  manual_price_cap:(permissions?.pos_manual_price_cap||0)/100,
  allowed_price_levels:allowed,
 };
}

function priceTerms(row) {
 const discount=Number(scaledInteger(row.pos_discount??0,2,'نسبة الخصم'));
 if(discount>10000)throw Error('الخصم يجب أن يكون بين 0 و100%');
 const override=row.override_price==null?null:Number(scaledInteger(row.override_price,2,'السعر اليدوي'));
 return {discount,override};
}

function pricingDenied(message) {
 const error=Error(message);
 error.status=403;
 throw error;
}
export function normalizeBarcode(value) {
 if(value==null||value==='')return null;
 if(typeof value!=='string')throw Error('أدخل الباركود كنص للحفاظ على الأصفار في بدايته');
 const code=value.trim();if(!code)return null;
 if(!/^[\x20-\x7e]{1,80}$/.test(code))throw Error('الباركود يجب أن يكون 1–80 حرفًا قابلًا للطباعة');
 return code;
}
function itemKindForCap(quantities,key,id,db,activity){
 const prior=quantities.get(key);
 if(prior?.item_kind)return prior.item_kind;
 const item=db.prepare('SELECT item_kind FROM items WHERE id=? AND active=1 AND activity=?').get(id,activity);
 if(!item)throw Error('\u0635\u0646\u0641 \u063a\u064a\u0631 \u0645\u0648\u062c\u0648\u062f \u0623\u0648 \u0645\u0648\u0642\u0648\u0641 \u0623\u0648 \u0644\u0627 \u064a\u0646\u062a\u0645\u064a \u0625\u0644\u0649 \u0647\u0630\u0627 \u0627\u0644\u0646\u0634\u0627\u0629');
 return item.item_kind;
}

export function canonicalPosSale(db,user,body) {
  const point=posPoint(db,user,body.pos_id);
  const hasActivity = db.prepare("SELECT COUNT(*) n FROM pragma_table_info('pos_points') WHERE name='activity'").get().n > 0;
  const activity = hasActivity ? (point.activity || companyActivity(db)) : null;
  if(!Array.isArray(body.lines)||!body.lines.length||body.lines.length>200)throw Error('اختر من 1 إلى 200 بند');
  const permissions=posPricing(db,user);
  const partyId=body.party_id?Number(body.party_id):null;
  const asOf=body.supply_date||nowRiyadh().date;
  const partyLevel=partyId?resolvePartyLevel(db,partyId,asOf):null;
  const level=body.price_level??partyLevel??'retail';
  const levelRow=db.prepare('SELECT 1 FROM price_levels WHERE code=? AND active=1').get(level);if(!levelRow)throw Error('مستوى السعر غير صالح أو غير مفعل');
  if(user.role==='staff'){
   if(level==='wholesale'){if(!permissions.wholesale)pricingDenied('سعر الجملة غير مسموح لهذا المستخدم');}
   else if(level!=='retail'){
    const allowed=permissions.allowed_price_levels||[];
    if(!allowed.includes(level))pricingDenied('المستوى السعري غير مسموح لهذا المستخدم');
   }
  }
  const quantities=new Map();
  for(const row of body.lines){
   const id=Number(row.item_id),unit=row.item_unit_id==null||row.item_unit_id===''?null:Number(row.item_unit_id),qty=Number(row.qty);
   if(!Number.isSafeInteger(id)||(unit!==null&&(!Number.isSafeInteger(unit)||unit<1))||!Number.isFinite(qty)||qty<=0||qty>1000000)throw Error('الصنف أو الكمية غير صالح');
   const {discount,override}=priceTerms(row);
   if(discount>Math.round(permissions.discount_limit*100))pricingDenied('الخصم يتجاوز الحد المسموح لهذا المستخدم');
   const scaleCode=normalizeBarcode(row.scale_code);
   const label=scaleCode?scaleLabel(db,scaleCode):null;
   if(scaleCode&&(!label||label.itemId!==id||unit!==null||qty!==label.qty||row.scale_mode!==label.mode))throw Error('ملصق الميزان لا يطابق الصنف أو الكمية. أعد المسح');
   if(label?.mode==='price'&&(override!==null||discount))throw Error('سعر العبوة محدد بملصق الميزان');
   const key=label?'scale:'+quantities.size:id+':'+(unit||0),prior=quantities.get(key);
   if(prior&&(prior.discount!==discount||prior.override!==override))throw Error('وحّد السعر والخصم لبنود الوحدة نفسها');
   const amount=(prior?.quantityMicro||0n)+scaledInteger(row.qty,6,'الكمية');
   if(amount>1000000000000n)throw Error('الكمية أكبر من المسموح');
   if(override!==null){
    if(!permissions.manual_price)pricingDenied('تغيير السعر غير مسموح لهذا المستخدم');
    const kind=itemKindForCap(quantities,key,id,db,activity);
    if(user.role==='staff'&&kind!=='service')pricingDenied('السعر اليدوي متاح للخدمات فقط');
    const cap=permissions.manual_price_cap==null?null:Number(scaledInteger(permissions.manual_price_cap,2,'سقف السعر اليدوي'));
    if(cap!==null){
     if(override>cap)pricingDenied('السعر اليدوي يتجاوز السقف المسموح لهذا المستخدم');
     const lineTotal=Number(((BigInt(override)*BigInt(amount))+500000n)/1000000n);
     if(lineTotal>cap)pricingDenied('إجمالي السعر اليدوي للبند يتجاوز السقف المسموح لهذا المستخدم');
    }
    quantities.set(key,{id,unit,qty:Number(amount)/1000000,quantityMicro:amount,discount,override,priceLabel:label?.mode==='price',tracking:[...(prior?.tracking||[]),...trackingInput(row.tracking)],item_kind:kind});
    continue;
   }
   quantities.set(key,{id,unit,qty:Number(amount)/1000000,quantityMicro:amount,discount,override,priceLabel:label?.mode==='price',tracking:[...(prior?.tracking||[]),...trackingInput(row.tracking)],item_kind:prior?.item_kind});
  }
  if(body.party_id&&!db.prepare("SELECT 1 FROM parties WHERE id=? AND kind IN ('customer','both')").get(body.party_id))throw Error('العميل غير موجود');
  const lines=[];
  for(const {id,unit,qty,tracking,discount,override,priceLabel} of [...quantities.values()].sort((a,b)=>a.id-b.id||(a.unit||0)-(b.unit||0))){
   const item=db.prepare('SELECT * FROM items WHERE id=? AND active=1 AND activity=?').get(id,activity);
   if(!item)throw Error('\u0635\u0646\u0641 \u063a\u064a\u0631 \u0645\u0648\u062c\u0648\u062f \u0623\u0648 \u0645\u0648\u0642\u0648\u0641 \u0623\u0648 \u0644\u0627 \u064a\u0646\u062a\u0645\u064a \u0625\u0644\u0649 \u0647\u0630\u0627 \u0627\u0644\u0646\u0634\u0627\u0629');
  const chosen=unit?db.prepare('SELECT * FROM item_units WHERE id=? AND item_id=? AND active=1').get(unit,id):null;
   if(unit&&!chosen)throw Error('\u0648\u062d\u062f\u0629 \u0627\u0644\u0635\u0646\u0641 \u063a\u064a\u0631 \u0645\u0648\u062c\u0648\u062f\u0629 \u0623\u0648 \u0645\u0648\u0642\u0648\u0641\u0629');
   if(unit&&activity&&item.activity!==activity)throw Error('\u0648\u062d\u062f\u0629 \u0627\u0644\u0635\u0646\u0641 \u0644\u0627 \u062a\u0646\u062a\u0645\u064a \u0625\u0644\u0649 \u0647\u0630\u0627 \u0627\u0644\u0646\u0634\u0627\u0629');
  if(override!==null&&user.role==='staff'&&item.item_kind!=='service')pricingDenied('السعر اليدوي متاح للخدمات فقط');
  const product=chosen??item, listPrice=itemPriceAtLevel(db, item.id, product, level, priceLabel, chosen?chosen.id:null);
  lines.push({tracking,item_id:item.id,item_unit_id:unit,description:item.name_ar+(chosen?' — '+chosen.name:''),qty,
   unit_price:(override??listPrice)/100,discount_rate:discount/100,vat_rate:item.vat_rate,tax_category:item.tax_category,
   exemption_code:item.exemption_code,exemption_reason:item.exemption_reason});
 }
 return {pos_id:point.id,party_id:body.party_id||null,payment:body.payment||'cash',supply_date:body.supply_date||null,lines};
}

export function createPosSale(db,user,body) {
 assertSupported(body);
 const key=body.request_id;if(typeof key!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key))throw Error('معرّف طلب البيع مطلوب');
 const request={pos_id:Number(body.pos_id),party_id:Number(body.party_id)||null,payment:body.payment||'cash',supply_date:body.supply_date||null,lines:Array.isArray(body.lines)?body.lines.map(l=>{
  const tracking=trackingInput(l.tracking),scaleCode=normalizeBarcode(l.scale_code),{discount,override}=priceTerms(l);
  return {item_id:Number(l.item_id),item_unit_id:Number(l.item_unit_id)||null,qty:Number(l.qty),
   ...(tracking.length?{tracking}:{}),...(scaleCode?{scale_code:scaleCode,scale_mode:l.scale_mode}:{}),
   ...(discount?{discount}:{}),...(override!==null?{override}:{})};
 }).sort((a,b)=>a.item_id-b.item_id||(a.item_unit_id||0)-(b.item_unit_id||0)):null};
 // Omit retail defaults so issued sales from earlier versions retain their request hash.
 if(body.price_level!=null&&body.price_level!=='retail')request.price_level=body.price_level;
 const hash=crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
 return tx(db,()=>{
  const previous=db.prepare('SELECT * FROM pos_sale_requests WHERE request_id=?').get(key);
  if(previous){if(previous.user_id!==user.id){const e=Error('طلب بيع يخص مستخدمًا آخر');e.status=403;throw e;}if(previous.request_hash!==hash){const e=Error('هذا الطلب سبق إصداره ببيانات مختلفة؛ ابدأ سلة جديدة');e.status=409;throw e;}return previous.invoice_id;}
  const sale=canonicalPosSale(db,user,body),shift=activeShift(db,user,sale.pos_id),id=createInvoice(db,user.id,{...sale,draft:body.deferIssue===true});
  if(shift)db.prepare('INSERT INTO pos_shift_invoices(invoice_id,shift_id) VALUES(?,?)').run(id,shift.id);
  const adjusted=request.lines.filter(line=>line.discount||line.override!==undefined||line.scale_code)
   .map(({tracking,...line})=>line);
  if(request.price_level||adjusted.length)appendAudit(db,{actor:user.id,event:'pos.sale.pricing',entity_type:'invoice',entity_id:id,details:{level:request.price_level??'retail',lines:adjusted}});
  db.prepare('INSERT INTO pos_sale_requests VALUES(?,?,?,?,?,?)').run(key,user.id,sale.pos_id,id,hash,new Date().toISOString());return id;
 });
}
