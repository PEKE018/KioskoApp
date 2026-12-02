import { describe, it, expect } from 'vitest';
import {
  parseToken,
  isExpired,
  daysUntilExpiry,
  isMachineMatch,
  needsPhoneHome,
  isWithinGrace,
  decideLicenseStatus,
  PHONE_HOME_INTERVAL_DAYS,
  GRACE_DAYS,
} from '../../main/services/licenseDecision';
import crypto from 'crypto';

// Helper: generate an Ed25519 key pair and sign a payload
function makeSignedToken(payload: Record<string, unknown>, privateKey: crypto.KeyObject) {
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(payloadB64, 'base64url'), privateKey);
  return `${payloadB64}.${sig.toString('base64url')}`;
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;

const basePayload = {
  licenseId: 'lic-123',
  email: 'test@example.com',
  type: 'pro' as const,
  machineId: 'machine-abc',
  activatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  features: ['pos', 'stock'],
  issuedAt: new Date().toISOString(),
};

describe('licenseDecision', () => {
  describe('parseToken', () => {
    it('parsea un token válido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      expect(parsed).not.toBeNull();
      expect(parsed!.payload.licenseId).toBe('lic-123');
      expect(parsed!.rawPayloadB64).toBe(token.split('.')[0]);
    });

    it('retorna null para token malformado', () => {
      expect(parseToken(null)).toBeNull();
      expect(parseToken('')).toBeNull();
      expect(parseToken('solo-una-parte')).toBeNull();
      expect(parseToken('a.b.c')).toBeNull();
      expect(parseToken('!!!.!!!')).toBeNull();
    });
  });

  describe('isExpired', () => {
    it('detecta token expirado', () => {
      const past = { ...basePayload, expiresAt: new Date(Date.now() - 1000).toISOString() };
      expect(isExpired(past as any, new Date())).toBe(true);
    });

    it('token sin expiración no expira', () => {
      const perm = { ...basePayload, expiresAt: null };
      expect(isExpired(perm as any, new Date())).toBe(false);
    });

    it('token futuro no expirado', () => {
      expect(isExpired(basePayload as any, new Date())).toBe(false);
    });
  });

  describe('isMachineMatch', () => {
    it('match exacto', () => {
      expect(isMachineMatch(basePayload as any, 'machine-abc')).toBe(true);
    });

    it('ANY coincide con cualquier máquina', () => {
      const any = { ...basePayload, machineId: 'ANY' };
      expect(isMachineMatch(any as any, 'machine-xyz')).toBe(true);
    });

    it('no coincide', () => {
      expect(isMachineMatch(basePayload as any, 'other')).toBe(false);
    });
  });

  describe('needsPhoneHome', () => {
    it('sin check previo → necesita', () => {
      expect(needsPhoneHome(null, new Date(), 7)).toBe(true);
    });

    it('check reciente → no necesita', () => {
      const recent = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
      expect(needsPhoneHome(recent, new Date(), 7)).toBe(false);
    });

    it('check viejo → necesita', () => {
      const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      expect(needsPhoneHome(old, new Date(), 7)).toBe(true);
    });
  });

  describe('isWithinGrace', () => {
    it('sin check previo → no hay gracia', () => {
      expect(isWithinGrace(null, new Date(), 30)).toBe(false);
    });

    it('dentro de gracia', () => {
      const recent = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      expect(isWithinGrace(recent, new Date(), 30)).toBe(true);
    });

    it('fuera de gracia', () => {
      const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      expect(isWithinGrace(old, new Date(), 30)).toBe(false);
    });
  });

  describe('decideLicenseStatus', () => {
    it('token null → inválido', () => {
      const d = decideLicenseStatus({
        parsed: null,
        signatureValid: false,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: null,
        phoneHomeResult: null,
      });
      expect(d.valid).toBe(false);
      expect(d.type).toBe('none');
    });

    it('firma inválida → inválido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: false,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: null,
        phoneHomeResult: null,
      });
      expect(d.valid).toBe(false);
      expect(d.message).toContain('firma');
    });

    it('máquina no coincide → inválido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'other-machine',
        now: new Date(),
        lastOnlineCheck: null,
        phoneHomeResult: null,
      });
      expect(d.valid).toBe(false);
      expect(d.message).toContain('computadora');
    });

    it('token expirado → inválido', () => {
      const expired = { ...basePayload, expiresAt: new Date(Date.now() - 1000).toISOString() };
      const token = makeSignedToken(expired, privateKey);
      const parsed = parseToken(token);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: null,
        phoneHomeResult: null,
      });
      expect(d.valid).toBe(false);
      expect(d.message).toContain('expirada');
    });

    it('token válido → válido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: new Date(),
        phoneHomeResult: 'active',
      });
      expect(d.valid).toBe(true);
      expect(d.type).toBe('pro');
      expect(d.features).toEqual(['pos', 'stock']);
      expect(d.email).toBe('test@example.com');
    });

    it('phone-home revoked → inválido y revoked=true', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: new Date(),
        phoneHomeResult: 'revoked',
      });
      expect(d.valid).toBe(false);
      expect(d.revoked).toBe(true);
      expect(d.message).toContain('revocada');
    });

    it('phone-home unreachable dentro de gracia → válido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const recentCheck = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: recentCheck,
        phoneHomeResult: 'unreachable',
        phoneHomeIntervalDays: 7,
        graceDays: 30,
      });
      expect(d.valid).toBe(true);
    });

    it('phone-home unreachable fuera de gracia → inválido', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const oldCheck = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: oldCheck,
        phoneHomeResult: 'unreachable',
        phoneHomeIntervalDays: 7,
        graceDays: 30,
      });
      expect(d.valid).toBe(false);
      expect(d.message).toContain('sin conexión');
    });

    it('needsPhoneHome es true cuando no se hizo phone-home y pasó el intervalo', () => {
      const token = makeSignedToken(basePayload, privateKey);
      const parsed = parseToken(token);
      const oldCheck = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      const d = decideLicenseStatus({
        parsed,
        signatureValid: true,
        currentMachineId: 'machine-abc',
        now: new Date(),
        lastOnlineCheck: oldCheck,
        phoneHomeResult: null,
      });
      expect(d.needsPhoneHome).toBe(true);
      expect(d.valid).toBe(true);
    });
  });
});
