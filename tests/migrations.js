import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {DatabaseSync} from 'node:sqlite';import {openDb} from '../server/db.js';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'almuhtariz-migrate-')),file=path.join(dir,'legacy.db');let db=new DatabaseSync(file);
db.exec(fs.readFileSync(new URL('../server/schema.sql',import.meta.url),'utf8'));
db.exec("INSERT INTO branches(id,name) VALUES(1,'فرع');INSERT INTO pos_points(id,branch_id,name,prefix) VALUES(1,1,'بيع','A');INSERT INTO users(id,username,pass,role) VALUES(1,'قديم','hash','staff');INSERT INTO items(id,name_ar,unit_price) VALUES(1,'صنف قديم',1234);");db.close();db=openDb(file);
assert.equal(db.prepare('SELECT name_ar FROM items WHERE id=1').get().name_ar,'صنف قديم');assert.equal(db.prepare('SELECT barcode FROM items WHERE id=1').get().barcode,null);assert.equal(db.prepare('SELECT pos_id FROM pos_user_access WHERE user_id=1').get().pos_id,1);assert.equal(db.prepare('SELECT COUNT(*) n FROM installation').get().n,1);
const assertZatcaMigrations = db => {
  assert.equal(db.prepare('SELECT COUNT(*) n FROM schema_migrations').get().n, 30);
  assert.equal(db.prepare("SELECT value FROM local_meta WHERE key='schema_version'").get().value, '30');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM egs_environment_chain').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM clearance_response_archive').get().n, 0);
};
assertZatcaMigrations(db);
db.close();
db=openDb(file);
assertZatcaMigrations(db);
db.close();
console.log('نجحت ترقية قاعدة قديمة دون فقد الأصناف أو تكرار الترحيلات');
