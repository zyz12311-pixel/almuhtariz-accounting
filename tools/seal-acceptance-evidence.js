import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { acceptanceRuntimeDigest, verifyInstalledEngineeringEvidence } from '../server/compliance-acceptance.js';

const [reportFile, keyFile, outputFile] = process.argv.slice(2);
if (reportFile === '--runtime-digest') {
  console.log(acceptanceRuntimeDigest());
} else if (reportFile === '--verify-installer-bundle') {
  verifyInstalledEngineeringEvidence();
} else {
  const installerBundle = keyFile === '--installer-bundle';
  if (!reportFile || !keyFile || (!installerBundle && !outputFile)) {
    throw new Error('Usage: node tools/seal-acceptance-evidence.js --runtime-digest | --verify-installer-bundle | <report.json> --installer-bundle | <report.json> <reviewer-key.pem> <output.json>');
  }
  const payload = fs.readFileSync(reportFile, 'utf8');
  const report = JSON.parse(payload);
  if (report.environment !== 'isolated' || report.runtimeDigest !== acceptanceRuntimeDigest() || !report.items) {
    throw new Error('Evidence must come from an isolated run of this exact application build');
  }
  const bundle = installerBundle ? generateKeyPairSync('ed25519') : null;
  const key = bundle?.privateKey ?? createPrivateKey(fs.readFileSync(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 review key is required');
  const signature = sign(null, Buffer.from(payload, 'utf8'), key).toString('base64');
  const directory = path.dirname(reportFile);
  if (bundle) {
    fs.writeFileSync(path.join(directory, 'public-key.pem'), bundle.publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
  }
  const destination = installerBundle ? path.join(directory, 'signed-report.json') : outputFile;
  fs.writeFileSync(destination, JSON.stringify({ payload, signature }, null, 2) + '\n', { flag: 'wx' });
}
