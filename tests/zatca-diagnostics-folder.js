import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-diagnostic-opening-'));
const desktopSource = new URL('../installer/desktop.cjs', import.meta.url);
const desktopRequire = createRequire(desktopSource);
const opened = [];
let shellError = '';
const electron = {
  app: { requestSingleInstanceLock: () => false, quit() {} },
  shell: { async openPath(directory) { opened.push(directory); return shellError; } },
};
const handleDiagnosticFolders = vm.runInNewContext(
  (await fs.readFile(desktopSource, 'utf8')) + '\nhandleDiagnosticFolders',
  { require: name => name === 'electron' ? electron : desktopRequire(name), __dirname: profile },
);
const diagnostics = new URL('../server/zatca/diagnostics.js', import.meta.url).href;
const id = 'scan-' + randomUUID();
const directory = path.join(profile, 'Almuhtariz-Diagnostics', 'zatca-production', id);

async function open(reportId) {
  const program = `
    import { openDiagnosticFolder } from ${JSON.stringify(diagnostics)};
    try { await openDiagnosticFolder(${JSON.stringify(reportId)}); }
    catch (error) { console.error(error.code); process.exitCode = 1; }
    finally { process.disconnect(); }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
    env: { ...process.env, LOCALAPPDATA: profile, ALMUHTARIZ_DESKTOP_IPC: '1' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  });
  let errorCode = '';
  child.stderr.setEncoding('utf8').on('data', data => { errorCode += data; });
  handleDiagnosticFolders(child, profile);
  const [status] = await once(child, 'close');
  return { status, errorCode: errorCode.trim() };
}

try {
  await fs.mkdir(directory, { recursive: true });
  assert.deepEqual(await open(id), { status: 0, errorCode: '' });
  assert.deepEqual(opened, [await fs.realpath(directory)]);
  shellError = 'Explorer could not open the folder';
  assert.deepEqual(await open(id), { status: 1, errorCode: 'OPEN_FOLDER' });
  assert.deepEqual(await open('scan-' + randomUUID()), { status: 1, errorCode: 'REPORT_MISSING' });
  assert.deepEqual(await open('../other-folder'), { status: 1, errorCode: 'REPORT_ID' });
  assert.equal(opened.length, 2);
  console.log('PASS: the server waits for the desktop shell result and only opens verified diagnostic folders.');
} finally {
  await fs.rm(profile, { recursive: true, force: true });
}
