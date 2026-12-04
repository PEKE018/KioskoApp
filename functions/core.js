'use strict';

/**
 * Núcleo de emisión de licencias para el panel admin (Cloud Functions).
 *
 * Replica el formato del token de scripts/generate-license.js: la app verifica
 * la firma Ed25519 con la clave pública embebida, así que el payload y la firma
 * tienen que ser byte a byte compatibles.
 *
 * La clave privada NO vive acá: llega como secreto (LICENSE_PRIVATE_KEY).
 */

const crypto = require('crypto');

const LICENSE_TYPES = ['trial', 'basic', 'pro', 'enterprise'];
const PLANS = ['perpetual', 'subscription'];

const FEATURES_BY_TYPE = {
  trial: ['pos', 'stock', 'customers'],
  basic: ['pos', 'stock', 'customers', 'backup'],
  pro: ['pos', 'stock', 'customers', 'backup', 'reports', 'multiUser', 'customization'],
  enterprise: [
    'pos', 'stock', 'customers', 'backup', 'reports', 'multiUser', 'customization',
    'multiStore', 'cloudBackup', 'api',
  ],
};

class ValidationError extends Error {}

function featuresFor(type) {
  if (!FEATURES_BY_TYPE[type]) {
    throw new ValidationError(`Tipo inválido. Use: ${LICENSE_TYPES.join(' | ')}`);
  }
  return FEATURES_BY_TYPE[type];
}

function requireString(value, field, { max = 200 } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`Falta ${field}`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new ValidationError(`${field} supera ${max} caracteres`);
  }
  return trimmed;
}

function optionalIsoDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ValidationError(`${field} inválida`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ValidationError(`${field} inválida`);
  return date.toISOString();
}

/**
 * Valida y normaliza los datos que manda el panel.
 * Devuelve { email, type, plan, days, machineId, dueDate, paymentStatus, blocked }.
 */
function normalizeIssueInput(input = {}, now = new Date()) {
  const email = requireString(input.email, 'email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError('Email inválido');
  }

  const type = input.type || 'pro';
  featuresFor(type);

  const plan = input.plan || 'perpetual';
  if (!PLANS.includes(plan)) {
    throw new ValidationError(`Plan inválido. Use: ${PLANS.join(' | ')}`);
  }

  let days = null;
  if (plan === 'subscription') {
    days = Number.parseInt(input.days, 10);
    if (!Number.isFinite(days) || days <= 0) {
      throw new ValidationError('Con plan suscripción hay que indicar los días (mayor a 0)');
    }
  }

  const machineId = input.machineId ? requireString(input.machineId, 'machineId', { max: 64 }) : 'ANY';
  const dueDate = optionalIsoDate(input.dueDate, 'dueDate');

  const paymentStatus = input.paymentStatus === 'unpaid' || input.paymentStatus === 'paid'
    ? input.paymentStatus
    : (plan === 'perpetual' ? 'paid' : 'unpaid');

  return {
    email,
    type,
    plan,
    days,
    machineId,
    dueDate,
    paymentStatus,
    blocked: input.blocked === true,
    now,
  };
}

/**
 * Payload firmado. Debe mantener el mismo shape que scripts/generate-license.js.
 */
function buildPayload(data, licenseId) {
  const nowIso = data.now.toISOString();
  const expiresAt = data.plan === 'perpetual'
    ? null
    : new Date(data.now.getTime() + data.days * 24 * 60 * 60 * 1000).toISOString();

  return {
    licenseId,
    email: data.email,
    type: data.type,
    machineId: data.machineId,
    activatedAt: nowIso,
    expiresAt,
    features: featuresFor(data.type),
    issuedAt: nowIso,
  };
}

function signToken(payload, privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.sign(null, Buffer.from(payloadB64, 'base64url'), privateKey);
  return `${payloadB64}.${signature.toString('base64url')}`;
}

/** Verificación local (tests): la app hace lo mismo con su clave pública embebida. */
function verifyToken(token, publicKeyPem) {
  const [payloadB64, signatureB64] = String(token).split('.');
  if (!payloadB64 || !signatureB64) throw new Error('Token malformado');
  const valid = crypto.verify(
    null,
    Buffer.from(payloadB64, 'base64url'),
    crypto.createPublicKey(publicKeyPem),
    Buffer.from(signatureB64, 'base64url')
  );
  if (!valid) throw new Error('Firma inválida');
  return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
}

/** Documento de Firestore que lee la app en el phone-home + datos para el panel. */
function firestoreFields(payload, data, issuedBy) {
  return {
    licenseId: payload.licenseId,
    email: payload.email,
    type: payload.type,
    machineId: payload.machineId,
    status: 'active',
    expiresAt: payload.expiresAt,
    createdAt: payload.issuedAt,
    dueDate: data.dueDate,
    blocked: data.blocked,
    paymentStatus: data.paymentStatus,
    plan: data.plan,
    issuedBy: issuedBy || null,
  };
}

/** Campos que el panel puede editar después de emitir. */
const EDITABLE_FIELDS = ['blocked', 'paymentStatus', 'dueDate', 'status', 'plan'];

function normalizeUpdateInput(input = {}) {
  const patch = {};
  for (const [key, value] of Object.entries(input)) {
    if (!EDITABLE_FIELDS.includes(key)) {
      throw new ValidationError(`Campo no editable: ${key}`);
    }
    if (key === 'blocked') {
      if (typeof value !== 'boolean') throw new ValidationError('blocked debe ser booleano');
      patch.blocked = value;
    } else if (key === 'paymentStatus') {
      if (value !== 'paid' && value !== 'unpaid') throw new ValidationError('paymentStatus inválido');
      patch.paymentStatus = value;
    } else if (key === 'status') {
      if (value !== 'active' && value !== 'revoked') throw new ValidationError('status inválido');
      patch.status = value;
    } else if (key === 'plan') {
      if (!PLANS.includes(value)) throw new ValidationError('plan inválido');
      patch.plan = value;
    } else if (key === 'dueDate') {
      patch.dueDate = optionalIsoDate(value, 'dueDate');
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new ValidationError('No hay campos para actualizar');
  }
  return patch;
}

module.exports = {
  LICENSE_TYPES,
  PLANS,
  ValidationError,
  featuresFor,
  normalizeIssueInput,
  buildPayload,
  signToken,
  verifyToken,
  firestoreFields,
  normalizeUpdateInput,
  EDITABLE_FIELDS,
};
