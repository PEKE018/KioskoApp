import { describe, it, expect } from 'vitest';
import {
  MAX_FAILED_ATTEMPTS,
  LOCK_DURATION_MS,
  formatLockMessage,
  lockRemainingMs,
  normalizeRecord,
  registerFailure,
  type ThrottleRecord,
} from '../../main/services/loginThrottle';

const NOW = 1_700_000_000_000;

describe('registerFailure', () => {
  it('cuenta los intentos sin bloquear antes del máximo', () => {
    let record: ThrottleRecord | null = null;

    for (let i = 0; i < MAX_FAILED_ATTEMPTS - 1; i++) {
      record = registerFailure(record, NOW);
      expect(record.lockedUntil).toBeNull();
      expect(record.failures).toBe(i + 1);
    }
  });

  it('bloquea al llegar al máximo de intentos', () => {
    let record: ThrottleRecord | null = null;

    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      record = registerFailure(record, NOW);
    }

    expect(record?.lockedUntil).toBe(NOW + LOCK_DURATION_MS);
  });
});

describe('normalizeRecord', () => {
  it('devuelve null cuando el bloqueo ya venció', () => {
    expect(normalizeRecord({ failures: 0, lockedUntil: NOW - 1 }, NOW)).toBeNull();
  });

  it('mantiene el registro mientras el bloqueo siga vigente', () => {
    const record: ThrottleRecord = { failures: 0, lockedUntil: NOW + 1000 };
    expect(normalizeRecord(record, NOW)).toBe(record);
  });

  it('devuelve null sin registro', () => {
    expect(normalizeRecord(null, NOW)).toBeNull();
  });
});

describe('lockRemainingMs', () => {
  it('devuelve 0 si no hay bloqueo', () => {
    expect(lockRemainingMs(null, NOW)).toBe(0);
    expect(lockRemainingMs({ failures: 2, lockedUntil: null }, NOW)).toBe(0);
  });

  it('devuelve los milisegundos restantes', () => {
    expect(lockRemainingMs({ failures: 0, lockedUntil: NOW + 5000 }, NOW)).toBe(5000);
  });

  it('devuelve 0 si el bloqueo venció', () => {
    expect(lockRemainingMs({ failures: 0, lockedUntil: NOW - 5000 }, NOW)).toBe(0);
  });
});

describe('formatLockMessage', () => {
  it('redondea hacia arriba a minutos', () => {
    expect(formatLockMessage(1)).toContain('1 minuto');
    expect(formatLockMessage(61_000)).toContain('2 minutos');
  });

  it('nunca muestra cero minutos', () => {
    expect(formatLockMessage(0)).toContain('1 minuto');
  });
});
