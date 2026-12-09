import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { acceptanceRuntimeDigest } from '../server/compliance-acceptance.js';

const [output, mode] = process.argv.slice(2);
const portalAcceptance = mode === '--portal-acceptance';
if (!output || process.platform !== 'win32' ||
    (mode && !portalAcceptance) ||
    !process.env.ZATCA_JAVA || !process.env.ZATCA_XMLSEC_CLASSPATH ||
    (!portalAcceptance && !process.env.ZATCA_SDK_HOME)) {
  throw new Error('Usage on Windows with Java and Santuario: node tools/collect-acceptance-evidence.js <new-output-directory> [--portal-acceptance]. The full run also requires the SDK.');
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

function runTest(file, log, localProfile, ...args) {
  const outputFile = path.join(directory, log);
  const env = { ...process.env, LOCALAPPDATA: localProfile };
  for (const name of ['ZATCA_ACCEPTANCE_EVIDENCE','ZATCA_ACCEPTANCE_PUBLIC_KEY','AL_MUHTARIZ_TEST_SANDBOX','AL_MUHTARIZ_TEST_PRODUCTION']) delete env[name];
  const descriptor = fs.openSync(outputFile, 'wx');
  let result;
  try {
    result = spawnSync(process.execPath, ['--no-warnings', '--import', `data:text/javascript,${encodeURIComponent(importGuard)}`, file, ...args], {
      cwd: root, env, stdio: ['ignore', descriptor, descriptor], windowsHide: true, timeout: portalAcceptance ? 180_000 : undefined,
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
  const run = (name, ...args) => runTest(`tests/${name}.js`, `${name}.log`, profile, ...args);
  const paths = run('release-paths', ...(portalAcceptance ? [mode] : []));
  const suite = portalAcceptance ? null : runTest('tests/run.js', 'tests-run.log', profile);
  const check = (name, ...args) => suite ?? run(name, ...args);
  const issuanceApi = check('zatca-issuance-api');
  const interruption = check('zatca-failure-injection', mode);
  const issuance = check('zatca-issuance');
  const maintenance = check('maintenance');
  const dpapi = check('windows-dpapi');
  const identity = check('issuer-identity');
  const accounting = check('test');
  const migrations = check('migrations', mode);
  const c14n = check('zatca-c14n-vectors');
  const ksp = check('windows-ksp');
  const requirements = {
    'concurrent-issuance': [[issuanceApi, 'PASS: concurrent invoice requests preserve consecutive ICV/PIH']],
    'network-interruption': portalAcceptance ? ['sandbox', 'production'].flatMap(environment =>
      ['compliance', 'production'].map(stage => [interruption, `PASS: ${environment} ${stage} timeout restored without resubmission`]))
      : [[interruption, 'PASS: compliance timeout, SQLite rollback to DPAPI-only'],
        [interruption, 'PASS: production timeout, SQLite rollback to DPAPI-only']],
    'certificate-expiry': [[issuance, 'PASS: expired and revoked certificates block issuance before transport']],
    'backup-restore': [[maintenance, 'verified WAL backup restore'], [dpapi, 'PASS: Windows DPAPI store protects test keys, restores them']],
    'entity-isolation': [[paths, 'separate data, backup and credential paths'], [identity, 'owner-only local EGS profile, stable identity, VAT binding, and credential-to-issuer binding']],
    'accounting-regression': [[accounting, 'نجحت 30 مجموعة اختبارات'], [migrations, 'PASS: v28/v30 to v31 preserve populated rows, XML, journals'],
      [migrations, 'PASS: first sandbox invoice after v30 upgrade'], [c14n, 'PASS: C14N 1.1'], [ksp, 'PASS: production KSP secp256k1']],
  };
  if (portalAcceptance) {
    requirements['network-interruption'].push([dpapi, 'PASS: Windows DPAPI store protects test keys, restores them']);
    requirements['accounting-regression'].push(
      [run('commercial'), 'PASS: purchases, unit conversions, linked returns'],
      [run('inventory'), 'عدم تكرار الحركة والترقية'],
    );
  }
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
