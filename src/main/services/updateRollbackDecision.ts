/**
 * [Fase 6 / DIST-02] Decisión de rollback tras una actualización.
 *
 * Este módulo es puro (sin `electron`, sin `fs`) para poder probarlo en
 * Vitest. La parte que escribe archivos y muestra diálogos vive en
 * `updateRollback.ts`.
 *
 * Idea: cuando se instala una actualización se guarda
 * `userData/update-state.json` con la versión destino. Si la versión nueva
 * arranca bien, el archivo se borra. Si no llega a arrancar dos veces
 * seguidas, la app ofrece restaurar el backup previo a la actualización en
 * vez de dejar al kiosco inutilizable.
 */

export interface UpdateState {
  /** Versión que se estaba instalando. */
  targetVersion: string;
  /** Versión desde la que se actualizó (para el mensaje y los logs). */
  previousVersion: string;
  /** Arranques de `targetVersion` que NO llegaron a completarse. */
  attempts: number;
}

export type RollbackDecision = 'none' | 'pending' | 'rollback';

/** Arranques fallidos consecutivos necesarios para ofrecer el rollback. */
export const MAX_POST_UPDATE_BOOT_ATTEMPTS = 2;

/**
 * Lee el estado guardado. Devuelve `null` si el archivo no existe o si el
 * contenido no es el esperado (un archivo corrupto no debe bloquear la app).
 */
export function parseUpdateState(raw: string | null): UpdateState | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<UpdateState>;

    if (
      typeof parsed.targetVersion !== 'string' ||
      parsed.targetVersion.length === 0 ||
      typeof parsed.previousVersion !== 'string' ||
      typeof parsed.attempts !== 'number' ||
      !Number.isFinite(parsed.attempts) ||
      parsed.attempts < 0
    ) {
      return null;
    }

    return {
      targetVersion: parsed.targetVersion,
      previousVersion: parsed.previousVersion,
      attempts: Math.floor(parsed.attempts),
    };
  } catch {
    return null;
  }
}

/**
 * Decide qué hacer en este arranque:
 *
 * - `none`: no hay nada pendiente (o la actualización nunca se aplicó, porque
 *   la versión en ejecución no es la de destino).
 * - `pending`: es un arranque de la versión nueva; se cuenta y se espera a ver
 *   si el arranque termina bien.
 * - `rollback`: ya falló el arranque la cantidad de veces necesaria.
 */
export function decideRollback(
  state: UpdateState | null,
  currentVersion: string,
  maxAttempts: number = MAX_POST_UPDATE_BOOT_ATTEMPTS
): { decision: RollbackDecision; attempts: number } {
  if (!state) {
    return { decision: 'none', attempts: 0 };
  }

  // La actualización no se aplicó (el instalador falló o se canceló): el
  // estado es viejo y no debe seguir creciendo.
  if (state.targetVersion !== currentVersion) {
    return { decision: 'none', attempts: 0 };
  }

  const attempts = state.attempts + 1;

  return {
    decision: attempts >= Math.max(2, maxAttempts) ? 'rollback' : 'pending',
    attempts,
  };
}
