/**
 * Sistema de Backup y Restauración para StockPOS
 * Permite crear, restaurar y gestionar backups de la base de datos
 */

import { ipcMain, dialog, app } from 'electron';
import path from 'path';
import fs from 'fs';
import { logger } from '../utils/logger';
import { getProductionDbPath, getBackupDir } from '../database/dbPaths';
import { prisma } from '../database/init';
import { inspectBackup, describeInspection } from '../database/backupValidation';

// Ruta de la base de datos y de backups: SIEMPRE desde dbPaths.ts (única
// fuente de verdad, compartida con init.ts y autoUpdater.ts).
const dbPath = getProductionDbPath();
const backupDir = getBackupDir();

interface BackupInfo {
  name: string;
  path: string;
  size: number;
  createdAt: string;
}

// Asegurar que existe el directorio de backups
function ensureBackupDir(): void {
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
}

// Generar nombre de archivo para backup
function generateBackupName(): string {
  const now = new Date();
  const dateStr = now.toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .split('Z')[0];
  return `stockpos-backup-${dateStr}.db`;
}

// Escapar un literal SQL (VACUUM INTO no admite parámetros en el nombre).
function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

// Generar una copia consistente de la base con VACUUM INTO.
// Copiar el .db en caliente deja archivos -wal/-shm y produce backups
// inconsistentes si hay escrituras pendientes.
async function snapshotDatabase(targetPath: string): Promise<void> {
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { force: true });
  }
  await prisma.$executeRawUnsafe(`VACUUM INTO '${escapeSqlLiteral(targetPath)}'`);
}

// Reemplaza la base activa por un archivo ya validado, limpiando WAL/SHM
// obsoletos y reconectando Prisma. Si algo falla, Prisma queda reconectado:
// si no, todos los handlers posteriores fallarían hasta reiniciar la app.
async function replaceDatabaseWith(sourcePath: string): Promise<{ ok: boolean; error?: string }> {
  await prisma.$disconnect().catch(() => undefined);

  try {
    fs.rmSync(dbPath + '-wal', { force: true });
    fs.rmSync(dbPath + '-shm', { force: true });
    fs.copyFileSync(sourcePath, dbPath);

    await prisma.$connect();

    const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>('PRAGMA integrity_check');
    const value = rows.length > 0 ? Object.values(rows[0])[0] : undefined;

    if (String(value).toLowerCase() !== 'ok') {
      return { ok: false, error: `la base reemplazada falló la verificación (${String(value)})` };
    }

    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  } finally {
    await prisma.$connect().catch(() => undefined);
  }
}

// Crear backup de la base de datos
async function createBackup(customPath?: string): Promise<{ success: boolean; path?: string; error?: string }> {
  try {
    ensureBackupDir();

    // Verificar que la DB existe
    if (!fs.existsSync(dbPath)) {
      return { success: false, error: 'Base de datos no encontrada' };
    }

    const backupName = generateBackupName();
    const backupPath = customPath || path.join(backupDir, backupName);

    // [S-05] Copia consistente (sin -wal/-shm) en vez de copiar el archivo en caliente.
    await snapshotDatabase(backupPath);

    // La copia recién creada también se valida: VACUUM INTO puede fallar a
    // medias y dejar un archivo ilegible que el usuario sólo descubriría al
    // intentar restaurarlo.
    const inspection = await inspectBackup(backupPath);
    if (!inspection.ok) {
      fs.rmSync(backupPath, { force: true });
      return {
        success: false,
        error: `El backup creado no es válido: ${describeInspection(inspection)}`,
      };
    }

    logger.info('Backup', `Backup creado y verificado: ${backupName}`);
    
    return { success: true, path: backupPath };
  } catch (error) {
    logger.error('Backup', 'Error al crear backup', error);
    return { success: false, error: String(error) };
  }
}

// Restaurar backup
// [S-01] Restauración segura: verifica el backup ANTES de tocar el archivo
// activo, desconecta Prisma, reemplaza, reconecta, verifica y relanza.
async function restoreBackup(
  backupPath: string,
  options: { relaunch?: boolean } = {}
): Promise<{ success: boolean; error?: string; requiresRestart?: boolean }> {
  try {
    if (!fs.existsSync(backupPath)) {
      return { success: false, error: 'Archivo de backup no encontrado' };
    }

    // 1. Validar el backup antes de tocar nada: integridad + esquema actual.
    // Restaurar un backup de una versión vieja sin las tablas necesarias
    // dejaría la app inutilizable después de reiniciar.
    const inspection = await inspectBackup(backupPath);
    if (!inspection.ok) {
      return {
        success: false,
        error: `No se puede restaurar: ${describeInspection(inspection)}`,
      };
    }

    // 2. Backup de seguridad del estado actual
    ensureBackupDir();
    const safetyBackupName = `safety-backup-${Date.now()}.db`;
    const safetyBackupPath = path.join(backupDir, safetyBackupName);
    let safetyCreated = false;

    if (fs.existsSync(dbPath)) {
      await snapshotDatabase(safetyBackupPath);
      safetyCreated = true;
      logger.info('Backup', `Backup de seguridad creado: ${safetyBackupName}`);
    }

    // 3/4. Desconectar, reemplazar, reconectar y verificar en un solo paso
    const replacement = await replaceDatabaseWith(backupPath);

    if (!replacement.ok) {
      // 5. Rollback al backup de seguridad si la restauración falló o quedó corrupta
      if (safetyCreated) {
        const rollback = await replaceDatabaseWith(safetyBackupPath);
        if (rollback.ok) {
          logger.error('Backup', 'Restauración revertida: se recuperó el backup de seguridad');
        } else {
          logger.error('Backup', `No se pudo revertir al backup de seguridad: ${rollback.error}`);
        }
      }
      return { success: false, error: `No se pudo restaurar: ${replacement.error}` };
    }

    // Podar backups de seguridad viejos; los pre-migración nunca se tocan.
    cleanOldBackups();

    logger.info('Backup', `Base de datos restaurada desde: ${backupPath}`);

    // 7. Relanzar para que el proceso vuelva a abrir la base nueva.
    // Se espera un momento para que el renderer reciba la respuesta.
    if (options.relaunch !== false) {
      setTimeout(() => {
        app.relaunch();
        app.exit(0);
      }, 1500);
      return { success: true, requiresRestart: true };
    }

    return { success: true };
  } catch (error) {
    logger.error('Backup', 'Error al restaurar backup', error);
    return { success: false, error: String(error) };
  }
}

// Listar backups disponibles
function listBackups(): BackupInfo[] {
  try {
    ensureBackupDir();
    
    const files = fs.readdirSync(backupDir);
    const backups: BackupInfo[] = [];

    for (const file of files) {
      if (file.endsWith('.db') && file.startsWith('stockpos-backup-')) {
        const filePath = path.join(backupDir, file);
        const stats = fs.statSync(filePath);
        
        backups.push({
          name: file,
          path: filePath,
          size: stats.size,
          createdAt: stats.mtime.toISOString(),
        });
      }
    }

    // Ordenar por fecha (más reciente primero)
    backups.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    
    return backups;
  } catch (error) {
    logger.error('Backup', 'Error al listar backups', error);
    return [];
  }
}

// Eliminar un backup
function deleteBackup(backupPath: string): boolean {
  try {
    if (fs.existsSync(backupPath)) {
      fs.unlinkSync(backupPath);
      
      // También eliminar archivos WAL y SHM si existen
      const walPath = backupPath + '-wal';
      const shmPath = backupPath + '-shm';
      
      if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
      if (fs.existsSync(shmPath)) fs.unlinkSync(shmPath);
      
      logger.info('Backup', `Backup eliminado: ${backupPath}`);
      return true;
    }
    return false;
  } catch (error) {
    logger.error('Backup', 'Error al eliminar backup', error);
    return false;
  }
}

// Limpiar backups antiguos (mantener últimos N de cada tipo).
// IMPORTANTE: sólo se rotan los backups creados por la app. Los
// `kioskoapp-pre-migration-*.db` los genera la migración legacy y NUNCA
// deben borrarse automáticamente: son la única copia de los datos viejos.
function cleanOldBackups(keepCount: number = 10): number {
  try {
    ensureBackupDir();

    const prune = (prefix: string, keep: number): number => {
      const files = fs
        .readdirSync(backupDir)
        .filter((file) => file.startsWith(prefix) && file.endsWith('.db'))
        .map((file) => {
          const filePath = path.join(backupDir, file);
          return { filePath, mtime: fs.statSync(filePath).mtime.getTime() };
        })
        .sort((a, b) => b.mtime - a.mtime);

      return files.slice(keep).reduce((deleted, file) => {
        return deleteBackup(file.filePath) ? deleted + 1 : deleted;
      }, 0);
    };

    // [Fase 2] Antes sólo se rotaba `stockpos-backup-`: los backups de
    // seguridad de cada restauración (`safety-backup-`) se acumulaban para
    // siempre en la carpeta de backups.
    const deleted = prune('stockpos-backup-', keepCount) + prune('safety-backup-', 5);

    if (deleted > 0) {
      logger.info('Backup', `Backups antiguos eliminados: ${deleted}`);
    }

    return deleted;
  } catch (error) {
    logger.error('Backup', 'Error al limpiar backups antiguos', error);
    return 0;
  }
}

// Exportar backup a ubicación seleccionada por usuario
async function exportBackup(): Promise<{ success: boolean; path?: string; error?: string }> {
  try {
    const result = await dialog.showSaveDialog({
      title: 'Exportar Backup',
      defaultPath: path.join(app.getPath('documents'), generateBackupName()),
      filters: [
        { name: 'Base de datos SQLite', extensions: ['db'] }
      ],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, error: 'Operación cancelada' };
    }

    return await createBackup(result.filePath);
  } catch (error) {
    logger.error('Backup', 'Error al exportar backup', error);
    return { success: false, error: String(error) };
  }
}

// Importar backup desde ubicación seleccionada por usuario
async function importBackup(): Promise<{ success: boolean; error?: string }> {
  try {
    const result = await dialog.showOpenDialog({
      title: 'Importar Backup',
      filters: [
        { name: 'Base de datos SQLite', extensions: ['db'] }
      ],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'Operación cancelada' };
    }

    // Confirmar la restauración
    const confirm = await dialog.showMessageBox({
      type: 'warning',
      title: 'Confirmar Restauración',
      message: '¿Está seguro de restaurar este backup?',
      detail: 'Se reemplazarán todos los datos actuales. Se creará un backup de seguridad automáticamente.',
      buttons: ['Cancelar', 'Restaurar'],
      defaultId: 0,
      cancelId: 0,
    });

    if (confirm.response !== 1) {
      return { success: false, error: 'Operación cancelada' };
    }

    return await restoreBackup(result.filePaths[0]);
  } catch (error) {
    logger.error('Backup', 'Error al importar backup', error);
    return { success: false, error: String(error) };
  }
}

// Registrar handlers IPC
export function registerBackupHandlers(): void {
  // Crear backup automático
  ipcMain.handle('backup:create', async () => {
    const result = await createBackup();
    cleanOldBackups(10); // Mantener últimos 10 backups
    return result;
  });

  // Restaurar backup
  ipcMain.handle('backup:restore', async (_, backupPath: string) => {
    return await restoreBackup(backupPath);
  });

  // Listar backups
  ipcMain.handle('backup:list', async () => {
    return { success: true, data: listBackups() };
  });

  // Eliminar backup
  ipcMain.handle('backup:delete', async (_, backupPath: string) => {
    const success = deleteBackup(backupPath);
    return { success };
  });

  // Exportar a ubicación personalizada
  ipcMain.handle('backup:export', async () => {
    return await exportBackup();
  });

  // Importar desde archivo externo
  ipcMain.handle('backup:import', async () => {
    return await importBackup();
  });

  // Obtener directorio de backups
  ipcMain.handle('backup:getDir', async () => {
    ensureBackupDir();
    return { success: true, path: backupDir };
  });

  logger.info('Backup', 'Handlers de backup registrados');
}

// Función para backup automático al cerrar la app
export async function createAutoBackup(): Promise<void> {
  try {
    const result = await createBackup();
    if (result.success) {
      logger.info('Backup', 'Backup automático creado al cerrar');
      cleanOldBackups(10);
    }
  } catch (error) {
    logger.error('Backup', 'Error en backup automático', error);
  }
}

export { createBackup, restoreBackup, listBackups, deleteBackup, cleanOldBackups };
