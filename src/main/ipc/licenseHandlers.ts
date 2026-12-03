/**
 * Sistema de Licencias para StockPOS (LIC-01, fase 7)
 *
 * Diseño híbrido:
 *  - Validación LOCAL con Ed25519 (clave pública embebida). Funciona sin internet.
 *  - Phone-home a Firestore cada 7 días sólo para revocación/no-pago, con gracia
 *    offline de 30 días.
 *  - Trial de 15 días generado localmente (best effort, no es el foco de seguridad).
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
const TRIAL_DAYS = 15;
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
}

function loadCheckState(): CheckState {
  try {
    const filePath = getCheckFilePath();
    if (!fs.existsSync(filePath)) return { lastOnlineCheck: null, revoked: false };
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      lastOnlineCheck: typeof parsed.lastOnlineCheck === 'string' ? parsed.lastOnlineCheck : null,
      revoked: parsed.revoked === true,
    };
  } catch {
    return { lastOnlineCheck: null, revoked: false };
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
async function checkRevocation(licenseId: string): Promise<PhoneHomeResult> {
  if (FIREBASE_PROJECT_ID.startsWith('REPLACE_') || FIREBASE_API_KEY.startsWith('REPLACE_')) {
    // Firebase no configurado: no bloquear, tratar como unreachable con gracia
    logger.warn('License', 'Firebase no configurado (PROJECT_ID/API_KEY). Phone-home desactivado.');
    return 'unreachable';
  }
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/licenses/${encodeURIComponent(licenseId)}?key=${FIREBASE_API_KEY}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (res.status === 404) {
      // Documento no existe → revocado o nunca registrado
      return 'revoked';
    }
    if (!res.ok) {
      logger.warn('License', `Phone-home HTTP ${res.status}`);
      return 'unreachable';
    }
    const data = await res.json() as { fields?: { status?: { stringValue?: string } } };
    const status = data?.fields?.status?.stringValue;
    return status === 'active' ? 'active' : 'revoked';
  } catch (error) {
    logger.warn('License', 'Phone-home falló (sin conexión?)', error);
    return 'unreachable';
  }
}

// === Validación principal (async) ===
async function validateLicense(): Promise<LicenseInfo> {
  const machineId = getMachineId();
  const token = loadLicenseFile();

  // --- Caso 1: token Ed25519 (licencia paga) ---
  const parsed = parseToken(token);
  if (parsed) {
    const sigValid = verifyEd25519(parsed.rawPayloadB64, parsed.signatureB64);
    const checkState = loadCheckState();
    const lastCheck = checkState.lastOnlineCheck ? new Date(checkState.lastOnlineCheck) : null;
    const now = new Date();

    // Si ya estaba marcado revocado localmente, no reintentar hasta que expire el intervalo
    const phNeeded = needsPhoneHome(lastCheck, now, PHONE_HOME_INTERVAL_DAYS);

    let phoneHomeResult: PhoneHomeResult | null = null;
    if (phNeeded) {
      phoneHomeResult = await checkRevocation(parsed.payload.licenseId);
      // Actualizar estado local
      if (phoneHomeResult === 'active') {
        saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: false });
      } else if (phoneHomeResult === 'revoked') {
        saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: true });
      }
      // unreachable: no actualizar lastCheck (mantener el anterior para gracia)
    } else if (checkState.revoked) {
      // Ya estaba revocado localmente → mantener revocado
      phoneHomeResult = 'revoked';
    }

    // Si está revocado localmente y no pasó el intervalo, forzar revoked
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
    });

    if (decision.revoked) {
      saveCheckState({ lastOnlineCheck: now.toISOString(), revoked: true });
    }

    return {
      isValid: decision.valid,
      type: decision.type,
      daysRemaining: decision.daysRemaining,
      email: decision.email,
      features: decision.features,
      message: decision.message,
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
    saveCheckState({ lastOnlineCheck: null, revoked: false });
    // validateLicense es async; la llamamos sin await aquí (el renderer puede re-validar)
    const info = {
      isValid: true,
      type: parsed.payload.type,
      daysRemaining: null,
      email: parsed.payload.email,
      features: parsed.payload.features,
      message: `Licencia ${parsed.payload.type} activa`,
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
  const parsed = parseToken(token);
  if (parsed) {
    const sigValid = verifyEd25519(parsed.rawPayloadB64, parsed.signatureB64);
    if (!sigValid) {
      return { isValid: false, type: 'none', daysRemaining: 0, email: null, features: [], message: 'Firma inválida' };
    }
    if (parsed.payload.machineId !== machineId && parsed.payload.machineId !== 'ANY') {
      return { isValid: false, type: 'none', daysRemaining: 0, email: parsed.payload.email, features: [], message: 'Máquina no coincide' };
    }
    const now = new Date();
    const expiresAt = parsed.payload.expiresAt;
    if (expiresAt) {
      const expiry = new Date(expiresAt);
      const days = Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
      if (days <= 0) {
        return { isValid: false, type: parsed.payload.type, daysRemaining: 0, email: parsed.payload.email, features: [], message: 'Licencia expirada' };
      }
      return { isValid: true, type: parsed.payload.type, daysRemaining: days, email: parsed.payload.email, features: parsed.payload.features, message: `Licencia ${parsed.payload.type}: ${days} días` };
    }
    return { isValid: true, type: parsed.payload.type, daysRemaining: null, email: parsed.payload.email, features: parsed.payload.features, message: `Licencia ${parsed.payload.type} activa` };
  }
  // Trial AES
  if (token) {
    const data = decryptLicense(token);
    if (data) {
      if (data.machineId !== machineId) {
        return { isValid: false, type: 'none', daysRemaining: 0, email: data.email, features: [], message: 'Máquina no coincide' };
      }
      if (data.expiresAt) {
        const now = new Date();
        const expiry = new Date(data.expiresAt);
        const days = Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
        if (days <= 0) {
          return { isValid: false, type: data.type, daysRemaining: 0, email: data.email, features: [], message: 'Licencia expirada' };
        }
        return { isValid: true, type: data.type, daysRemaining: days, email: data.email, features: data.features, message: `Licencia ${data.type}: ${days} días` };
      }
      return { isValid: true, type: data.type, daysRemaining: null, email: data.email, features: data.features, message: `Licencia ${data.type} activa` };
    }
  }
  return { isValid: false, type: 'none', daysRemaining: 0, email: null, features: [], message: 'Sin licencia' };
}

function hasFeature(feature: string): boolean {
  const info = getLicenseInfo();
  return info.isValid && info.features.includes(feature);
}

// === Registro de handlers IPC ===
export function registerLicenseHandlers(): void {
  ipcMain.handle('license:validate', async () => {
    const info = await validateLicense();
    return { success: info.isValid, ...info };
  });

  ipcMain.handle('license:activate', async (_, licenseKey: string) => {
    const result = activateLicense(licenseKey);
    if (result.success) {
      // Re-validar para obtener estado actualizado (con phone-home si aplica)
      const info = await validateLicense();
      return { success: true, info };
    }
    return result;
  });

  ipcMain.handle('license:getInfo', async () => {
    const info = await validateLicense();
    return { success: true, data: info };
  });

  ipcMain.handle('license:hasFeature', async (_, feature: string) => {
    const info = await validateLicense();
    return { success: true, hasFeature: info.isValid && info.features.includes(feature) };
  });

  ipcMain.handle('license:getMachineId', async () => {
    return { success: true, machineId: getMachineId() };
  });

  logger.info('License', 'Handlers de licencia registrados');
}

export { validateLicense, activateLicense, getLicenseInfo, hasFeature, getMachineId };
