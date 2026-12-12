import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installedRoot = fileURLToPath(new URL('../', import.meta.url));
const runtimeDirectories = ['server', 'web'];
const inventoryName = 'runtime-files.json';

async function walk(root, directory, expected, obsolete) {
  const target = path.join(root, directory);
  const entry = await fs.lstat(target);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Invalid runtime directory: ' + directory);
  for (const item of await fs.readdir(target, { withFileTypes: true })) {
    const relative = directory + '/' + item.name;
    const kind = item.isDirectory() ? 'dir' : 'file';
    if (obsolete && expected.get(relative.toLowerCase()) !== kind) {
      obsolete.push(relative);
    } else if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile())) {
      throw new Error('Invalid runtime entry: ' + relative);
    } else if (item.isDirectory()) {
      if (!obsolete) expected.set(relative, kind);
      await walk(root, relative, expected, obsolete);
    } else if (!obsolete) {
      expected.set(relative, kind);
    }
  }
}

if (process.argv[2] === '--write-inventory') {
  const stage = path.resolve(process.argv[3]);
  const inventory = new Map();
  for (const directory of runtimeDirectories) await walk(stage, directory, inventory);
  await fs.writeFile(path.join(stage, inventoryName), JSON.stringify([...inventory]) + '\n', { flag: 'wx' });
} else {
  const inventory = JSON.parse(await fs.readFile(path.join(installedRoot, inventoryName), 'utf8'));
  const expected = new Map(inventory.map(([relative, kind]) => [relative.toLowerCase(), kind]));
  if (!runtimeDirectories.every(directory => inventory.some(([relative]) => relative.startsWith(directory + '/')))) {
    throw new Error('The installer runtime inventory is incomplete');
  }
  const obsolete = [];
  for (const directory of runtimeDirectories) await walk(installedRoot, directory, expected, obsolete);
  if (obsolete.length) {
    // Keep the original bytes outside the shipped trees in case a custom install stored files here.
    const backup = await fs.mkdtemp(path.join(installedRoot, 'legacy-runtime-backup-'));
    const moved = [];
    try {
      for (const relative of obsolete) {
        const destination = path.join(backup, relative);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.rename(path.join(installedRoot, relative), destination);
        moved.push(relative);
      }
    } catch (error) {
      const results = await Promise.allSettled(moved.map(relative =>
        fs.rename(path.join(backup, relative), path.join(installedRoot, relative))));
      if (results.some(result => result.status === 'rejected')) throw new Error('Restore the original files from ' + backup, { cause: error });
      throw error;
    }
  }
}
