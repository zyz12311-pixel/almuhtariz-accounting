import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { loadEcdsaPrivateKey } from './node-crypto.js';
import { generateKey, getKeyMetadata, deleteKey, isKeyExportable, WindowsKspError } from './windows-ksp.js';

const activeStores = new WeakSet();

export class IssuerKeyConflict extends Error {
  constructor(message) { super(message); this.status = 409; }
}

function publicKeyDetails(privateKeyPem) {
  const privateKey = loadEcdsaPrivateKey(privateKeyPem).nodeKey;
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return {
    fingerprint: createHash('sha256').update(publicKey).digest('hex'),
    publicKey: publicKey.toString('base64'),
  };
}

export async function getIssuerKeyStatus(store, issuerId) {
  if (!store) return { available: false, configured: false, state: 'unavailable', fingerprint: null, generated_at: null };
  if (!issuerId) return { available: true, configured: false, state: 'identity_required', fingerprint: null, generated_at: null };
  if (!store.has()) return { available: true, configured: false, state: 'missing', fingerprint: null, generated_at: null };
  const value = await store.load();
  if (value.issuer_id !== issuerId) return { available: true, configured: false, state: 'identity_mismatch', fingerprint: null, generated_at: null };
  
  // Check for new KSP format
  const hasKeyMetadata = value.key_id && value.key_provider && value.public_key_pem;
  if (hasKeyMetadata) {
    try {
      const spki = createPublicKey(value.public_key_pem).export({ format: 'der', type: 'spki' });
      const fingerprint = createHash('sha256').update(spki).digest('hex');
      return { available: true, configured: true, state: 'generated', fingerprint, generated_at: value.key_generated_at || null };
    } catch {
      return { available: true, configured: false, state: 'invalid', fingerprint: null, generated_at: value.key_generated_at || null, error: 'تعذر قراءة المفتاح المحفوظ؛ أوقف التهيئة وراجع مخزن DPAPI' };
    }
  }
  
  // Fallback to legacy private_key_pem format
  if (typeof value.private_key_pem === 'string' && value.private_key_pem) {
    try {
      const details = publicKeyDetails(value.private_key_pem);
      return { available: true, configured: true, state: 'generated', fingerprint: details.fingerprint, generated_at: value.key_generated_at || null };
    } catch {
      return { available: true, configured: false, state: 'invalid', fingerprint: null, generated_at: value.key_generated_at || null, error: 'تعذر قراءة المفتاح القديم؛ أوقف التهيئة وراجع مخزن DPAPI' };
    }
  }
  
  return { available: true, configured: false, state: 'missing', fingerprint: null, generated_at: null };
}

export async function generateAndStoreIssuerKey(store, issuerId, environment) {
  if (!store || typeof store.has !== 'function' || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw new TypeError('مخزن مفاتيح وحدة الإصدار غير جاهز');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(issuerId || '')) {
    throw new TypeError('معرّف ملف وحدة الإصدار غير صالح');
  }
  if (activeStores.has(store)) throw new IssuerKeyConflict('يجري توليد مفتاح لهذه الوحدة؛ انتظر انتهاء العملية');
  activeStores.add(store);
  try {
    const existing = store.has() ? await store.load() : null;
    // Check for existing key in either format
    const hasExistingKey = existing && (existing.issuer_id !== issuerId || existing.key_id || existing.private_key_pem || existing.certificate_pem);
    if (hasExistingKey) {
      throw new IssuerKeyConflict('يوجد مخزن أو مفتاح مرتبط؛ لم يُستبدل أي مفتاح');
    }
    
    // Windows KSP is preferred; software keys must use the ZATCA curve.
    const keyName = `Almuhtariz-Issuer-${issuerId}`;
    let keyMetadata;
    try {
      await generateKey(keyName, {production: environment === 'production'});
      keyMetadata = await getKeyMetadata(keyName);
      if (environment === 'production' && await isKeyExportable(keyName)) {
        await deleteKey(keyName);
        throw new Error('Production key export policy is invalid');
      }
    } catch (error) {
      if (!(error instanceof WindowsKspError)) throw error;
    }
    
    const generatedAt = new Date().toISOString();
    const saveData = {
      ...(existing || {}),
      issuer_id: issuerId,
      key_generated_at: generatedAt,
    };
    
    if (keyMetadata && keyMetadata.keyCurve === 'secp256k1') {
      saveData.key_id = keyName;
      saveData.key_provider = keyMetadata.keyProvider;
      saveData.key_algorithm = keyMetadata.keyAlgorithm;
      saveData.key_curve = keyMetadata.keyCurve;
      saveData.public_key_pem = keyMetadata.publicKeyPem;
      saveData.key_fingerprint = keyMetadata.fingerprint;
    } else {
      if (keyMetadata) {
        try { await deleteKey(keyName); } catch {}
      }
      // KSP مفتاحه غير secp256k1 أو غير متاح - لا يُسمح بالانتقال الصامت إلى مفتاح قابل للتصدير في بيئة الإنتاج
      if (environment === 'production') {
        throw new Error('مفتاح KSP غير متوافق مع secp256k1 في بيئة الإنتاج');
      }
      // Legacy format - store private key (for backward compatibility only)
      const pair = generateKeyPairSync('ec', {
        namedCurve: 'secp256k1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'der' },
      });
      const details = publicKeyDetails(pair.privateKey);
      saveData.private_key_pem = pair.privateKey;
      saveData.key_fingerprint = details.fingerprint;
      saveData.key_provider = 'Software';
      saveData.key_algorithm = 'ECDSA';
      saveData.key_curve = 'secp256k1';
      saveData.public_key_pem = `-----BEGIN PUBLIC KEY-----\n${details.publicKey.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----\n`;
    }
    
    await store.save(saveData);
    
    return { fingerprint: saveData.key_fingerprint, generated_at: generatedAt, algorithm: 'ECDSA-secp256k1-SHA256' };
  } finally {
    activeStores.delete(store);
  }
}

export async function generateAndStoreRenewalKey(store,issuerId,environment){
  if(!store||typeof store.has!=='function'||typeof store.load!=='function'||typeof store.save!=='function'){
    throw new TypeError('store not ready');
  }
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(issuerId||'')){
    throw new TypeError('invalid issuer id');
  }
  if(activeStores.has(store))throw new IssuerKeyConflict('key generation in progress');
  activeStores.add(store);
  try{
    const existing=store.has()?await store.load():null;
    if(!existing||existing.issuer_id!==issuerId||(!existing.key_id&&!existing.private_key_pem)){
      throw new IssuerKeyConflict('issuer key not found');
    }
    const keyName = 'Almuhtariz-Renewal-' + issuerId + '-' + randomUUID();
    const generatedAt = new Date().toISOString();
    const saveData = {
      ...existing,
      renewal_key_generated_at: generatedAt,
      renewal_key_id: undefined,
      renewal_key_pem: undefined,
    };
    let keyMetadata;
    try {
      await generateKey(keyName, {production: environment === 'production'});
      keyMetadata = await getKeyMetadata(keyName);
      if (environment === 'production' && await isKeyExportable(keyName)) {
        await deleteKey(keyName);
        throw new Error('Production key export policy is invalid');
      }
    } catch (error) {
      if (!(error instanceof WindowsKspError)) throw error;
    }
    if (keyMetadata && keyMetadata.keyCurve === 'secp256k1') {
      saveData.renewal_key_id = keyName;
      saveData.renewal_key_provider = keyMetadata.keyProvider;
      saveData.renewal_key_algorithm = keyMetadata.keyAlgorithm;
      saveData.renewal_key_curve = 'secp256k1';
      saveData.renewal_public_key_pem = keyMetadata.publicKeyPem;
      saveData.renewal_key_fingerprint = keyMetadata.fingerprint;
    } else {
      if (keyMetadata) {
        try { await deleteKey(keyName); } catch {}
      }
      // KSP مفتاحه غير secp256k1 أو غير متاح - لا يُسمح بالانتقال الصامت إلى PEM في الإنتاج
      if (environment === 'production') {
        throw new Error('مفتاح التجديد من KSP غير متوافق مع secp256k1 في بيئة الإنتاج');
      }
      const pair=generateKeyPairSync('ec',{
        namedCurve:'secp256k1',
        privateKeyEncoding:{type:'pkcs8',format:'pem'},
        publicKeyEncoding:{type:'spki',format:'der'},
      });
      const details=publicKeyDetails(pair.privateKey);
      if(!Buffer.from(pair.publicKey).equals(Buffer.from(details.publicKey,'base64'))){
        throw new Error('ECDSA key mismatch');
      }
      saveData.renewal_key_pem=pair.privateKey;
      saveData.renewal_key_fingerprint=details.fingerprint;
      saveData.renewal_key_provider='Software';
      saveData.renewal_key_algorithm='ECDSA';
      saveData.renewal_key_curve='secp256k1';
      saveData.renewal_public_key_pem='-----BEGIN PUBLIC KEY-----\n'+details.publicKey.match(/.{1,64}/g).join('\n')+'\n-----END PUBLIC KEY-----\n';
    }
    await store.save(saveData);
    return{fingerprint: saveData.renewal_key_fingerprint,generated_at:generatedAt,algorithm:'ECDSA-secp256k1-SHA256'};
  }finally{
    activeStores.delete(store);
  }
}

export async function applyRenewalKey(store,issuerId){
  if(!store||typeof store.has!=='function'||typeof store.load!=='function'||typeof store.save!=='function'){
    throw new TypeError('مخزن مفاتيح وحدة الإصدار غير جاهز');
  }
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(issuerId||'')){
    throw new TypeError('معرّف ملف وحدة الإصدار غير صالح');
  }
  const existing=store.has()?await store.load():null;
  if(!existing||existing.issuer_id!==issuerId||!existing.renewal_key_pem){
    throw new IssuerKeyConflict('مفتاح تجديد غير موجود للتطبيق');
  }
  await store.save({
    ...existing,
    private_key_pem:existing.renewal_key_pem,
    key_generated_at:existing.renewal_key_generated_at,
    renewal_key_pem:undefined,
    renewal_key_generated_at:undefined,
  });
  const details=publicKeyDetails(existing.renewal_key_pem);
  return{fingerprint:details.fingerprint,generated_at:existing.renewal_key_generated_at,algorithm:'ECDSA-secp256k1-SHA256'};
}

export async function deleteIssuerKey(store, issuerId) {
  if (!store || typeof store.has !== 'function' || typeof store.load !== 'function' || typeof store.save !== 'function') {
    throw new TypeError('مخزن مفاتيح وحدة الإصدار غير جاهز');
  }
  if (!store.has()) return { deleted: false, reason: 'no_store' };
  const value = await store.load();
  if (value.issuer_id !== issuerId) return { deleted: false, reason: 'identity_mismatch' };
  
  // Delete KSP key if present
  if (value.key_id) {
    try {
      await deleteKey(value.key_id);
    } catch (error) {
      if (error instanceof WindowsKspError) {
        throw new Error(`فشل حذف المفتاح من الوحدة الأمنية: ${error.message}`);
      }
      throw error;
    }
  }
  
  await store.save({
    ...value,
    key_id: null,
    key_provider: null,
    key_algorithm: null,
    key_curve: null,
    public_key_pem: null,
    key_fingerprint: null,
    key_generated_at: null,
    private_key_pem: null,
  });
  
  return { deleted: true };
}
