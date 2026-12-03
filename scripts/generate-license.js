#!/usr/bin/env node
/**
 * Generador de licencias StockPOS (Ed25519).
 *
 * Uso:
 *   node scripts/generate-license.js --email cliente@ejemplo.com --type pro --machine ANY --days 365
 *   node scripts/generate-license.js --email cliente@ejemplo.com --type basic --machine <machineId> --perpetual
 *
 * Clave privada: por defecto .license-keys/private.pem (gitignored).
 * Override con env PRIV_KEY_PATH o --key.
 *
 * Salida: token firmado (una línea). Cópialo y entrégalo al cliente para que lo
 * pegue en "Activar licencia".
 *
 * Opcionalmente registra la licencia en Firestore si se pasan FIREBASE_PROJECT_ID,
 * FIREBASE_API_KEY y --register.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[key] = next; i++; }
      else { args[key] = true; }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

const email = args.email;
const type = args.type || 'basic';
const machineId = args.machine || 'ANY';
const perpetual = !!args.perpetual;
const dueDate = args.due || null;
const plan = args.plan || (perpetual ? 'perpetual' : 'subscription');
const blocked = !!args.blocked;
const days = args.days ? parseInt(args.days, 10) : null;
const keyPath = args.key || process.env.PRIV_KEY_PATH || path.join(process.cwd(), '.license-keys', 'private.pem');
const register = !!args.register;

if (!email) {
  console.error('Falta --email');
  process.exit(1);
}
if (!['trial', 'basic', 'pro', 'enterprise'].includes(type)) {
  console.error('Tipo inválido. Use: trial | basic | pro | enterprise');
  process.exit(1);
}
if (!perpetual && (!days || days <= 0)) {
  console.error('Especifique --days N o --perpetual');
  process.exit(1);
}

if (!fs.existsSync(keyPath)) {
  console.error(`Clave privada no encontrada: ${keyPath}`);
  console.error('Generá las claves con: node -e "const c=require(\'crypto\');const k=c.generateKeyPairSync(\'ed25519\');require(\'fs\').writeFileSync(\'.license-keys/private.pem\',k.privateKey.export({type:\'pkcs8\',format:\'pem\'}));require(\'fs\').writeFileSync(\'.license-keys/public.pem\',k.publicKey.export({type:\'spki\',format:\'pem\'}));"');
  process.exit(1);
}

const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
const privateKey = crypto.createPrivateKey(privateKeyPem);

const now = new Date();
const expiresAt = perpetual ? null : new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

const features = [];
if (type === 'enterprise' || type === 'pro' || type === 'basic') features.push('pos', 'stock', 'customers', 'backup');
if (type === 'enterprise' || type === 'pro') features.push('reports', 'multiUser', 'customization');
if (type === 'enterprise') features.push('multiStore', 'cloudBackup', 'api');
if (type === 'trial') features.push('pos', 'stock', 'customers');

const licenseId = require('crypto').randomUUID();

const payload = {
  licenseId,
  email,
  type,
  machineId,
  activatedAt: now.toISOString(),
  expiresAt,
  features,
  issuedAt: now.toISOString(),
};

const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
const signature = crypto.sign(null, Buffer.from(payloadB64, 'base64url'), privateKey);
const signatureB64 = signature.toString('base64url');
const token = `${payloadB64}.${signatureB64}`;

console.log('\n=== LICENCIA GENERADA ===');
console.log('License ID:', licenseId);
console.log('Email:', email);
console.log('Tipo:', type);
console.log('Machine:', machineId);
console.log('Expira:', expiresAt || 'PERPETUA');
console.log('Features:', features.join(', '));
console.log('\nTOKEN (copiar completo, una sola línea):');
console.log(token);
console.log('');

// Registro opcional en Firestore
if (register) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const apiKey = process.env.FIREBASE_API_KEY;
  if (!projectId || !apiKey) {
    console.error('Para --register, defina FIREBASE_PROJECT_ID y FIREBASE_API_KEY en el entorno.');
    process.exit(1);
  }
  (async () => {
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/licenses/${licenseId}?key=${apiKey}`;
      const body = {
        fields: {
          licenseId: { stringValue: licenseId },
          email: { stringValue: email },
          type: { stringValue: type },
          machineId: { stringValue: machineId },
          status: { stringValue: 'active' },
          expiresAt: expiresAt ? { stringValue: expiresAt } : { nullValue: null },
          createdAt: { stringValue: now.toISOString() },
          dueDate: dueDate ? { stringValue: new Date(dueDate).toISOString() } : { nullValue: null },
          blocked: { booleanValue: blocked },
          paymentStatus: { stringValue: 'unpaid' },
          plan: { stringValue: plan },
        },
      };
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        console.error('Error registrando en Firestore:', res.status, await res.text());
        process.exit(1);
      }
      console.log('Registrado en Firestore: OK');
    } catch (e) {
      console.error('Error de red registrando:', e.message);
      process.exit(1);
    }
  })();
}
