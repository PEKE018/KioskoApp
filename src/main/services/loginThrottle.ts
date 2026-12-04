// [SEC] Límite de intentos de login.
// Un PIN de 4 dígitos tiene 10.000 combinaciones: sin límite, un script local
// las prueba en segundos. Acá vive la lógica (sin Electron ni Prisma) para
// poder testearla, y `authHandlers` se encarga de guardarla en disco.

export interface ThrottleRecord {
  failures: number;
  /** Epoch ms hasta el que el login queda bloqueado, o null si no está bloqueado. */
  lockedUntil: number | null;
}

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_DURATION_MS = 5 * 60 * 1000;

/** Milisegundos que le quedan al bloqueo; 0 si no está bloqueado. */
export function lockRemainingMs(record: ThrottleRecord | null | undefined, now: number): number {
  if (!record || !record.lockedUntil) return 0;
  const remaining = record.lockedUntil - now;
  return remaining > 0 ? remaining : 0;
}

/**
 * Descarta el registro si su bloqueo ya venció, para que el usuario vuelva a
 * tener intentos disponibles.
 */
export function normalizeRecord(
  record: ThrottleRecord | null | undefined,
  now: number
): ThrottleRecord | null {
  if (!record) return null;
  if (record.lockedUntil && record.lockedUntil <= now) return null;
  return record;
}

/** Suma un intento fallido y bloquea al llegar al máximo. */
export function registerFailure(record: ThrottleRecord | null | undefined, now: number): ThrottleRecord {
  const failures = (record?.failures ?? 0) + 1;

  if (failures >= MAX_FAILED_ATTEMPTS) {
    return { failures: 0, lockedUntil: now + LOCK_DURATION_MS };
  }

  return { failures, lockedUntil: null };
}

/** Mensaje para el usuario, redondeando hacia arriba los minutos restantes. */
export function formatLockMessage(remainingMs: number): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return `Demasiados intentos fallidos. Probá de nuevo en ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.`;
}
