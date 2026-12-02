/**
 * [Fase 6 / DIST-02] Rollback de datos si la versión nueva no arranca.
 *
 * Contexto: `autoUpdater` ya crea un backup antes de instalar
 * (`PRE-UPDATE-to-<versión>-<fecha>.db`). Hasta ahora, si la versión nueva
 * quedaba a mitad de camino (por ejemplo, el esquema de la base no
 * arrancaba), el usuario no tenía forma de recuperar esos datos desde la app:
 * la app ni siquiera abría.
 *
 * Este módulo cuenta los arranques fallidos de la versión nueva y, en el
 * segundo fallo consecutivo, ofrece restaurar el backup previo a la
 * actualización usando el `restoreBackup` ya existente (que antes de
 * reemplazar guarda a su vez un backup de seguridad).
 *
 * Es importante que sea conservador: si la app sólo se cerró de golpe (corte
 * de luz) y el arranque siguiente sale bien, el estado se borra y el usuario
 * no ve ningún diálogo.
 */

import { app, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import { getBackupDir, getDocumentsBackupDir } from '../database/dbPaths';
import { restoreBackup } from '../ipc/backupHandlers';
import {
  decideRollback,
  parseUpdateState,
  type UpdateState,
} from './updateRollbackDecision';

const UPDATE_STATE_FILE = 'update-state.json';
const PRE_UPDATE_BACKUP_PREFIX = 'PRE-UPDATE-to-';

export function getUpdateStateFilePath(): string {
  return path.join(app.getPath('userData'), UPDATE_STATE_FILE);
}

function removeUpdateStateFile(): void {
  try {
    fs.rmSync(getUpdateStateFilePath(), { force: true });
  } catch (error) {
    logger.warn('Updater', 'No se pudo borrar el estado de actualización', error);
  }
}

/**
 * Marca que se está por instalar una actualización. Se llama ANTES de
 * `quitAndInstall`, de forma síncrona, porque el proceso se cierra enseguida.
 */
export function markUpdateInstalling(targetVersion: string, previousVersion: string): void {
  const state: UpdateState = {
    targetVersion,
    previousVersion,
    attempts: 0,
  };

  try {
    fs.writeFileSync(getUpdateStateFilePath(), JSON.stringify(state), 'utf-8');
    logger.info('Updater', `Estado de actualización guardado: ${previousVersion} -> ${targetVersion}`);
  } catch (error) {
    // No bloquear la instalación por no poder escribir el estado: el usuario
    // ya decidió actualizar y el backup previo ya está hecho.
    logger.warn('Updater', 'No se pudo guardar el estado de actualización', error);
  }
}

/**
 * Llamar cuando el arranque terminó bien (base inicializada y ventana
 * creada). Borra el estado pendiente para que no se cuente como fallo.
 */
export function markStartupComplete(): void {
  const statePath = getUpdateStateFilePath();
  if (!fs.existsSync(statePath)) {
    return;
  }

  logger.info('Updater', 'Arranque posterior a la actualización completado; estado descartado');
  removeUpdateStateFile();
}

/**
 * Busca el backup previo a la actualización más reciente. Primero en la
 * carpeta de backups de la app y, si no hay, en la copia de Documentos (que
 * sobrevive si se borra `%APPDATA%`).
 */
export function findLatestPreUpdateBackup(): string | null {
  const search = (dir: string): string | null => {
    try {
      if (!fs.existsSync(dir)) {
        return null;
      }

      const candidates = fs
        .readdirSync(dir)
        .filter((file) => file.startsWith(PRE_UPDATE_BACKUP_PREFIX) && file.endsWith('.db'))
        .map((file) => {
          const filePath = path.join(dir, file);
          return { filePath, mtime: fs.statSync(filePath).mtime.getTime() };
        })
        .sort((a, b) => b.mtime - a.mtime);

      return candidates.length > 0 ? candidates[0].filePath : null;
    } catch (error) {
      logger.warn('Updater', `No se pudo leer la carpeta de backups: ${dir}`, error);
      return null;
    }
  };

  return search(getBackupDir()) ?? search(getDocumentsBackupDir());
}

/**
 * Llamar al principio del arranque, antes de abrir la base de datos.
 *
 * Devuelve `true` cuando hay que cortar el arranque porque se programó una
 * restauración (la app se relanza sola con los datos previos). Devuelve
 * `false` para seguir arrancando normalmente.
 */
export async function beginStartupAfterUpdate(): Promise<boolean> {
  const statePath = getUpdateStateFilePath();

  if (!fs.existsSync(statePath)) {
    return false;
  }

  let raw: string | null = null;
  try {
    raw = fs.readFileSync(statePath, 'utf-8');
  } catch (error) {
    logger.warn('Updater', 'No se pudo leer el estado de actualización', error);
    return false;
  }

  const state = parseUpdateState(raw);
  const currentVersion = app.getVersion();

  if (!state) {
    logger.warn('Updater', 'Estado de actualización ilegible; se descarta');
    removeUpdateStateFile();
    return false;
  }

  const { decision, attempts } = decideRollback(state, currentVersion);

  if (decision === 'none') {
    logger.info(
      'Updater',
      `Actualización ${state.targetVersion} no aplicada (versión actual ${currentVersion}); estado descartado`
    );
    removeUpdateStateFile();
    return false;
  }

  if (decision === 'pending') {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ ...state, attempts }), 'utf-8');
    } catch (error) {
      logger.warn('Updater', 'No se pudo actualizar el contador de arranques', error);
    }
    logger.info('Updater', `Arranque ${attempts} de la versión ${currentVersion} en verificación`);
    return false;
  }

  // Rollback: la versión nueva no terminó de arrancar dos veces seguidas.
  const backupPath = findLatestPreUpdateBackup();
  removeUpdateStateFile();

  if (!backupPath) {
    logger.error(
      'Updater',
      `La versión ${currentVersion} no arranca y no hay backup previo a la actualización`
    );
    return false;
  }

  logger.warn(
    'Updater',
    `La versión ${currentVersion} falló ${attempts} arranques; se ofrece restaurar ${path.basename(backupPath)}`
  );

  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    title: 'La actualización no inició correctamente',
    message: `StockPOS ${currentVersion} no terminó de iniciar las últimas ${attempts} veces.`,
    detail:
      `Se encontró una copia de los datos tomada antes de actualizar:\n` +
      `${path.basename(backupPath)}\n\n` +
      `Si restaurás, se guarda primero una copia de los datos actuales ` +
      `(no se borra nada sin respaldo) y la app se reinicia con los datos previos.\n\n` +
      `Si la app sí abre y sólo se apagó de golpe (corte de luz), elegí "Continuar".`,
    buttons: ['Restaurar datos previos', 'Continuar'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });

  if (choice !== 0) {
    logger.info('Updater', 'El usuario eligió continuar sin restaurar');
    return false;
  }

  const result = await restoreBackup(backupPath, { relaunch: true });

  if (!result.success) {
    logger.error('Updater', `No se pudo restaurar el backup previo: ${result.error}`);
    return false;
  }

  logger.info('Updater', `Restauración programada desde ${path.basename(backupPath)}`);
  return true;
}

export default {
  beginStartupAfterUpdate,
  markStartupComplete,
  markUpdateInstalling,
  findLatestPreUpdateBackup,
  getUpdateStateFilePath,
};
