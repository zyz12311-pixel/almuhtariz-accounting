import { createHash } from 'node:crypto';
import { createInvoice, INIT_HASH, prepareComplianceIssue, recoverInterruptedComplianceWork, seedCompany, setSetting } from '../server/core.js';
import { migrate } from '../server/migrate.js';
import { createComplianceIssuance } from '../server/zatca/issuance.js';
import { getOfficialSdkRuntime, signWithOfficialSdk, validateWithOfficialSdk } from '../server/zatca/runtime-sdk.js';
import { extractZatcaQr } from '../server/zatca/qr.js';
import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';import {openDb} from '../server/db.js';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'almuhtariz-migrate-')),file=path.join(dir,'legacy.db');let db=new DatabaseSync(file);
db.exec(fs.readFileSync(new URL('../server/schema.sql',import.meta.url),'utf8'));
db.exec("INSERT INTO branches(id,name) VALUES(1,'فرع');INSERT INTO pos_points(id,branch_id,name,prefix) VALUES(1,1,'بيع','A');INSERT INTO users(id,username,pass,role) VALUES(1,'قديم','hash','staff');INSERT INTO items(id,name_ar,unit_price) VALUES(1,'صنف قديم',1234);");db.close();db=openDb(file);
assert.equal(db.prepare('SELECT name_ar FROM items WHERE id=1').get().name_ar,'صنف قديم');assert.equal(db.prepare('SELECT barcode FROM items WHERE id=1').get().barcode,null);assert.equal(db.prepare('SELECT pos_id FROM pos_user_access WHERE user_id=1').get().pos_id,1);assert.equal(db.prepare('SELECT COUNT(*) n FROM installation').get().n,1);
const assertZatcaMigrations = db => {
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n, 31);
  assert.equal(db.prepare("SELECT value FROM local_meta WHERE key='schema_version'").get().value, '31');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM egs_environment_chain').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM clearance_response_archive').get().n, 0);
};
assertZatcaMigrations(db);
db.close();
db=openDb(file);
assertZatcaMigrations(db);
db.close();
console.log('نجحت ترقية قاعدة قديمة دون فقد الأصناف أو تكرار الترحيلات');


async function testPopulatedZatcaUpgrade() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-v28-populated-'));
  const source = path.join(temporary, 'customer-v28.db');
  const backup = path.join(temporary, 'customer-backup.db');
  const restored = path.join(temporary, 'customer-restored.db');
  const version30 = path.join(temporary, 'customer-v30.db');
  const backup30 = path.join(temporary, 'customer-v30-backup.db');
  const migrationDir = new URL('../server/migrations/', import.meta.url);
  const stamp = '2026-11-25T08:00:00.000Z';
  const digest = (value, encoding = 'base64') => createHash('sha256').update(value).digest(encoding);
  const firstHash = digest('prior production invoice');
  const secondHash = digest('reserved production invoice');
  const simulationHash = digest('simulation invoice');
  const initialHash = digest('initial chain reference');
  const state = [
    ['issuer_profile', { local_id: 'egs-legacy', company_vat_number: '300000000000003' }],
    ['csr_config', { locked: true, invoiceType: '1100', csrFingerprint: digest('synthetic CSR', 'hex') }],
    ['csid_compliance', { csid: 'test-ccsid-28', environment: 'production', status: 'active' }],
    ['csid_production', { csid: 'test-pcsid-28', environment: 'production', status: 'active' }],
  ];
  const snapshot = db => Object.fromEntries([
    ['invoices', 'id'], ['invoice_lines', 'id'], ['invoice_documents', 'invoice_id,kind'],
    ['invoice_snapshots', 'invoice_id'], ['regulatory_queue', 'invoice_id'],
    ['regulatory_attempts', 'id'], ['egs_unit_chain', 'issuer_profile_id'],
    ['journal_entries', 'id'], ['journal_lines', 'id'], ['compliance_state', 'key'],
  ].map(([table, order]) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()]));

  function applyLegacyMigrations(db, start, end) {
    const stampMigration = db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)');
    for (const name of fs.readdirSync(migrationDir).filter(name => /^\d+_.*\.sql$/.test(name)).sort()) {
      const version = Number(name.split('_', 1)[0]);
      if (version < start || version > end) continue;
      const sql = fs.readFileSync(new URL(name, migrationDir), 'utf8');
      db.exec(sql);
      stampMigration.run(version, name, digest(sql, 'hex'), stamp);
    }
  }

  const invoiceSchema = db => db.prepare(`SELECT name,sql FROM sqlite_schema
    WHERE type IN ('trigger','view','index') AND sql IS NOT NULL
    AND name NOT IN ('invoices_icv_by_issuer_environment','invoices_icv_by_legacy_branch')
    ORDER BY name`).all();

  function assertRollback(label, arrange, expectedError) {
    const file = path.join(temporary, label + '.db');
    fs.copyFileSync(backup30, file);
    const failing = new DatabaseSync(file);
    try {
      failing.exec('PRAGMA foreign_keys=ON');
      arrange(failing);
      const oldSchema = failing.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
      const oldRows = snapshot(failing);
      assert.throws(() => migrate(failing), expectedError);
      assert.deepEqual(failing.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), oldSchema);
      assert.deepEqual(snapshot(failing), oldRows);
      assert.equal(failing.prepare('SELECT MAX(version) n FROM schema_migrations').get().n, 30);
      assert.equal(failing.prepare("SELECT value FROM local_meta WHERE key='schema_version'").get().value, '30');
      assert.equal(failing.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
      assert.equal(failing.prepare('PRAGMA legacy_alter_table').get().legacy_alter_table, 0);
    } finally {
      failing.close();
    }
  }

  let db;
  try {
    db = new DatabaseSync(source);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL)');
    applyLegacyMigrations(db, 1, 28);
    assert.equal(db.prepare('SELECT MAX(version) n FROM schema_migrations').get().n, 28);
    db.exec("INSERT INTO branches(id,name) VALUES(1,'الفرع الأول'),(2,'الفرع الثاني'); INSERT INTO pos_points(id,branch_id,name,prefix) VALUES(1,1,'نقطة البيع','A'),(2,2,'نقطة المحاكاة','B')");
    db.exec("INSERT INTO accounts(code,name_ar,type) VALUES('1101','الصندوق','asset'),('4101','المبيعات','revenue')");
    db.exec("INSERT INTO journal_entries(id,entry_no,entry_date,source_type,source_id,branch_id) VALUES(1,1,'2026-11-25','invoice',1,1); INSERT INTO journal_lines(entry_id,account_code,debit,credit) VALUES(1,'1101',11500,0),(1,'4101',0,11500)");
    const insertInvoice = db.prepare(`INSERT INTO invoices
      (id,uuid,number,type,status,pos_id,branch_id,icv,pih,hash,subtotal,vat,total,issue_date,issue_time,invoice_kind,environment,issuer_profile_id)
      VALUES(?,?,?,'388','draft',?,?,?,?,?,10000,1500,11500,'2026-11-25','11:00:00','standard',?,'egs-legacy')`);
    const addDocument = db.prepare('INSERT INTO invoice_documents VALUES(?,?,?,?,?,?)');
    const addQueue = db.prepare("INSERT INTO regulatory_queue(invoice_id,operation,state,attempts,last_error,updated_at) VALUES(?,'clearance',?,?,?,?)");
    for (const [id, pos, number, icv, pih, hash, environment, queueState] of [
      [1, 1, 'A-000001', 1, initialHash, firstHash, 'production', 'accepted'],
      [2, 1, 'A-000002', 2, firstHash, secondHash, 'production', 'sending'],
      [3, 1, 'A-000003', 3, initialHash, simulationHash, 'simulation', 'accepted'],
    ]) {
      insertInvoice.run(id, `test-uuid-${id}`, number, pos, pos, icv, pih, hash, environment);
      const xml = `<Invoice><ID>${number}</ID><UUID>test-uuid-${id}</UUID></Invoice>`;
      db.prepare("INSERT INTO invoice_lines(invoice_id,line_no,description,qty,unit_price,vat_rate,net,vat,total) VALUES(?,1,'خدمة اختبار',1,10000,15,10000,1500,11500)").run(id);
      db.prepare('INSERT INTO invoice_snapshots VALUES(?,?,?)').run(id, '{"vat_number":"300000000000003"}', 'null');
      addDocument.run(id, 'xml_candidate', xml, digest(xml), stamp, stamp);
      if (queueState === 'accepted') {
        addDocument.run(id, 'cleared_xml', xml, digest(xml), stamp, stamp);
        db.prepare("UPDATE invoices SET status='issued',qr=? WHERE id=?").run('fixture-qr-' + id, id);
      }
      addQueue.run(id, queueState, 1, '', stamp);
    }
    db.prepare("INSERT INTO regulatory_attempts(invoice_id,started_at,finished_at,outcome,response_code,response_summary) VALUES(1,?,?,'accepted',200,?)")
      .run(stamp, stamp, '{"clearanceStatus":"CLEARED"}');
    db.prepare('INSERT INTO egs_unit_chain VALUES(?,?,?)').run('egs-legacy', 2, secondHash);
    for (const [key, value] of state) db.prepare('INSERT INTO compliance_state VALUES(?,?)').run(key, JSON.stringify(value));
    db.exec(`INSERT INTO invoices(uuid,type,pos_id,branch_id,subtotal,vat,total,issuer_profile_id)
      VALUES('draft-null-icv-1','388',1,1,10000,1500,11500,'egs-legacy'),
            ('draft-null-icv-2','388',1,1,10000,1500,11500,'egs-legacy');
      INSERT INTO invoices(uuid,number,type,status,pos_id,branch_id,subtotal,vat,total,icv,hash)
      VALUES('unlinked-historic','A-legacy','388','issued',1,1,10000,1500,11500,5,'legacy-hash');
      CREATE VIEW qa_invoice_numbers AS SELECT id,number FROM invoices;
      CREATE INDEX qa_invoice_qr ON invoices(qr);
      UPDATE invoices SET ref_invoice_id=1 WHERE id=2;`);
    const before = snapshot(db);
    const beforeSchema = invoiceSchema(db);
    const invoiceForeignKeys = db.prepare("PRAGMA foreign_key_list('invoices')").all();
    db.prepare('VACUUM INTO ?').run(backup);
    db.close();
    db = null;
    fs.copyFileSync(backup, restored);
    fs.copyFileSync(backup, version30);
    db = new DatabaseSync(version30);
    applyLegacyMigrations(db, 29, 30);
    const raw = '<Invoice><ID>already archived before 031</ID></Invoice>';
    db.prepare('INSERT INTO clearance_response_archive VALUES(?,?,?,?)').run(1, digest(raw), raw, stamp);
    const archive30 = db.prepare('SELECT * FROM clearance_response_archive').all();
    db.prepare('VACUUM INTO ?').run(backup30);
    db.close();
    db = null;

    for (const file of [source, restored, version30]) {
      for (let reopen = 0; reopen < 2; reopen++) {
        db = openDb(file);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        assert.deepEqual(snapshot(db), before);
        assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n, 31);
        assert.deepEqual(invoiceSchema(db), beforeSchema);
        assert.deepEqual(db.prepare("PRAGMA foreign_key_list('invoices')").all(), invoiceForeignKeys);
        assert.equal(db.prepare('SELECT number FROM qa_invoice_numbers WHERE id=1').get().number, 'A-000001');
        assert.throws(() => db.exec("UPDATE invoices SET qr='changed' WHERE id=1"), /غير قابلة للتعديل/);
        assert.throws(() => db.exec('DELETE FROM invoices WHERE id=1'), /غير قابلة للحذف/);
        assert.throws(() => db.exec("UPDATE invoice_lines SET description='changed' WHERE invoice_id=1"), /مقفلة/);
        assert.deepEqual(db.prepare('SELECT environment,icv,last_hash FROM egs_environment_chain ORDER BY environment').all().map(Object.values), [
          ['production', 2, secondHash], ['simulation', 3, simulationHash],
        ]);
        assert.deepEqual(db.prepare('SELECT * FROM clearance_response_archive').all(), file === version30 ? archive30 : []);
        db.close();
        db = null;
      }
    }
    assertRollback('historical-conflict', connection => connection.exec(`INSERT INTO invoices
      (uuid,type,pos_id,branch_id,subtotal,vat,total,environment,issuer_profile_id,icv)
      VALUES('duplicate-legacy-scope','388',2,2,10000,1500,11500,'production','egs-legacy',1)`), /تكرار ICV 1.*production/);
    assertRollback('rebuild-conflict', connection => connection.exec(
      'CREATE INDEX invoices_icv_by_issuer_environment ON invoices(issue_time)'), /index .* already exists/);

    db = openDb(source);
    db.exec('SAVEPOINT verify_icv_scope');
    const reserve = db.prepare(`INSERT INTO invoices
      (uuid,type,pos_id,branch_id,subtotal,vat,total,environment,issuer_profile_id,icv)
      VALUES(?,'388',1,1,10000,1500,11500,?,?,?)`);
    assert.throws(() => reserve.run('duplicate-scope','production','egs-legacy',1),
      /UNIQUE constraint failed: invoices.issuer_profile_id, invoices.environment, invoices.icv/);
    assert.throws(() => db.exec(`INSERT INTO invoices(uuid,type,pos_id,branch_id,subtotal,vat,total,environment,issuer_profile_id,icv)
      VALUES('same-unit-other-branch','388',2,2,10000,1500,11500,'production','egs-legacy',1)`),
      /UNIQUE constraint failed: invoices.issuer_profile_id, invoices.environment, invoices.icv/);
    assert.equal(reserve.run('sandbox-scope','sandbox','egs-legacy',1).changes, 1);
    assert.equal(reserve.run('other-issuer','production','egs-other',1).changes, 1);
    assert.equal(reserve.run('legacy-scope','development',null,1).changes, 1);
    assert.throws(() => reserve.run('duplicate-legacy','simulation',null,1), /invoices.branch_id, invoices.icv/);
    assert.throws(() => reserve.run('duplicate-historical-legacy','development',null,5), /invoices.branch_id, invoices.icv/);
    db.exec('ROLLBACK TO verify_icv_scope; RELEASE verify_icv_scope');
    db.close();
    db = null;

    const useRealSdk = process.env.ZATCA_QA_REAL_MIGRATION === '1';
    if (useRealSdk) assert.ok(process.env.ZATCA_XMLSEC_CLASSPATH, 'The migration SDK run requires Santuario');
    const { sdkSettings } = useRealSdk ? await getOfficialSdkRuntime() : {};
    const certificatePem = sdkSettings && fs.readFileSync(sdkSettings.certPath, 'utf8');
    const privateKeyPem = sdkSettings && fs.readFileSync(sdkSettings.privateKeyPath, 'utf8');
    for (const [previousVersion, file] of process.env.ZATCA_XMLSEC_CLASSPATH ? [[28,source],[30,version30]] : []) {
      db = openDb(file);
      seedCompany(db, 'منشأة اختبار الترقية');
      setSetting(db, 'company', {
        name_ar: 'منشأة اختبار الترقية', vat_number: useRealSdk ? '399999999900003' : '300000000000003', cr_number: '1234567890',
        street: 'شارع الاختبار', building_number: '1234', district: 'الحي', city: 'الرياض',
        postal_code: '12345', country_code: 'SA',
      });
      db.exec("INSERT INTO counters VALUES('inv:A',3),('entry',1); UPDATE regulatory_queue SET state='rejected' WHERE invoice_id=2");
      const qr = Buffer.from('synthetic migration QR').toString('base64');
      const flow = createComplianceIssuance({
        signer: useRealSdk ? async ({ invoiceXml }) => {
          const signed = await signWithOfficialSdk({ invoiceXml, privateKeyPem, certificatePem });
          return { ...signed, qr: extractZatcaQr(signed.xml) };
        } : async ({ invoiceXml, invoiceHash }) => ({
          xml: invoiceXml.replace('</Invoice>', `<cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>${qr}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>`),
          qr, invoiceHash,
        }),
        validateXml: useRealSdk ? async (xml, options) => {
          const validated = await validateWithOfficialSdk(xml, { ...options, certificatePem, collectInvoiceHash: true });
          for (const check of ['XSD','EN','KSA','PIH','QR','SIGNATURE']) {
            assert.ok(validated.checks.some(result => result.check === check && result.result === 'PASSED'), check);
          }
          return validated;
        } : async xml => ({ passed: true, xmlSha256: digest(xml) }),
        certificateStatus: async () => ({ state: 'valid', expiresAt: '2099-01-01' }),
        transport: { submit: async () => assert.fail('Migration tests must not submit invoices') },
      });
      for (const [environment, icv, pih] of [
        ['production',3,secondHash], ['simulation',4,simulationHash], ['sandbox',1,INIT_HASH],
      ]) {
        if (environment === 'simulation' && process.argv.includes('--portal-acceptance')) continue;
        setSetting(db, 'compliance', { mode: environment });
        const id = createInvoice(db, 1, { draft: true, lines: [{ description: 'خدمة بعد الترقية', qty: 1, unit_price: '100.00', vat_rate: 15 }] });
        assert.equal((await flow.issue(db, id)).state, 'issued');
        const invoice = db.prepare('SELECT environment,icv,pih,qr FROM invoices WHERE id=?').get(id);
        const signedXml = db.prepare("SELECT content FROM invoice_documents WHERE invoice_id=? AND kind='signed_xml'").get(id).content;
        assert.deepEqual(Object.values(invoice), [environment,icv,pih,useRealSdk ? extractZatcaQr(signedXml) : qr]);
        assert.equal(db.prepare("SELECT COUNT(*) n FROM journal_entries WHERE source_type='invoice' AND source_id=?").get(id).n, 1);
        console.log(`PASS: first ${environment} invoice after v${previousVersion} upgrade has ICV ${icv}, expected PIH and a journal entry${useRealSdk ? ' (SDK XSD/EN/KSA/PIH/QR/SIGNATURE passed)' : ''}`);
      }
      db.close();
      db = null;
    }
    db = openDb(restored);
    const pending = prepareComplianceIssue(db, 2);
    assert.equal(pending.state, 'sending');
    assert.equal(pending.uuid, 'test-uuid-2');
    assert.equal(pending.hash, secondHash);
    assert.equal(recoverInterruptedComplianceWork(db, { now: stamp }), 1);
    const recovered = db.prepare('SELECT state,last_error,next_attempt_at FROM regulatory_queue WHERE invoice_id=2').get();
    assert.equal(recovered.state, 'blocked');
    assert.match(recovered.last_error, /^transport: /);
    assert.equal(recovered.next_attempt_at, null);
    assert.deepEqual(db.prepare('SELECT * FROM invoices ORDER BY id').all(), before.invoices);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM journal_entries').get().n, 1);
    db.close();
    db = new DatabaseSync(backup, { readOnly: true });
    assert.equal(db.prepare('SELECT MAX(version) n FROM schema_migrations').get().n, 28);
    assert.deepEqual(snapshot(db), before);
    console.log('PASS: v28/v30 to v31 preserve populated rows, XML, journals, schema protections and NULL ICV; scope conflicts and late rebuild failures roll back');
  } finally {
    db?.close();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

await testPopulatedZatcaUpgrade();
