import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseSdkResult } from './sdk-result.js';

const run = promisify(execFile);
export async function checkOfficialSdkConfiguration() {
  const configPath = process.env.ZATCA_SDK_COMMAND_CONFIG;
  if (!configPath) {
    const sdk = path.resolve(process.env.ZATCA_SDK_HOME || fileURLToPath(new URL('../../runtime/zatca-sdk/', import.meta.url)));
    const cwd = path.join(sdk, 'Apps');
    const jar = path.join(cwd, 'zatca-einvoicing-sdk-238-R3.4.8.jar');
    const executable = process.env.ZATCA_JAVA || fileURLToPath(new URL('../../runtime/java/bin/java.exe', import.meta.url));
    const defaults = JSON.parse(await fs.readFile(path.join(sdk, 'Configuration', 'defaults.json'), 'utf8'));
    const sdkSettings = Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, path.resolve(cwd, value)]));
    await Promise.all([executable, jar, ...Object.values(sdkSettings)].map(file => fs.access(file)));
    return { executable, cwd, arguments: ['-Dfile.encoding=UTF-8', '-jar', jar, '-validate', '-invoice', '{invoice}'], sdkSettings };
  }
  if (!path.isAbsolute(configPath)) throw new Error('اضبط ZATCA_SDK_COMMAND_CONFIG على مسار إعداد SDK الرسمي');
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  if (!path.isAbsolute(config.executable || '') || !Array.isArray(config.arguments) ||
      config.arguments.some(a => typeof a !== 'string') || !config.arguments.some(a => a.includes('{invoice}'))) {
    throw new Error('إعداد SDK الرسمي غير صالح');
  }
  await fs.access(config.executable);
  if(config.cwd)await fs.access(config.cwd);
  if(config.sdkConfig)await fs.access(config.sdkConfig);
  return config;
}
export async function validateWithOfficialSdk(xml, { operation } = {}) {
  const config = await checkOfficialSdkConfiguration();
  const env = { ...process.env };
  if (config.sdkConfig) {
    if (!path.isAbsolute(config.sdkConfig)) throw new Error('SDK_CONFIG must be absolute');
    env.SDK_CONFIG = config.sdkConfig;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'almuhtariz-sdk-'));
  try {
    if (config.sdkSettings) {
      env.SDK_CONFIG = path.join(dir, 'config.json');
      await fs.writeFile(env.SDK_CONFIG, JSON.stringify(config.sdkSettings), { mode: 0o600 });
    }
    const invoice = path.join(dir, 'invoice.xml');
    const bytes = Buffer.from(xml, 'utf8');
    await fs.writeFile(invoice, bytes, { mode: 0o600 });
    const args = config.arguments.map(a => a.replaceAll('{invoice}', invoice));
    const result = await run(config.executable, args, { cwd: config.cwd || path.dirname(config.executable), env, encoding: 'utf8', shell: false, timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    const validation = parseSdkResult(result.stdout + '\n' + result.stderr, { exitCode: 0 });
    if (!validation.passed || !(await fs.readFile(invoice)).equals(bytes)) throw new Error('فشل التحقق الرسمي من XML');
    return { ...validation, xmlSha256: createHash('sha256').update(bytes).digest('base64'), operation, validatedAt: new Date().toISOString() };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
