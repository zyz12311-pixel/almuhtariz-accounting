import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const dir=path.join(path.dirname(fileURLToPath(import.meta.url)),'migrations');

function checkMigrationChecksum(applied, checksum, name) {
  if (applied.checksum !== checksum) throw Error('ملف ترحيل مطبق تم تغييره: '+name);
}

function rebuildInvoiceIcvScope(db, sql) {
  const conflict = db.prepare(`SELECT MIN(id) AS first_id, MAX(id) AS last_id, environment, icv
    FROM invoices
    WHERE issuer_profile_id IS NOT NULL AND environment <> 'legacy' AND icv IS NOT NULL
    GROUP BY issuer_profile_id, environment, icv HAVING COUNT(*) > 1
    ORDER BY first_id LIMIT 1`).get();
  if (conflict) {
    throw Error(`تعذر ترحيل 031: تكرار ICV ${conflict.icv} في بيئة ${conflict.environment} للوحدة نفسها (الفاتورتان ${conflict.first_id} و${conflict.last_id})`);
  }

  const invoiceObjects = db.prepare(`SELECT sql FROM sqlite_schema
    WHERE tbl_name='invoices' AND type IN ('index','trigger') AND sql IS NOT NULL
    ORDER BY rowid`).all();
  const invoiceCounts = db.prepare('SELECT COUNT(*) AS total, COUNT(icv) AS reserved FROM invoices');
  const before = invoiceCounts.get();
  const invoiceColumns = db.prepare("SELECT * FROM pragma_table_xinfo('invoices') ORDER BY cid");
  const columns = invoiceColumns.all();
  db.exec(sql);
  const after = invoiceCounts.get();
  if (JSON.stringify(invoiceColumns.all()) !== JSON.stringify(columns) ||
      after.total !== before.total || after.reserved !== before.reserved) {
    throw Error('تعذر ترحيل 031: لم يتطابق مخطط أعمدة الفواتير أو عدد السجلات');
  }
  for (const item of invoiceObjects) db.exec(item.sql);
  const violation = db.prepare('SELECT "table",rowid FROM pragma_foreign_key_check LIMIT 1').get();
  if (violation) throw Error(`تعذر ترحيل 031: مرجع خارجي غير صالح في ${violation.table} (السجل ${violation.rowid})`);
}

export function migrate(db) {
 db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL)');
 for(const name of fs.readdirSync(dir).filter(n=>/^\d+_.*\.sql$/.test(n)).sort()) {
  const version=Number(name.split('_')[0]),sql=fs.readFileSync(path.join(dir,name),'utf8'),checksum=crypto.createHash('sha256').update(sql).digest('hex');
  const rebuild = name === '031_invoice_icv_scope.sql';
  const appliedMigration = db.prepare('SELECT checksum FROM schema_migrations WHERE version=?');
  if (rebuild) {
    const applied = appliedMigration.get(version);
    if (applied) { checkMigrationChecksum(applied, checksum, name); continue; }
  }
  const foreignKeys = rebuild ? db.prepare('PRAGMA foreign_keys').get().foreign_keys : null;
  const legacyRename = rebuild ? db.prepare('PRAGMA legacy_alter_table').get().legacy_alter_table : null;
  let transactionStarted = false;
  try {
   if (rebuild) {
     // SQLite requires foreign_keys to be suspended before the transaction. Legacy
     // rename leaves dependent views and triggers linked to the final table name.
     db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;');
   }
   db.exec('BEGIN IMMEDIATE');
   transactionStarted = true;
   const applied = appliedMigration.get(version);
   if (applied) checkMigrationChecksum(applied, checksum, name);
   else {
     if (rebuild) rebuildInvoiceIcvScope(db, sql);
     else db.exec(sql);
     db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)').run(version,name,checksum,new Date().toISOString());
   }
   db.exec('COMMIT');
  } catch(e) {
    if (transactionStarted) { try { db.exec('ROLLBACK'); } catch {} }
    throw e;
  } finally {
    if (rebuild) db.exec(`PRAGMA legacy_alter_table=${legacyRename}; PRAGMA foreign_keys=${foreignKeys};`);
  }
 }
}
