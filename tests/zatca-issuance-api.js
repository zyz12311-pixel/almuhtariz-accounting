import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { createApp } from '../server/index.js';
import { createComplianceIssuance } from '../server/zatca/issuance.js';
import { hashPass } from '../server/lib.js';
import { buildZatcaQr, extractZatcaQr } from '../server/zatca/qr.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-zatca-api-'));
const xmlDigest = xml => crypto.createHash('sha256').update(xml, 'utf8').digest('base64');
const apiQr=Buffer.from('api-final-qr','utf8').toString('base64');
const clearedQr = buildZatcaQr({ sellerName: 'QA seller', vatNumber: '300000000000003',
  timestamp: '2026-11-25T10:00:00Z', total: '115.00', vat: '15.00', invoiceHash: xmlDigest('QA hash'),
  signatureValue: 'QA signature', publicKey: Buffer.from('QA public key'), certificateSignature: Buffer.from('QA certificate signature') });
const withQr=(xml,qr)=>xml.replace('</Invoice>','<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>'+qr+'</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>');
let blockNextClearance=false;
const flow = createComplianceIssuance({
  signer: async ({ invoiceXml, invoiceHash }) => ({ xml: withQr(invoiceXml,apiQr), invoiceHash, qr: apiQr }),
  validateXml: async xml => ({ passed: true, xmlSha256: xmlDigest(xml) }),
  certificateStatus: async () => ({ state: 'valid', expiresAt: '2099-12-31T23:59:59.000Z' }),
  transport: {
    async submit({ operation, xml }) {
      if (operation === 'clearance') {
        if(blockNextClearance)return {state:'blocked',httpStatus:401,reason:'auth: رفضت الهيئة المصادقة'};
        return { state: 'accepted', httpStatus: 200, result: { clearanceStatus: 'CLEARED', clearedInvoice: Buffer.from(withQr(xml, clearedQr)).toString('base64') } };
      }
      return { state: 'accepted', httpStatus: 200, result: { reportingStatus: 'REPORTED' } };
    },
  },
});
const { server, db } = createApp({
  dbFile: path.join(dir, 'api.db'),
  licensePath: path.join(dir, 'license.json'),
  complianceCredentialsPath: path.join(dir, 'credentials.dpapi'),
  complianceIssuance: flow,
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, route, body, cookie = '') => {
  const response = await fetch(base + route, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json, response };
};

try {
  await call('POST', '/api/setup', { username: 'owner', password: 'password123', company_name: 'منشأة اختبار' });
  const login = await call('POST', '/api/login', { username: 'owner', password: 'password123' });
  const owner = login.response.headers.get('set-cookie').split(';')[0];
  const acceptance=await call('GET','/api/compliance/acceptance',undefined,owner);
  assert.equal(acceptance.status,200);
  assert.equal(acceptance.json.total,16);
  assert.equal(acceptance.json.passed,0);
  assert.ok(acceptance.json.items.every(item=>item.status==='pending'&&item.evidence===null));
  assert.equal((await call('GET','/api/compliance/acceptance')).status,401);
  db.prepare("INSERT INTO users(username,pass,role) VALUES(?,?,'accountant')").run('accountant',hashPass('password123'));
  const accountantLogin=await call('POST','/api/login',{username:'accountant',password:'password123'});
  const accountantCookie=accountantLogin.response.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('GET','/api/compliance/acceptance',undefined,accountantCookie)).status,403);
  assert.equal((await call('GET','/api/compliance/attempts',undefined,accountantCookie)).status,403);
  const dashboard=await call('GET','/api/compliance/status',undefined,owner);
  assert.equal(dashboard.json.issuer_configured,false);
  assert.equal(dashboard.json.acceptance.total,16);
  await call('PUT', '/api/settings/company', {
    name_ar: 'منشأة اختبار',
    vat_number: '300000000000003',
    cr_number: '1234567890',
    street: 'شارع الاختبار',
    building_number: '1234',
    district: 'الاختبار',
    city: 'الرياض',
    postal_code: '12345',
    country_code: 'SA',
  }, owner);
  const item = await call('POST', '/api/items', { name_ar: 'خدمة اختبار', item_kind: 'service', unit_price: '100.00', vat_rate: 15 }, owner);
  assert.equal(item.status, 200);

  const directBody={request_id:crypto.randomUUID(),lines:[{description:'بيع مباشر',qty:1,unit_price:'100.00',vat_rate:15}]};
  const direct = await call('POST', '/api/invoices', directBody, owner);
  assert.equal(direct.status, 200);
  const directReplay=await call('POST','/api/invoices',directBody,owner);
  assert.equal(directReplay.json.id,direct.json.id);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(direct.json.id).n,1);
  assert.equal((await call('GET', `/api/invoices/${direct.json.id}`, undefined, owner)).json.status, 'issued');
  const directXml=(await call('GET', `/api/invoices/${direct.json.id}/xml`, undefined, owner)).json.content;
  assert.equal(directXml.includes('<cbc:ID>QR</cbc:ID>'),true);
  assert.equal(directXml.includes(apiQr),true);

  const nextBody = { ...directBody, request_id: crypto.randomUUID() };
  const followingBody = { ...directBody, request_id: crypto.randomUUID() };
  const concurrent = await Promise.all([nextBody, nextBody, followingBody].map(body => call('POST', '/api/invoices', body, owner)));
  assert.ok(concurrent.every(result => [200,409].includes(result.status)));
  const next = await call('POST', '/api/invoices', nextBody, owner);
  const following = await call('POST', '/api/invoices', followingBody, owner);
  assert.equal(next.status, 200);
  assert.equal(following.status, 200);
  assert.notEqual(next.json.id, following.json.id);
  assert.ok(concurrent.filter(result => result.status === 200).every(result => [next.json.id, following.json.id].includes(result.json.id)));
  const order = db.prepare('SELECT id,icv,pih,hash FROM invoices WHERE id IN (?,?) ORDER BY icv').all(next.json.id, following.json.id);
  assert.equal(order[1].icv, order[0].icv + 1);
  assert.equal(order[1].pih, order[0].hash);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM journal_entries WHERE source_type='invoice' AND source_id IN (?,?)").get(next.json.id, following.json.id).n, 2);
  console.log('PASS: concurrent invoice requests preserve consecutive ICV/PIH and a single journal entry per request');

  const requestId = crypto.randomUUID();
  const beforeUnsupportedSale = db.prepare('SELECT COUNT(*) n FROM invoices').get().n;
  const unsupportedSale = await call('POST', '/api/pos/sales', {
    request_id: crypto.randomUUID(), pos_id: 1, currency: 'USD', lines: [{ item_id: item.json.id, qty: 1 }],
  }, owner);
  assert.equal(unsupportedSale.status, 400);
  assert.match(unsupportedSale.json.error, /currency/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM invoices').get().n, beforeUnsupportedSale);
  const sale = await call('POST', '/api/pos/sales', {
    request_id: requestId,
    pos_id: 1,
    payment: 'cash',
    lines: [{ item_id: item.json.id, qty: 1 }],
  }, owner);
  assert.equal(sale.status, 200);
  assert.equal((await call('GET', `/api/invoices/${sale.json.id}`, undefined, owner)).json.status, 'issued');
  const replay = await call('POST', '/api/pos/sales', {
    request_id: requestId,
    pos_id: 1,
    payment: 'cash',
    lines: [{ item_id: item.json.id, qty: 1 }],
  }, owner);
  assert.equal(replay.json.id, sale.json.id);

  const returned = await call('POST', '/api/pos/returns', {
    request_id: crypto.randomUUID(),
    invoice_id: sale.json.id,
    reason: 'إرجاع اختبار',
    lines: [{ line_no: 1, qty: 1 }],
  }, owner);
  assert.equal(returned.status, 200);
  assert.equal((await call('GET', `/api/invoices/${returned.json.id}`, undefined, owner)).json.status, 'issued');

  const partyId = Number(db.prepare(`INSERT INTO parties(name_ar,vat_number,entity_type,street,building_number,district,city,postal_code,country_code)
    VALUES(?,?,?,?,?,?,?,?,?)`).run('عميل اختبار', '399999999800003', 'business', 'شارع العميل', '4321', 'الحي', 'الرياض', '54321', 'SA').lastInsertRowid);
  const standard = await call('POST', '/api/invoices', {
    request_id: crypto.randomUUID(),
    party_id: partyId,
    invoice_kind: 'standard',
    supply_date: '2026-11-25',
    lines: [{ description: 'بيع قياسي', qty: 1, unit_price: '100.00', vat_rate: 15 }],
  }, owner);
  assert.equal(standard.status, 200);
  const clearedXml = (await call('GET', `/api/invoices/${standard.json.id}/xml`, undefined, owner)).json.content;
  assert.equal(extractZatcaQr(clearedXml), clearedQr);
  assert.notEqual(clearedQr, apiQr);
  const candidate = db.prepare("SELECT content FROM invoice_documents WHERE invoice_id=? AND kind='xml_candidate'").get(standard.json.id).content;
  assert.throws(() => extractZatcaQr(candidate), /QR/);
  const qrScript = fs.readFileSync(new URL('../web/vendor/qr.js', import.meta.url), 'utf8');
  for (const profile of ['accountant', 'pos']) {
    const print = await call('GET', `/api/invoices/${standard.json.id}/html?profile=${profile}`, undefined, owner);
    assert.equal(print.status, 200);
    const payload = print.json.match(/id="qr" data-v="([^"]+)"/)?.[1];
    assert.equal(payload, clearedQr);
    const inline = print.json.match(/<script src="\/vendor\/qr.js"><\/script><script>([\s\S]*?)<\/script>/)?.[1];
    const target = { dataset: { v: payload }, clientWidth: 110 };
    const runtime = vm.createContext({ TextEncoder, document: { getElementById: () => target } });
    vm.runInContext(qrScript, runtime);
    vm.runInContext(inline, runtime);
    assert.equal(target.innerHTML, runtime.qrSvg(clearedQr, 110));
    assert.match(target.innerHTML, /<svg[\s\S]*<path/);
    console.log(`PASS: ${profile} print renders the TLV QR from cleared XML as SVG`);
  }
  const download = await call('GET', `/api/compliance/queue/${standard.json.id}/cleared-xml`, undefined, owner);
  assert.equal(download.status, 200);
  assert.match(download.response.headers.get('content-disposition'), /attachment; filename="cleared-invoice-/);

  const printDirectory = process.env.ZATCA_QA_PRINT_DIR;
  if (printDirectory) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({ headless: true });
    try {
      fs.mkdirSync(printDirectory, { recursive: true });
      const context = await browser.newContext();
      await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
      const separator = owner.indexOf('=');
      await context.addCookies([{ name: owner.slice(0, separator), value: owner.slice(separator + 1), url: base }]);
      const page = await context.newPage();
      for (const profile of ['accountant', 'pos']) {
        assert.equal((await page.goto(`${base}/api/invoices/${standard.json.id}/html?profile=${profile}`)).status(), 200);
        assert.equal(await page.locator('#qr').getAttribute('data-v'), clearedQr);
        await page.locator('#qr svg path').waitFor({ state: 'visible' });
        const file = path.join(printDirectory, `${profile}-cleared-invoice.pdf`);
        const printed = await page.pdf({ path: file, printBackground: true, preferCSSPageSize: true });
        assert.equal(printed.subarray(0, 5).toString(), '%PDF-');
        console.log(`PASS: Chromium printed ${profile} PDF with the cleared XML QR (${printed.length} bytes)`);
      }
    } finally { await browser.close(); }
  }

  const credit = await call('POST', `/api/invoices/${standard.json.id}/credit-note`, {
    request_id: crypto.randomUUID(),
    lines: [{ line_no: 1, qty: 0.5 }],
    reason: 'إشعار دائن اختباري',
  }, owner);
  assert.equal(credit.status, 200);
  assert.equal((await call('GET', `/api/invoices/${credit.json.id}`, undefined, owner)).json.status, 'issued');

  const debit = await call('POST', `/api/invoices/${standard.json.id}/debit-note`, {
    request_id: crypto.randomUUID(),
    lines: [{ description: 'زيادة', qty: 1, unit_price: '10.00', vat_rate: 15 }],
    reason: 'إشعار مدين اختباري',
  }, owner);
  assert.equal(debit.status, 200);
  assert.equal((await call('GET', `/api/invoices/${debit.json.id}`, undefined, owner)).json.status, 'issued');

  const draft = await call('POST', '/api/invoices', { draft: true, lines: [{ description: 'مسودة', qty: 1, unit_price: 10 }] }, owner);
  assert.equal((await call('GET', `/api/invoices/${draft.json.id}`, undefined, owner)).json.status, 'draft');
  assert.equal((await call('POST', `/api/invoices/${draft.json.id}/issue`, {}, owner)).status, 200);
  assert.equal((await call('GET', `/api/invoices/${draft.json.id}`, undefined, owner)).json.status, 'issued');

  const today = new Date().toISOString().slice(0, 10);
  // استخدام تاريخ صلاحية مستقبلي لتجنب مشاكل المنطقة الزمنية (الرياض UTC+3)
  const futureDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const quotation = await call('POST', '/api/quotations', {
    request_id: crypto.randomUUID(),
    pos_id: 1,
    document_date: today,
    valid_until: futureDate,
    lines: [{ description: 'عرض', qty: 1, unit_price: 10 }],
  }, owner);
  assert.equal(quotation.status, 200);
  const converted = await call('POST', `/api/quotations/${quotation.json.id}/convert`, { payment: 'cash' }, owner);
  assert.equal(converted.status, 200);
  const issueRes = await call('POST', `/api/invoices/${converted.json.id}/issue`, {}, owner);
  assert.equal(issueRes.status, 200);
  assert.equal((await call('GET', `/api/invoices/${converted.json.id}`, undefined, owner)).json.status, 'issued');

  const reporting = await call('POST', '/api/compliance/reporting/run', { limit: 20 }, owner);
  assert.equal(reporting.status, 200);
  assert.ok(reporting.json.results.every(result => result.state === 'accepted'));

  blockNextClearance=true;
  const blocked=await call('POST','/api/invoices',{
    request_id:crypto.randomUUID(),
    party_id:partyId,
    invoice_kind:'standard',
    supply_date:'2026-11-25',
    lines:[{description:'رفض المصادقة',qty:1,unit_price:'20.00',vat_rate:15}],
  },owner);
  assert.equal(blocked.status,200);
  assert.equal(blocked.json.state,'blocked');
  assert.equal(db.prepare('SELECT status FROM invoices WHERE id=?').get(blocked.json.id).status,'draft');
  assert.equal((await call('POST',`/api/compliance/queue/${blocked.json.id}/retry`,{},owner)).json.state,'retry');
  blockNextClearance=false;
  const queued=await call('POST','/api/compliance/queue/run',{limit:20},owner);
  assert.equal(queued.status,200);
  assert.ok(queued.json.clearance.some(result=>result.id===blocked.json.id&&result.state==='issued'));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(blocked.json.id).n,1);
  const attempts=await call('GET','/api/compliance/attempts',undefined,owner);
  assert.equal(attempts.status,200);
  assert.ok(attempts.json.total>=1);
  assert.ok(attempts.json.rows.every(row=>!Object.hasOwn(row,'secret')&&!Object.hasOwn(row,'private_key_pem')));
} finally {
  await new Promise(resolve => server.close(resolve));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('نجحت نقاط API للفواتير المباشرة ونقطة البيع والمرتجعات والإشعارات والمسودات وتحويل العروض مع موفر محاكاة محلي');
