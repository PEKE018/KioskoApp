import { describe, it, expect } from 'vitest';
import {
  decideRollback,
  parseUpdateState,
  MAX_POST_UPDATE_BOOT_ATTEMPTS,
  type UpdateState,
} from '../../main/services/updateRollbackDecision';

const state = (overrides: Partial<UpdateState> = {}): UpdateState => ({
  targetVersion: '2.1.0',
  previousVersion: '2.0.1',
  attempts: 0,
  ...overrides,
});

describe('parseUpdateState', () => {
  it('devuelve null sin contenido', () => {
    expect(parseUpdateState(null)).toBeNull();
    expect(parseUpdateState('')).toBeNull();
  });

  it('devuelve null con JSON inválido', () => {
    expect(parseUpdateState('{no es json')).toBeNull();
    expect(parseUpdateState('null')).toBeNull();
    expect(parseUpdateState('"texto"')).toBeNull();
  });

  it('devuelve null si falta un campo o es del tipo equivocado', () => {
    expect(parseUpdateState(JSON.stringify({ targetVersion: '2.1.0' }))).toBeNull();
    expect(
      parseUpdateState(JSON.stringify({ targetVersion: '2.1.0', previousVersion: '2.0.1', attempts: '1' }))
    ).toBeNull();
    expect(
      parseUpdateState(JSON.stringify({ targetVersion: '2.1.0', previousVersion: '2.0.1', attempts: -1 }))
    ).toBeNull();
  });

  it('normaliza un estado válido', () => {
    const parsed = parseUpdateState(
      JSON.stringify({ targetVersion: '2.1.0', previousVersion: '2.0.1', attempts: 1.7 })
    );
    expect(parsed).toEqual({ targetVersion: '2.1.0', previousVersion: '2.0.1', attempts: 1 });
  });
});

describe('decideRollback', () => {
  it('no hace nada sin estado pendiente', () => {
    expect(decideRollback(null, '2.0.1')).toEqual({ decision: 'none', attempts: 0 });
  });

  it('descarta el estado si la actualización no se aplicó', () => {
    // Sigue corriendo la versión anterior: el instalador no llegó a aplicarse.
    expect(decideRollback(state(), '2.0.1')).toEqual({ decision: 'none', attempts: 0 });
  });

  it(`espera ${MAX_POST_UPDATE_BOOT_ATTEMPTS} arranques fallidos antes del rollback`, () => {
    const first = decideRollback(state({ attempts: 0 }), '2.1.0');
    expect(first).toEqual({ decision: 'pending', attempts: 1 });

    const second = decideRollback(state({ attempts: 1 }), '2.1.0');
    expect(second).toEqual({ decision: 'rollback', attempts: 2 });
  });

  it('no depende de que el estado previo sea menor a maxAttempts', () => {
    // Un contador viejo o alterado no debe retrasar el rollback.
    expect(decideRollback(state({ attempts: 9 }), '2.1.0')).toEqual({
      decision: 'rollback',
      attempts: 10,
    });
  });
});
