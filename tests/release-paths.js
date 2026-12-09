import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { releasePaths } from '../server/release-paths.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-release-data-'));
try {
  const portalAcceptance = process.argv.includes('--portal-acceptance');
  const locations = [undefined, 'development', portalAcceptance ? 'sandbox' : 'simulation', 'production']
    .map(mode => releasePaths(root, mode));
  assert.equal(locations[0].data, root);
  assert.equal(new Set(locations.map(location => path.resolve(location.data, '..', 'backups'))).size, 4);
  assert.equal(new Set(locations.slice(1).map(location => location.credentials)).size, 3);
  for (const [index, location] of locations.entries()) {
    const db = openDb(path.join(location.data, 'smartz.db'));
    try {
      db.exec('CREATE TABLE release_marker (value INTEGER)');
      db.prepare('INSERT INTO release_marker VALUES (?)').run(index);
    } finally {
      db.close();
    }
  }
  for (const [index, location] of locations.entries()) {
    const db = openDb(path.join(location.data, 'smartz.db'));
    try {
      assert.equal(db.prepare('SELECT value FROM release_marker').get().value, index);
    } finally {
      db.close();
    }
  }
  assert.throws(() => releasePaths(root, '../production'), /Invalid ALMUHTARIZ_RELEASE_ENV/);
  console.log('PASS: original and three isolated release databases retain separate data, backup and credential paths');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
