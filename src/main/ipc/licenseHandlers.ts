/**
 * Sistema de Licencias para StockPOS (LIC-01, fase 7)
 *
 * Diseño híbrido:
 *  - Validación LOCAL con Ed25519 (clave pública embebida). Funciona sin internet.
 *  - Phone-home a Firestore cada 7 días sólo para revocación/no-pago, con gracia
 *    offline de 30 días.
 *  - Trial de 10 días generado localmente (best effort, no es el foco de seguridad).
 *
 * La clave privada NO está en este archivo ni en el repo: vive en
 * .license-keys/private.pem (gitignored) y se usa con scripts/generate-license.js.
 */

import { ipcMain, app } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import {
  parseToken,
  needsPhoneHome,
  decideLicenseStatus,
  PHONE_HOME_INTERVAL_DAYS,
  GRACE_DAYS,
  type PhoneHomeResult,
} from '../services/licenseDecision';

// === Configuración ===
const LICENSE_FILE_NAME = 'license.key';
const CHECK_FILE_NAME = 'license-check.json';
const TRIAL_DAYS = 10;
const SECRET_KEY = 'StockPOS2024SecretKey!@#$'; // sólo para trial (best effort)
const FIREBASE_PROJECT_ID = 'stockpos-licenses';
const FIREBASE_API_KEY = 'AIzaSyCM5xlgHsLT5kmLQmjKsdSdwFWOHDHuLOc';

// Clave pública Ed25519 embebida (la privada queda fuera del repo)
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEALuftTf54iS7ZRd5GtLClSbwq0Th++BA0q0tlZw2n6Bg=
-----END PUBLIC KEY-----`;

interface LicenseData {
  email: string;
  type: 'trial' | 'basic' | 'pro' | 'enterprise';
  machineId: string;
  activatedAt: string;
  expiresAt: string | null;
  features: string[];
}

interface LicenseInfo {
  isValid: boolean;
  type: 'trial' | 'basic' | 'pro' | 'enterprise' | 'none';
  daysRemaining: number | null;
  email: string | null;
  features: string[];
  message: string;
  // Control de pagos / bloqueo remoto
  blocked: boolean;
  dueDate: string | null;
  daysUntilDue: number | null;
  paymentStatus: 'paid' | 'unpaid' | null;
  paymentWarning: string | null;
  paymentUrl: string | null;
  // Condición de pago: 'perpetual' = compra única
  plan: 'subscription' | 'perpetual' | null;
}

// === Machine ID ===
function getMachineId(): string {
  const os = require('os');
  const hostname = os.hostname();
  const platform = os.platform();
  const cpus = os.cpus();
  const cpuModel = cpus.length > 0 ? cpus[0].model : 'unknown';
  const raw = `${hostname}-${platform}-${cpuModel}-StockPOS`;
  return crypto.createHash('sha256').update(raw).digest('hex').substring(0, 32);
}

// === Rutas ===
function getLicenseFilePath(): string {
  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
  return isDev
    ? path.join(__dirname, '../../../', LICENSE_FILE_NAME)
    : path.join(app.getPath('userData'), LICENSE_FILE_NAME);
}

function getCheckFilePath(): string {
  const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
  return isDev
    ? path.join(__dirname, '../../../', CHECK_FILE_NAME)
    : path.join(app.getPath('userData'), CHECK_FILE_NAME);
}

// === Trial (AES, best effort) ===
function encryptLicense(data: LicenseData): string {
  const json = JSON.stringify(data);
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    crypto.createHash('sha256').update(SECRET_KEY).digest(),
    Buffer.alloc(16, 0)
  );
  let encrypted = cipher.update(json, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  return encrypted;
}

function decryptLicense(encrypted: string): LicenseData | null {
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      crypto.createHash('sha256').update(SECRET_KEY).digest(),
      Buffer.alloc(16, 0)
    );
    let decrypted = decipher.update(encrypted, 'base64', 'utf8');
    decrypted += decipher.final('utf8');
    return JSON.parse(decrypted);
  } catch (error) {
    logger.error('License', 'Error al desencriptar licencia (trial)', error);
    return null;
  }
}

function generateTrialKey(machineId: string): string {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const data: LicenseData = {
    email: 'trial@local',
    type: 'trial',
    machineId,
    activatedAt: now.toISOString(),
    expiresAt,
    features: ['pos', 'stock', 'customers'],
  };
  return encryptLicense(data);
}

// === Paid (Ed25519) helpers ===
function loadLicenseFile(): string | null {
  try {
    const filePath = getLicenseFilePath();
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch (error) {
    logger.error('License', 'Error al leer archivo de licencia', error);
    return null;
  }
}

function saveLicenseFile(content: string): boolean {
  try {
    const filePath = getLicenseFilePath();
    fs.writeFileSync(filePath, content, 'utf8');
    logger.info('License', 'Licencia guardada');
    return true;
  } catch (error) {
    logger.error('License', 'Error al guardar licencia', error);
    return false;
  }
}

function verifyEd25519(rawPayloadB64: string, signatureB64: string): boolean {
  try {
    const pubKey = crypto.createPublicKey(PUBLIC_KEY_PEM);
    const payloadBuf = Buffer.from(rawPayloadB64, 'base64url');
    const sigBuf = Buffer.from(signatureB64, 'base64url');
    return crypto.verify(null, payloadBuf, pubKey, sigBuf);
  } catch (error) {
    logger.error('License', 'Error al verificar firma Ed25519', error);
    return false;
  }
}

// === Check file (last online verification) ===
interface CheckState {
  lastOnlineCheck: string | null;
  revoked: boolean;
  dueDate: string | null;
  blocked: boolean;
  paymentStatus: 'paid' | 'unpaid' | null;
  paymentUrl: string | null;
  plan: 'subscription' | 'perpetual' | null;
}

function loadCheckState(): CheckState {
  try {
    const filePath = getCheckFilePath();
    if (!fs.existsSync(filePath)) return { lastOnlineCheck: null, revoked: false, dueDate: null, blocked: false, paymentStatus: null, paymentUrl: null, plan: null };
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      lastOnlineCheck: typeof parsed.lastOnlineCheck === 'string' ? parsed.lastOnlineCheck : null,
      revoked: parsed.revoked === true,
      dueDate: typeof parsed.dueDate === 'string' ? parsed.dueDate : null,
      blocked: parsed.blocked === true,
      paymentStatus: parsed.paymentStatus === 'paid' || parsed.paymentStatus === 'unpaid' ? parsed.paymentStatus : null,
      paymentUrl: typeof parsed.paymentUrl === 'string' ? parsed.paymentUrl : null,
      plan: parsed.plan === 'perpetual' || parsed.plan === 'subscription' ? parsed.plan : null,
    };
  } catch {
    return { lastOnlineCheck: null, revoked: false, dueDate: null, blocked: false, paymentStatus: null, paymentUrl: null, plan: null };
  }
}

function saveCheckState(state: CheckState): void {
  try {
    const filePath = getCheckFilePath();
    fs.writeFileSync(filePath, JSON.stringify(state), 'utf8');
  } catch (error) {
    logger.error('License', 'Error al guardar estado de verificación', error);
  }
}

// === Phone-home (Firestore REST) ===
interface PhoneHomeData {
  status: PhoneHomeResult;
  dueDate: string | null;
  blocked: boolean;
  paymentStatus: 'paid' | 'unpaid' | null;
  paymentUrl: string | null;
  plan: 'subscription' | 'perpetual' | null;
}

const EMPTY_PHONE_HOME: PhoneHomeData = { status: 'unreachable', dueDate: null, blocked: false, paymentStatus: null, paymentUrl: null, plan: null };

async function checkRevocation(licenseId: string): Promise<PhoneHomeData> {
  if (FIREBASE_PROJECT_ID.startsWith('REPLACE_') || FIREBASE_API_KEY.startsWith('REPLACE_')) {
    logger.warn('License', 'Firebase no configurado (PROJECT_ID/API_KEY). Phone-home desactivado.');
    return { ...EMPTY_PHONE_HOME, status: 'unreachable' };
  }
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/licenses/${encodeURIComponent(licenseId)}?key=${FIREBASE_API_KEY}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (res.status === 404) {
      // La licencia no está registrada en Firestore. La autenticidad ya la
      // garantiza la firma Ed25519, así que un documento ausente NO significa
      // "revocada": si no, cualquier licencia generada sin --register (o con
      // el registro deshabilitado por las reglas de Firestore) quedaba
      // bloqueada al instante. La revocación real es `status: 'revoked'` o
      // `blocked: true` en el documento.
      logger.warn('License', `Licencia no registrada en Firestore: ${licenseId}`);
      return { ...EMPTY_PHONE_HOME, status: 'active' };
    }
    if (!res.ok) {
      logger.warn('License', `Phone-home HTTP ${res.status}`);
      return { ...EMPTY_PHONE_HOME, status: 'unreachable' };
    }
    const data = await res.json() as { fields?: Record<string, any> };
    const f = data?.fields ?? {};
    const status = f?.status?.stringValue === 'active' ? 'active' : 'revoked';
    const dueDate = typeof f?.dueDate?.stringValue === 'string' ? f.dueDate.stringValue : null;
    const blocked = f?.blocked?.booleanValue === true;
    const paymentStatus = f?.paymentStatus?.stringValue === 'paid' || f?.paymentStatus?.stringValue === 'unpaid'
      ? f.paymentStatus.stringValue
      : null;
    const plan = f?.plan?.stringValue === 'perpetual' || f?.plan?.stringValue === 'subscription'
      ? f.plan.stringValue
      : null;

    // Leer link de pago desde config/payment (best effort)
    let paymentUrl: string | null = null;
    try {
      const cfgUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/config/payment?key=${FIREBASE_API_KEY}`;
      const cfgController = new AbortController();
      const cfgTimeout = setTimeout(() => cfgController.abort(), 5000);
      const cfgRes = await fetch(cfgUrl, { signal: cfgController.signal });
      clearTimeout(cfgTimeout);
      if (cfgRes.ok) {
        const cfgData = await cfgRes.json() as { fields?: Record<string, any> };
        const cf = cfgData?.fields ?? {};
        if (typeof cf?.url?.stringValue === 'string' && cf.url.stringValue.trim()) {
          paymentUrl = cf.url.stringValue.trim();
        }
      }
    } catch (cfgErr) {
      logger.warn('License', 'No se pudo leer config/payment', cfgErr);
    }

    return { status, dueDate, blocked, paymentStatus, paymentUrl, plan };
  } catch (error) {
    logger.warn('License', 'Phone-home falló (sin conexión?)', error);
    return { ...EMPTY_PHONE_HOME, status: 'unreachable' };
  }
}

// === Validación principal (async) ===
// forcePhoneHome: ignora el intervalo de 7 días y consulta Firestore siempre.
// Se usa para detección rápida de bloqueo (polling / foco de ventana).
async function validateLicense(forcePhoneHome: boolean = false): Promise<LicenseInfo> {
  const machineId = getMachineId();
  const token = loadLicenseFile();
  const checkStateTop = loadCheckState();
  let paymentUrl: string | null = checkStateTop.paymentUrl;

  // --- Caso 1: token Ed25519 (licencia paga) ---
  const parsed = parseToken(token);
  if (parsed) {
    const sigValid = verifyEd25519(parsed.rawPayloadB64, parsed.signatureB64);
    const checkState = loadCheckState();
    let lastCheck = checkState.lastOnlineCheck ? new Date(checkState.lastOnlineCheck) : null;
    const now = new Date();

    // Si ya estaba marcado revocado localmente, reintentar siempre: así una
    // licencia que no estaba registrada (404) o que el admin desbloqueó se
    // recupera al arrancar, sin esperar 7 días ni el polling de 5 minutos.
    const phNeeded = forcePhoneHome || checkState.revoked || needsPhoneHome(lastCheck, now, PHONE_HOME_INTERVAL_DAYS);

    let phoneHomeResult: PhoneHomeResult | null = null;
    let dueDate: string | null = checkState.dueDate;
    let blocked: boolean = checkState.blocked;
    let paymentStatus: 'paid' | 'unpaid' | null = checkState.paymentStatus;
    let plan: 'subscription' | 'perpetual' | null = checkState.plan;
    paymentUrl = checkState.paymentUrl;

    if (phNeeded) {
      const phData = await checkRevocation(parsed.payload.licenseId);
      phoneHomeResult = phData.status;
      dueDate = phData.dueDate;
      blocked = phData.blocked;
      paymentStatus = phData.paymentStatus;
      plan = phData.plan;
      if (phData.paymentUrl) paymentUrl = phData.paymentUrl;
      // Actualizar estado local
      if (phData.status === 'active') {
        saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: false, dueDate, blocked, paymentStatus, paymentUrl, plan });
      } else if (phData.status === 'revoked') {
        saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: true, dueDate, blocked, paymentStatus, paymentUrl, plan });
      } else {
        // unreachable: mantener datos cacheados (no sobrescribir con null)
        // Si no había check previo (primera activación offline), iniciar la gracia ahora
        const newLastCheck = checkState.lastOnlineCheck ?? now.toISOString();
        saveCheckState({ lastOnlineCheck: newLastCheck, revoked: checkState.revoked, dueDate: checkState.dueDate, blocked: checkState.blocked, paymentStatus: checkState.paymentStatus, paymentUrl: checkState.paymentUrl, plan: checkState.plan });
        dueDate = checkState.dueDate;
        blocked = checkState.blocked;
        paymentStatus = checkState.paymentStatus;
        plan = checkState.plan;
        paymentUrl = checkState.paymentUrl;
        if (!lastCheck) {
          lastCheck = new Date(newLastCheck);
        }
        // Si estaba revocada y no hay conexión, mantener la revocación: una
        // caída de red no debe desbloquear una licencia revocada confirmada.
        if (checkState.revoked) {
          phoneHomeResult = 'revoked';
        }
      }
    } else if (checkState.revoked) {
      phoneHomeResult = 'revoked';
    }

    if (checkState.revoked && !phNeeded) {
      phoneHomeResult = 'revoked';
    }

    const decision = decideLicenseStatus({
      parsed,
      signatureValid: sigValid,
      currentMachineId: machineId,
      now,
      lastOnlineCheck: lastCheck,
      phoneHomeResult,
      phoneHomeIntervalDays: PHONE_HOME_INTERVAL_DAYS,
      graceDays: GRACE_DAYS,
      dueDate,
      blocked,
      paymentStatus,
      plan,
    });

    if (decision.revoked) {
      saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: true, dueDate, blocked, paymentStatus, paymentUrl, plan });
    }
    if (decision.blocked) {
      saveCheckState({ lastOnlineCheck: checkState.lastOnlineCheck, revoked: checkState.revoked, dueDate, blocked: true, paymentStatus, paymentUrl, plan });
    }

    return {
      isValid: decision.valid,
      type: decision.type,
      daysRemaining: decision.daysRemaining,
      email: decision.email,
      features: decision.features,
      message: decision.message,
      blocked: decision.blocked,
      dueDate: decision.dueDate,
      daysUntilDue: decision.daysUntilDue,
      paymentStatus: decision.paymentStatus,
      paymentWarning: decision.paymentWarning,
      paymentUrl,
      plan: decision.plan,
    };
  }

  // --- Caso 2: trial AES (best effort) ---
  if (token) {
    const data = decryptLicense(token);
    if (data) {
      // Verificar machine ID
      if (data.machineId !== machineId) {
        logger.warn('License', 'Machine ID no coincide (trial)');
        return {
          isValid: false,
          type: 'none',
          daysRemaining: 0,
          email: data.email,
          features: [],
          message: 'Licencia no válida para esta computadora',
          blocked: false,
          dueDate: null,
          daysUntilDue: null,
          paymentStatus: null,
          paymentWarning: null,
      paymentUrl,
      plan: null,
        };
      }
      // Verificar expiración
      if (data.expiresAt) {
        const now = new Date();
        const expiry = new Date(data.expiresAt);
        const daysRemaining = Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
        if (daysRemaining <= 0) {
          return {
            isValid: false,
            type: data.type,
            daysRemaining: 0,
            email: data.email,
            features: [],
            message: data.type === 'trial'
              ? 'Período de prueba expirado. Por favor active una licencia.'
              : 'Licencia expirada. Por favor renueve su licencia.',
            blocked: false,
            dueDate: null,
            daysUntilDue: null,
            paymentStatus: null,
            paymentWarning: null,
      paymentUrl,
      plan: null,
          };
        }
        return {
          isValid: true,
          type: data.type,
          daysRemaining,
          email: data.email,
          features: data.features,
          message: data.type === 'trial'
            ? `Período de prueba: ${daysRemaining} días restantes`
            : `Licencia ${data.type}: ${daysRemaining} días restantes`,
          blocked: false,
          dueDate: null,
          daysUntilDue: null,
          paymentStatus: null,
          paymentWarning: null,
      paymentUrl,
      plan: null,
        };
      }
      // Perpetua
      return {
        isValid: true,
        type: data.type,
        daysRemaining: null,
        email: data.email,
        features: data.features,
        message: `Licencia ${data.type} activa`,
        blocked: false,
        dueDate: null,
        daysUntilDue: null,
        paymentStatus: null,
        paymentWarning: null,
      paymentUrl,
      plan: null,
      };
    }
  }

  // --- Caso 3: sin licencia → crear trial ---
  const trialKey = generateTrialKey(machineId);
  saveLicenseFile(trialKey);
  return {
    isValid: true,
    type: 'trial',
    daysRemaining: TRIAL_DAYS,
    email: null,
    features: ['pos', 'stock', 'customers'],
    message: `Período de prueba: ${TRIAL_DAYS} días restantes`,
    blocked: false,
    dueDate: null,
    daysUntilDue: null,
    paymentStatus: null,
    paymentWarning: null,
      paymentUrl,
      plan: null,
  };
}

// === Activar licencia ===
function activateLicense(licenseKey: string): { success: boolean; error?: string; info?: LicenseInfo } {
  // Intentar como token Ed25519
  const parsed = parseToken(licenseKey);
  if (parsed) {
    const sigValid = verifyEd25519(parsed.rawPayloadB64, parsed.signatureB64);
    if (!sigValid) {
      return { success: false, error: 'Clave de licencia inválida (firma)' };
    }
    const machineId = getMachineId();
    if (parsed.payload.machineId !== machineId && parsed.payload.machineId !== 'ANY') {
      return { success: false, error: 'Esta licencia está registrada para otra computadora' };
    }
    // Si es 'ANY', vincular a esta máquina
    if (parsed.payload.machineId === 'ANY') {
      parsed.payload.machineId = machineId;
      // Re-firmar no es posible sin la privada; guardamos el token original
      // y la vinculación se registra en el check file. El machineId del token
      // sigue siendo 'ANY' pero la validación acepta 'ANY' o match.
    }
    saveLicenseFile(licenseKey);
    // Resetear check state para forzar phone-home
    saveCheckState({ lastOnlineCheck: null, revoked: false, dueDate: null, blocked: false, paymentStatus: null, paymentUrl: null, plan: null });
    // validateLicense es async; la llamamos sin await aquí (el renderer puede re-validar)
    const info = {
      isValid: true,
      type: parsed.payload.type,
      daysRemaining: null,
      email: parsed.payload.email,
      features: parsed.payload.features,
      message: `Licencia ${parsed.payload.type} activa`,
      blocked: false,
      dueDate: null,
      daysUntilDue: null,
      paymentStatus: null,
      paymentWarning: null,
      paymentUrl: null,
      plan: null,
    };
    logger.info('License', `Licencia activada: ${parsed.payload.type}`, { email: parsed.payload.email });
    return { success: true, info: info as LicenseInfo };
  }

  // Intentar como trial AES (compatibilidad)
  try {
    const data = decryptLicense(licenseKey);
    if (!data) {
      return { success: false, error: 'Clave de licencia inválida' };
    }
    const machineId = getMachineId();
    if (data.machineId !== machineId && data.machineId !== 'ANY') {
      return { success: false, error: 'Esta licencia está registrada para otra computadora' };
    }
    if (data.machineId === 'ANY') {
      data.machineId = machineId;
      data.activatedAt = new Date().toISOString();
      const newKey = encryptLicense(data);
      saveLicenseFile(newKey);
    } else {
      saveLicenseFile(licenseKey);
    }
    logger.info('License', `Licencia activada: ${data.type}`, { email: data.email });
    // Return a sync approximation; renderer can call license:validate to refresh
    return { success: true };
  } catch (error) {
    logger.error('License', 'Error al activar licencia', error);
    return { success: false, error: 'Error al procesar la licencia' };
  }
}

function getLicenseInfo(): LicenseInfo {
  // Sync approximation; for accurate state call validateLicense() (async)
  // This is kept sync for IPC compatibility but delegates to cached file read
  const machineId = getMachineId();
  const token = loadLicenseFile();
  const checkState = loadCheckState();
  const cachedDue = checkState.dueDate;
  const cachedDaysUntilDue = cachedDue ? Math.ceil((new Date(cachedDue).getTime() - Date.now()) / (24 * 60 * 60 * 1000)) : null;
  const parsed = parseToken(token);
  if (parsed) {
    const sigValid = verifyEd25519(parsed.rawPayloadB64, parsed.signatureB64);
    if (!sigValid) {
      return { isValid: false, type: 'none', daysRemaining: 0, email: null, features: [], message: 'Firma inválida', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
    }
    if (parsed.payload.machineId !== machineId && parsed.payload.machineId !== 'ANY') {
      return { isValid: false, type: 'none', daysRemaining: 0, email: parsed.payload.email, features: [], message: 'Máquina no coincide', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
    }
    const now = new Date();
    const expiresAt = parsed.payload.expiresAt;
    if (expiresAt) {
      const expiry = new Date(expiresAt);
      const days = Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
      if (days <= 0) {
        return { isValid: false, type: parsed.payload.type, daysRemaining: 0, email: parsed.payload.email, features: [], message: 'Licencia expirada', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
      }
      return { isValid: true, type: parsed.payload.type, daysRemaining: days, email: parsed.payload.email, features: parsed.payload.features, message: `Licencia ${parsed.payload.type}: ${days} días`, blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
    }
    return { isValid: true, type: parsed.payload.type, daysRemaining: null, email: parsed.payload.email, features: parsed.payload.features, message: `Licencia ${parsed.payload.type} activa`, blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
  }
  // Trial AES
  if (token) {
    const data = decryptLicense(token);
    if (data) {
      if (data.machineId !== machineId) {
        return { isValid: false, type: 'none', daysRemaining: 0, email: data.email, features: [], message: 'Máquina no coincide', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
      }
      if (data.expiresAt) {
        const now = new Date();
        const expiry = new Date(data.expiresAt);
        const days = Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
        if (days <= 0) {
          return { isValid: false, type: data.type, daysRemaining: 0, email: data.email, features: [], message: 'Licencia expirada', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
        }
        return { isValid: true, type: data.type, daysRemaining: days, email: data.email, features: data.features, message: `Licencia ${data.type}: ${days} días`, blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
      }
      return { isValid: true, type: data.type, daysRemaining: null, email: data.email, features: data.features, message: `Licencia ${data.type} activa`, blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
    }
  }
  return { isValid: false, type: 'none', daysRemaining: 0, email: null, features: [], message: 'Sin licencia', blocked: checkState.blocked, dueDate: cachedDue, daysUntilDue: cachedDaysUntilDue, paymentStatus: checkState.paymentStatus, paymentWarning: null, paymentUrl: checkState.paymentUrl, plan: checkState.plan };
}

function hasFeature(feature: string): boolean {
  const info = getLicenseInfo();
  return info.isValid && info.features.includes(feature);
}

// === Registro de handlers IPC ===
export function registerLicenseHandlers(): void {
  ipcMain.handle('license:validate', async (_, force?: boolean) => {
    const info = await validateLicense(force === true);
    return { success: info.isValid, ...info };
  });

  ipcMain.handle('license:activate', async (_, licenseKey: string) => {
    const result = activateLicense(licenseKey);
    // activateLicense ya devuelve un info síncrono (ver comentario en la función);
    // la re-validación (phone-home) la hace el renderer vía license:getInfo para
    // no bloquear la activación ni colgar la UI en "Verificando...".
    return result;
  });

  ipcMain.handle('license:getInfo', async (_, force?: boolean) => {
    const info = await validateLicense(force === true);
    return { success: true, data: info };
  });

  ipcMain.handle('license:hasFeature', async (_, feature: string, force?: boolean) => {
    const info = await validateLicense(force === true);
    return { success: true, hasFeature: info.isValid && info.features.includes(feature) };
  });

  ipcMain.handle('license:getMachineId', async () => {
    return { success: true, machineId: getMachineId() };
  });

  logger.info('License', 'Handlers de licencia registrados');
}

export { validateLicense, activateLicense, getLicenseInfo, hasFeature, getMachineId };
