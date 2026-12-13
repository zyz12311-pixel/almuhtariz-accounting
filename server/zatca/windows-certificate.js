import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function windowsRevocationReason(message, proof) {
  const { code, flags } = proof ?? {};
  if (typeof code !== 'string' || !code.startsWith('WINDOWS_CHAIN_')) return message;
  const detail = ` (Windows: ${flags || code})`;
  return message.endsWith(detail) ? message : message + detail;
}

export function windowsEvidenceFailure(result) {
  const flags = result.flags?.split(/,\s*/) ?? [];
  const sourceFlags = ['RevocationStatusUnknown', 'OfflineRevocation'];
  const onlyMissingEvidence = flags.length && flags.every(flag => flag === 'PartialChain' || sourceFlags.includes(flag));
  const state = onlyMissingEvidence && flags.includes('PartialChain') ? 'incomplete-chain' :
    onlyMissingEvidence || result.code === 'WINDOWS_CHAIN_TIMEOUT' ? 'verification-unavailable' : 'invalid-evidence';
  return { ...result, state, source: 'windows-chain' };
}

const checkChain = `
  $ErrorActionPreference = 'Stop'
  $leaf = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
    [Convert]::FromBase64String($env:ALMUHTARIZ_PUBLIC_CERTIFICATE))
  $chain = [Security.Cryptography.X509Certificates.X509Chain]::new()
  try {
    $chain.ChainPolicy.RevocationMode = 'Online'
    $chain.ChainPolicy.RevocationFlag = 'ExcludeRoot'
    $chain.ChainPolicy.VerificationFlags = 'NoFlag'
    $chain.ChainPolicy.UrlRetrievalTimeout = [TimeSpan]::FromSeconds(8)
    $valid = $chain.Build($leaf)
    $flags = @($chain.ChainStatus | ForEach-Object { $_.Status })
    if ($chain.ChainElements.Count -gt 1) {
      if ($valid -and $flags.Count -eq 0) { 'valid'; return }
      $leafFlags = @($chain.ChainElements[0].ChainElementStatus | ForEach-Object { $_.Status })
      if ($flags.Count -eq 1 -and $flags[0] -eq 'Revoked' -and $leafFlags.Count -eq 1 -and $leafFlags[0] -eq 'Revoked') {
        'revoked'; return
      }
    }
    $flags -join ', '
  } finally {
    $chain.Dispose()
    $leaf.Dispose()
  }
`;

export async function verifyWindowsCertificate(leaf) {
  if (process.platform !== 'win32') return { state: 'unknown', code: 'WINDOWS_UNAVAILABLE' };
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', checkChain], {
      env: { ...process.env, ALMUHTARIZ_PUBLIC_CERTIFICATE: leaf.raw.toString('base64') },
      timeout: 15_000, maxBuffer: 4096, windowsHide: true,
    });
    const result = stdout.trim();
    if (result === 'valid' || result === 'revoked') return { state: result, source: 'windows-chain' };
    const flags = /^[a-zA-Z, ]{1,512}$/.test(result) ? result : undefined;
    return { state: 'unknown', code: 'WINDOWS_CHAIN_UNVERIFIED', flags };
  } catch (error) {
    return { state: 'unknown', code: error.killed ? 'WINDOWS_CHAIN_TIMEOUT' : 'WINDOWS_CHAIN_ERROR' };
  }
}
