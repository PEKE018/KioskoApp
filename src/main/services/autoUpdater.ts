/**
 * Sistema de Auto-Actualización para StockPOS
 * Usa electron-updater para verificar y descargar actualizaciones
 */

import { autoUpdater } from 'electron-updater';
import { BrowserWindow, ipcMain, app } from 'electron';
import { logger } from '../utils/logger';
import { getProductionDbPath, getBackupDir, getDocumentsBackupDir } from '../database/dbPaths';
import { createBackup } from '../ipc/backupHandlers';
import { prisma } from '../database/init';
import { markUpdateInstalling } from './updateRollback';
import fs from 'fs';
import path from 'path';

let mainWindow: BrowserWindow | null = null;

// [Fase 6 / DIST-01] Versión que el updater ofreció/descargó. Se usa para
// nombrar el backup final y para el estado de rollback.
let pendingUpdateVersion: string | null = null;

// Configurar auto-updater
export function setupAutoUpdater(window: BrowserWindow): void {
  mainWindow = window;

  // Configuración manual: solo notificar y descargar cuando el usuario lo decida
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  // Logging
  autoUpdater.logger = {
    info: (message: unknown) => logger.info('Updater', String(message)),
    warn: (message: unknown) => logger.warn('Updater', String(message)),
    error: (message: unknown) => logger.error('Updater', String(message)),
    debug: (message: unknown) => logger.debug('Updater', String(message)),
  };

  // Eventos
  autoUpdater.on('checking-for-update', () => {
    logger.info('Updater', 'Verificando actualizaciones...');
    sendToRenderer('update-checking');
  });

  autoUpdater.on('update-available', (info) => {
    pendingUpdateVersion = info.version;
    logger.info('Updater', 'Actualización disponible', info);
    sendToRenderer('update-available', {
      version: info.version,
      releaseDate: info.releaseDate,
      releaseNotes: info.releaseNotes,
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    logger.info('Updater', 'No hay actualizaciones disponibles', info);
    sendToRenderer('update-not-available', {
      version: info.version,
    });
  });

  autoUpdater.on('error', (err) => {
    logger.error('Updater', 'Error al actualizar', err);
    sendToRenderer('update-error', {
      message: err.message,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    logger.debug('Updater', `Descargando: ${progress.percent.toFixed(1)}%`);
    sendToRenderer('update-progress', {
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    });
  });

  autoUpdater.on('update-downloaded', async (info) => {
    pendingUpdateVersion = info.version;
    logger.info('Updater', 'Actualización descargada', info);
    
    // CRÍTICO: Crear backup preventivo antes de actualizar
    logger.info('Updater', 'Creando backup preventivo antes de actualizar...');
    try {
      const backupResult = await createPreUpdateBackup(info.version);
      if (backupResult.success) {
        logger.info('Updater', `Backup preventivo creado: ${backupResult.path}`);
      } else {
        logger.warn('Updater', 'No se pudo crear backup preventivo, pero continuando...');
      }
    } catch (error) {
      logger.error('Updater', 'Error en backup preventivo', error);
    }
    
    sendToRenderer('update-downloaded', {
      version: info.version,
      releaseNotes: info.releaseNotes,
    });
  });

  // Registrar handlers IPC
  registerUpdateHandlers();
}

// Enviar mensaje al renderer
function sendToRenderer(channel: string, data?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

// Registrar handlers IPC para actualizaciones
function registerUpdateHandlers(): void {
  // Verificar actualizaciones
  ipcMain.handle('updater:check', async () => {
    try {
      const result = await autoUpdater.checkForUpdates();
      const currentVersion = app.getVersion();
      const availableVersion = result?.updateInfo?.version;
      const updateAvailable = Boolean(availableVersion && availableVersion !== currentVersion);

      return { 
        success: true, 
        updateAvailable,
        version: availableVersion,
        currentVersion,
      };
    } catch (error) {
      logger.error('Updater', 'Error al verificar actualizaciones', error);
      return { success: false, error: String(error) };
    }
  });

  // Descargar actualización
  ipcMain.handle('updater:download', async () => {
    try {
      await autoUpdater.downloadUpdate();
      return { success: true };
    } catch (error) {
      logger.error('Updater', 'Error al descargar actualización', error);
      return { success: false, error: String(error) };
    }
  });

  // Instalar actualización (reinicia la app)
  //
  // [Fase 6 / DIST-01] La guarda de "caja abierta" que existía sólo en el
  // renderer (UpdateNotification/Settings) no alcanza: el canal IPC se puede
  // invocar sin pasar por esa pantalla. Acá se repite la guarda y, además, se
  // exige un backup FRESCO justo antes de cerrar: el backup de
  // `update-downloaded` puede ser viejo si el kiosco siguió vendiendo.
  // Si el backup no se puede crear, NO se instala: el usuario puede reintentar.
  ipcMain.handle('updater:install', async () => {
    try {
      const openCashRegister = await prisma.cashRegister.findFirst({
        where: { status: 'OPEN' },
        select: { id: true },
      });

      if (openCashRegister) {
        logger.warn('Updater', 'Instalación bloqueada: hay una caja abierta');
        return {
          success: false,
          error: 'Cierre la caja antes de instalar una actualización.',
        };
      }

      const targetVersion = pendingUpdateVersion ?? 'desconocida';

      logger.info('Updater', `Creando backup final antes de instalar ${targetVersion}...`);
      const backup = await createPreUpdateBackup(targetVersion);

      if (!backup.success) {
        logger.error('Updater', 'Instalación cancelada: no se pudo crear el backup final', backup.error);
        return {
          success: false,
          error: `No se pudo crear el backup previo a la actualización: ${backup.error ?? 'error desconocido'}`,
        };
      }

      // Se escribe ANTES de cerrar: si la versión nueva no arranca, el
      // arranque siguiente ofrece restaurar este mismo backup (DIST-02).
      markUpdateInstalling(targetVersion, app.getVersion());

      logger.info('Updater', `Instalando actualización ${targetVersion} (backup: ${backup.path})`);
      autoUpdater.quitAndInstall(false, true);
      return { success: true };
    } catch (error) {
      logger.error('Updater', 'Error al instalar actualización', error);
      return { success: false, error: String(error) };
    }
  });

  // Obtener versión actual
  ipcMain.handle('updater:getCurrentVersion', async () => {
    const { app } = require('electron');
    return { success: true, version: app.getVersion() };
  });

  logger.info('Updater', 'Handlers de actualización registrados');
}

// Verificar actualizaciones al inicio (con delay)
export function checkForUpdatesOnStartup(): void {
  // Esperar 10 segundos antes de verificar (para no bloquear el inicio)
  setTimeout(async () => {
    try {
      logger.info('Updater', 'Verificando actualizaciones al inicio...');
      await autoUpdater.checkForUpdates();
    } catch (error) {
      logger.warn('Updater', 'No se pudo verificar actualizaciones', error);
    }
  }, 10000);
}

// Configurar URL del servidor de actualizaciones
export function setUpdateFeedURL(url: string): void {
  autoUpdater.setFeedURL({
    provider: 'generic',
    url: url,
  });
  logger.info('Updater', `Feed URL configurada: ${url}`);
}

/**
 * Crear backup preventivo antes de actualizar
 * Este backup se guarda con un nombre especial para fácil identificación
 */
async function createPreUpdateBackup(newVersion: string): Promise<{ success: boolean; path?: string; error?: string }> {
  try {
    const dbPath = getProductionDbPath();
    const backupDir = getBackupDir();
    
    // Asegurar que existe el directorio de backups
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
    
    // Verificar que la DB existe
    if (!fs.existsSync(dbPath)) {
      return { success: false, error: 'Base de datos no encontrada' };
    }
    
    // Nombre especial para backup pre-actualización
    const now = new Date();
    const dateStr = now.toISOString()
      .replace(/[:.]/g, '-')
      .replace('T', '_')
      .split('Z')[0];
    const backupName = `PRE-UPDATE-to-${newVersion}-${dateStr}.db`;
    const backupPath = path.join(backupDir, backupName);
    
    // [S-05] Copia consistente vía VACUUM INTO (no copiar el .db en caliente)
    const backupResult = await createBackup(backupPath);
    if (!backupResult.success) {
      return backupResult;
    }

    // También crear una copia en Documentos del usuario como respaldo adicional
    try {
      const documentsBackupDir = getDocumentsBackupDir();
      if (!fs.existsSync(documentsBackupDir)) {
        fs.mkdirSync(documentsBackupDir, { recursive: true });
      }
      const documentsBackupPath = path.join(documentsBackupDir, backupName);
      await createBackup(documentsBackupPath);
      logger.info('Updater', `Backup adicional en Documentos: ${documentsBackupPath}`);
    } catch (docError) {
      logger.warn('Updater', 'No se pudo crear backup en Documentos', docError);
    }
    
    logger.info('Updater', `Backup pre-actualización creado: ${backupName}`);
    return { success: true, path: backupPath };
  } catch (error) {
    logger.error('Updater', 'Error al crear backup pre-actualización', error);
    return { success: false, error: String(error) };
  }
}

// Para usar con GitHub Releases
export function setupGitHubReleases(owner: string, repo: string): void {
  autoUpdater.setFeedURL({
    provider: 'github',
    owner,
    repo,
  });
  logger.info('Updater', `Configurado para GitHub: ${owner}/${repo}`);
}

export default {
  setupAutoUpdater,
  checkForUpdatesOnStartup,
  setUpdateFeedURL,
  setupGitHubReleases,
};
