'use strict';

/**
 * Cloud Functions del panel admin de StockPOS.
 *
 * Endpoints (región us-central1):
 *  - issueLicense   POST  { email, type, plan, days?, machineId?, dueDate? } → { licenseId, token }
 *  - listLicenses   GET                                     → { licenses: [...] }
 *  - updateLicense  POST  { licenseId, patch: { blocked?, paymentStatus?, dueDate?, status?, plan? } }
 *
 * Todas exigen un ID token de Firebase Auth de un administrador: usuario con
 * custom claim `admin: true` o email dentro de ADMIN_EMAILS (coma separados).
 *
 * La clave privada Ed25519 llega por secreto (LICENSE_PRIVATE_KEY); nunca se
 * empaqueta en la app ni se expone al navegador.
 */

const crypto = require('crypto');
const admin = require('firebase-admin');
const { onRequest } = require('firebase-functions/v2/https');
const logger = require('firebase-functions/logger');

const {
  ValidationError,
  normalizeIssueInput,
  buildPayload,
  signToken,
  firestoreFields,
  normalizeUpdateInput,
} = require('./core');

admin.initializeApp();

const REGION = 'us-central1';

const OPTIONS = {
  region: REGION,
  cors: true,
  secrets: ['LICENSE_PRIVATE_KEY'],
};

function adminEmails() {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

async function requireAdmin(req, res) {
  const header = req.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    res.status(401).json({ error: 'Falta el token de sesión' });
    return null;
  }
  let token;
  try {
    token = await admin.auth().verifyIdToken(match[1]);
  } catch (error) {
    logger.warn('Token inválido', error.message);
    res.status(401).json({ error: 'Sesión inválida o vencida. Volvé a iniciar sesión.' });
    return null;
  }

  const email = (token.email || '').toLowerCase();
  const isAdmin = token.admin === true || (email !== '' && adminEmails().includes(email));
  if (!isAdmin) {
    res.status(403).json({ error: `El usuario ${token.email || token.uid} no es administrador` });
    return null;
  }
  return token;
}

function fail(res, error) {
  if (error instanceof ValidationError) {
    res.status(400).json({ error: error.message });
    return;
  }
  logger.error('Error inesperado', error);
  res.status(500).json({ error: 'Error interno del servidor' });
}

exports.issueLicense = onRequest(OPTIONS, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido' });
    return;
  }
  const adminToken = await requireAdmin(req, res);
  if (!adminToken) return;

  try {
    const data = normalizeIssueInput(req.body || {});
    const licenseId = crypto.randomUUID();
    const payload = buildPayload(data, licenseId);
    const token = signToken(payload, process.env.LICENSE_PRIVATE_KEY);

    await admin.firestore()
      .collection('licenses')
      .doc(licenseId)
      .set(firestoreFields(payload, data, adminToken.email || null));

    logger.info('Licencia emitida', { licenseId, email: payload.email, plan: data.plan });
    res.status(201).json({ licenseId, token, payload });
  } catch (error) {
    fail(res, error);
  }
});

exports.listLicenses = onRequest(OPTIONS, async (req, res) => {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Método no permitido' });
    return;
  }
  const adminToken = await requireAdmin(req, res);
  if (!adminToken) return;

  try {
    const snapshot = await admin.firestore()
      .collection('licenses')
      .orderBy('createdAt', 'desc')
      .limit(300)
      .get();

    const licenses = snapshot.docs.map((doc) => {
      const data = doc.data() || {};
      return {
        licenseId: doc.id,
        email: data.email || null,
        type: data.type || null,
        machineId: data.machineId || null,
        plan: data.plan || null,
        status: data.status || null,
        blocked: data.blocked === true,
        paymentStatus: data.paymentStatus || null,
        expiresAt: data.expiresAt || null,
        dueDate: data.dueDate || null,
        createdAt: data.createdAt || null,
      };
    });

    res.json({ licenses });
  } catch (error) {
    fail(res, error);
  }
});

exports.updateLicense = onRequest(OPTIONS, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Método no permitido' });
    return;
  }
  const adminToken = await requireAdmin(req, res);
  if (!adminToken) return;

  try {
    const licenseId = typeof req.body?.licenseId === 'string' ? req.body.licenseId.trim() : '';
    if (!licenseId) throw new ValidationError('Falta licenseId');

    const patch = normalizeUpdateInput(req.body?.patch || {});
    patch.updatedAt = new Date().toISOString();
    patch.updatedBy = adminToken.email || null;

    const ref = admin.firestore().collection('licenses').doc(licenseId);
    const doc = await ref.get();
    if (!doc.exists) {
      res.status(404).json({ error: 'Licencia inexistente' });
      return;
    }
    await ref.update(patch);
    logger.info('Licencia actualizada', { licenseId, patch, by: adminToken.email });
    res.json({ ok: true, licenseId, patch });
  } catch (error) {
    fail(res, error);
  }
});
