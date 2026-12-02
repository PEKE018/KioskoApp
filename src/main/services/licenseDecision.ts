/**
 * Lógica pura de decisión de licencias (LIC-01, fase 7).
 *
 * No importa electron, fs ni crypto: recibe los datos ya parseados/verificados
 * y devuelve la decisión. La verificación criptográfica (Ed25519) y el
 * phone-home (Firestore) ocurren en licenseHandlers.ts y se pasan como inputs.
 *
 * Diseño híbrido: validación local primero (funciona sin internet), phone-home
 * sólo para revocación, con período de gracia offline.
 */

export interface LicensePayload {
  licenseId: string;
  email: string;
  type: 'trial' | 'basic' | 'pro' | 'enterprise';
  machineId: string;
  activatedAt: string;
  expiresAt: string | null;
  features: string[];
  issuedAt: string;
}

export interface ParsedToken {
  payload: LicensePayload;
  signatureB64: string;
  rawPayloadB64: string;
}

export interface LicenseDecision {
  valid: boolean;
  type: 'trial' | 'basic' | 'pro' | 'enterprise' | 'none';
  features: string[];
  email: string | null;
  daysRemaining: number | null;
  message: string;
  needsPhoneHome: boolean;
  revoked: boolean;
}

export const PHONE_HOME_INTERVAL_DAYS = 7;
export const GRACE_DAYS = 30;

export function parseToken(token: string | null): ParsedToken | null {
  if (!token) return null;
  const parts = token.trim().split('.');
  if (parts.length !== 2) return null;
  try {
    const payloadJson = Buffer.from(parts[0], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as LicensePayload;
    if (!payload || typeof payload.licenseId !== 'string') return null;
    if (!payload.type || !payload.machineId) return null;
    return {
      payload,
      signatureB64: parts[1],
      rawPayloadB64: parts[0],
    };
  } catch {
    return null;
  }
}

export function isExpired(payload: LicensePayload, now: Date): boolean {
  if (!payload.expiresAt) return false;
  const expiry = new Date(payload.expiresAt);
  return Number.isNaN(expiry.getTime()) || expiry.getTime() <= now.getTime();
}

export function daysUntilExpiry(payload: LicensePayload, now: Date): number | null {
  if (!payload.expiresAt) return null;
  const expiry = new Date(payload.expiresAt);
  if (Number.isNaN(expiry.getTime())) return 0;
  return Math.ceil((expiry.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
}

export function isMachineMatch(payload: LicensePayload, currentMachineId: string): boolean {
  return payload.machineId === currentMachineId || payload.machineId === 'ANY';
}

export function needsPhoneHome(lastCheck: Date | null, now: Date, intervalDays: number): boolean {
  if (!lastCheck) return true;
  const ms = now.getTime() - lastCheck.getTime();
  if (ms < 0) return false; // clock skew: don't phone home more often
  return ms >= intervalDays * 24 * 60 * 60 * 1000;
}

export function isWithinGrace(lastCheck: Date | null, now: Date, graceDays: number): boolean {
  if (!lastCheck) return false;
  const ms = now.getTime() - lastCheck.getTime();
  if (ms < 0) return true; // clock skew: treat as within grace
  return ms < graceDays * 24 * 60 * 60 * 1000;
}

export type PhoneHomeResult = 'active' | 'revoked' | 'unreachable';

export function decideLicenseStatus(input: {
  parsed: ParsedToken | null;
  signatureValid: boolean;
  currentMachineId: string;
  now: Date;
  lastOnlineCheck: Date | null;
  phoneHomeResult: PhoneHomeResult | null;
  phoneHomeIntervalDays?: number;
  graceDays?: number;
}): LicenseDecision {
  const intervalDays = input.phoneHomeIntervalDays ?? PHONE_HOME_INTERVAL_DAYS;
  const graceDays = input.graceDays ?? GRACE_DAYS;

  // Sin token o token inválido → sin licencia
  if (!input.parsed) {
    return {
      valid: false,
      type: 'none',
      features: [],
      email: null,
      daysRemaining: 0,
      message: 'No se encontró licencia',
      needsPhoneHome: false,
      revoked: false,
    };
  }

  const { payload } = input.parsed;

  // Verificar firma Ed25519
  if (!input.signatureValid) {
    return {
      valid: false,
      type: 'none',
      features: [],
      email: payload.email ?? null,
      daysRemaining: 0,
      message: 'Licencia con firma inválida',
      needsPhoneHome: false,
      revoked: false,
    };
  }

  // Verificar machine ID
  if (!isMachineMatch(payload, input.currentMachineId)) {
    return {
      valid: false,
      type: 'none',
      features: [],
      email: payload.email,
      daysRemaining: 0,
      message: 'Licencia no válida para esta computadora',
      needsPhoneHome: false,
      revoked: false,
    };
  }

  // Verificar expiración
  if (isExpired(payload, input.now)) {
    const days = daysUntilExpiry(payload, input.now);
    return {
      valid: false,
      type: payload.type,
      features: [],
      email: payload.email,
      daysRemaining: days !== null && days < 0 ? 0 : days,
      message: payload.type === 'trial'
        ? 'Período de prueba expirado. Por favor active una licencia.'
        : 'Licencia expirada. Por favor renueve su licencia.',
      needsPhoneHome: false,
      revoked: false,
    };
  }

  const daysRemaining = daysUntilExpiry(payload, input.now);

  // Determinar si necesita phone-home
  const phNeeded = needsPhoneHome(input.lastOnlineCheck, input.now, intervalDays);

  // Si se hizo phone-home y el resultado es 'revoked' → bloquear
  if (input.phoneHomeResult === 'revoked') {
    return {
      valid: false,
      type: payload.type,
      features: [],
      email: payload.email,
      daysRemaining: 0,
      message: 'Licencia revocada. Contacte a soporte.',
      needsPhoneHome: false,
      revoked: true,
    };
  }

  // Si se hizo phone-home y fue 'unreachable':
  //   - si está dentro de la gracia → permitir
  //   - si no → bloquear (demasiado tiempo sin verificar)
  if (input.phoneHomeResult === 'unreachable' && phNeeded) {
    if (!isWithinGrace(input.lastOnlineCheck, input.now, graceDays)) {
      return {
        valid: false,
        type: payload.type,
        features: [],
        email: payload.email,
        daysRemaining: 0,
        message: 'No se pudo verificar la licencia (sin conexión prolongada). Conéctese a internet.',
        needsPhoneHome: true,
        revoked: false,
      };
    }
  }

  // Si phone-home fue 'active' o 'unreachable' dentro de gracia → permitir
  const licenseType = payload.type;
  const msg = licenseType === 'trial'
    ? `Período de prueba: ${daysRemaining} días restantes`
    : (daysRemaining === null
        ? `Licencia ${licenseType} activa`
        : `Licencia ${licenseType}: ${daysRemaining} días restantes`);

  return {
    valid: true,
    type: licenseType,
    features: payload.features,
    email: payload.email,
    daysRemaining,
    message: msg,
    needsPhoneHome: phNeeded && input.phoneHomeResult === null,
    revoked: false,
  };
}
