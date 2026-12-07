import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acceptanceRuntimeDigest } from '../server/compliance-acceptance.js';

const [output] = process.argv.slice(2);
if (!output || process.platform !== 'win32' ||
    !['ZATCA_JAVA','ZATCA_XMLSEC_CLASSPATH','ZATCA_SDK_HOME'].every(name => process.env[name])) {
  throw new Error('Usage on Windows with Java, Santuario and SDK configured: node tools/collect-acceptance-evidence.js <new-output-directory>');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = path.resolve(output);
fs.mkdirSync(directory);
const runtimeDigest = acceptanceRuntimeDigest();
const importGuard = `const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Error('External fetch is disabled during isolated acceptance QA');
  return fetchLocal(input, options);
};`;

function runTest(file, log, localProfile) {
  const outputFile = path.join(directory, log);
  const env = { ...process.env, LOCALAPPDATA: localProfile };
  for (const name of ['ZATCA_ACCEPTANCE_EVIDENCE','ZATCA_ACCEPTANCE_PUBLIC_KEY','AL_MUHTARIZ_TEST_SANDBOX','AL_MUHTARIZ_TEST_PRODUCTION']) delete env[name];
  const descriptor = fs.openSync(outputFile, 'wx');
  let result;
  try {
    result = spawnSync(process.execPath, ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(importGuard)}`, file], {
      cwd: root, env, stdio: ['ignore', descriptor, descriptor], windowsHide: true,
    });
  } finally { fs.closeSync(descriptor); }
  fs.appendFileSync(outputFile, `\n${file} exit=${result.status}\n`);
  if (result.error || result.status !== 0) throw new Error(`Failed: ${file}. See ${outputFile}`, { cause: result.error });
  const bytes = fs.readFileSync(outputFile);
  console.log(`${file} exit=0 (${outputFile})`);
  return { content: bytes.toString('utf8'), proof: { file: log, sha256: createHash('sha256').update(bytes).digest('hex') } };
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'almuhtariz-acceptance-profile-'));
try {
  const paths = runTest('tests/release-paths.js', 'release-paths.log', profile);
  const suite = runTest('tests/run.js', 'tests-run.log', profile);
  const requirements = {
    'concurrent-issuance': [[suite, 'PASS: concurrent invoice requests preserve consecutive ICV/PIH']],
    'network-interruption': [[suite, 'PASS: compliance timeout, SQLite rollback to DPAPI-only'],
      [suite, 'PASS: production timeout, SQLite rollback to DPAPI-only']],
    'certificate-expiry': [[suite, 'PASS: expired and revoked certificates block issuance before transport']],
    'backup-restore': [[suite, 'verified WAL backup restore'], [suite, 'PASS: Windows DPAPI store protects test keys, restores them']],
    'entity-isolation': [[paths, 'separate data, backup and credential paths'], [suite, 'owner-only local EGS profile, stable identity, VAT binding, and credential-to-issuer binding']],
    'accounting-regression': [[suite, 'نجحت 30 مجموعة اختبارات'], [suite, 'PASS: v28/v30 to v31 preserve populated rows, XML, journals'],
      [suite, 'PASS: first sandbox invoice after v30 upgrade'], [suite, 'PASS: C14N 1.1'], [suite, 'PASS: production KSP secp256k1']],
  };
  const items = {};
  for (const [id, expected] of Object.entries(requirements)) {
    if (!expected.every(([log, marker]) => log.content.includes(marker))) {
      throw new Error(`The completed runs do not contain all assertions required for ${id}`);
    }
    items[id] = { status: 'passed', checkedAt: new Date().toISOString(),
      detail: expected.map(([, marker]) => marker).join('\n'), proofs: [...new Set(expected.map(([log]) => log.proof))] };
  }
  if (acceptanceRuntimeDigest() !== runtimeDigest) throw new Error('The application changed during evidence collection');
  const report = path.join(directory, 'acceptance-report.json');
  fs.writeFileSync(report, JSON.stringify({ environment: 'isolated', runtimeDigest, items }, null, 2) + '\n', { flag: 'wx' });
  console.log(`Unsigned report: ${report}`);
} finally {
  fs.rmSync(profile, { recursive: true, force: true });
}
