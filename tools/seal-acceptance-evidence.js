import fs from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import { acceptanceRuntimeDigest } from '../server/compliance-acceptance.js';

const [reportFile, keyFile, outputFile] = process.argv.slice(2);
if (reportFile === '--runtime-digest') {
  console.log(acceptanceRuntimeDigest());
} else {
  if (!reportFile || !keyFile || !outputFile) {
    throw new Error('Usage: node tools/seal-acceptance-evidence.js --runtime-digest or <report.json> <reviewer-key.pem> <output.json>');
  }
  const payload = fs.readFileSync(reportFile, 'utf8');
  const report = JSON.parse(payload);
  if (report.environment !== 'isolated' || report.runtimeDigest !== acceptanceRuntimeDigest() || !report.items) {
    throw new Error('Evidence must come from an isolated run of this exact application build');
  }
  const key = createPrivateKey(fs.readFileSync(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('An Ed25519 review key is required');
  const signature = sign(null, Buffer.from(payload, 'utf8'), key).toString('base64');
  fs.writeFileSync(outputFile, JSON.stringify({ payload, signature }, null, 2) + '\n', { flag: 'wx' });
}
