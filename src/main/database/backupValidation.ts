/**
 * Validación de archivos de backup de StockPOS.
 *
 * Un backup puede estar íntegro a nivel SQLite pero ser de una versión vieja
 * (KioskoApp) sin las tablas que Prisma espera. Restaurarlo así deja la app
 * inutilizable hasta reinstalar/restaurar otro backup. Por eso, antes de
 * reemplazar la base activa, se verifica:
 *   1. Que el archivo exista y sea una base SQLite legible.
 *   2. `PRAGMA integrity_check` devuelva "ok".
 *   3. Estén todas las tablas que crea `schemaMigrations.ts`.
 *
 * Este módulo NO importa init.ts (evita ciclos): abre una conexión Prisma
 * temporal contra el archivo que se quiere inspeccionar.
 */

import { PrismaClient } from '@prisma/client';
import fs from 'fs';
import { CREATE_TABLES_SQL } from './schemaMigrations';

export interface BackupInspection {
  ok: boolean;
  exists: boolean;
  integrityOk: boolean;
  integrityError?: string;
  missingTables: string[];
  error?: string;
}

// Las tablas requeridas se derivan del SQL de creación para que no exista una
// segunda lista que se desincronice cuando se agregue una tabla nueva.
export const REQUIRED_TABLES: string[] = Array.from(
  CREATE_TABLES_SQL.matchAll(/CREATE TABLE IF NOT EXISTS "([^"]+)"/g)
).map((match) => match[1]);

function openProbe(filePath: string): PrismaClient {
  // Prisma exige slashes en Windows; encodeURI evita romper rutas con espacios.
  const normalized = filePath.replace(/\\/g, '/');
  return new PrismaClient({
    datasources: { db: { url: `file:${encodeURI(normalized)}` } },
  });
}

/**
 * Inspecciona un backup sin modificarlo y sin tocar la base activa.
 */
export async function inspectBackup(filePath: string): Promise<BackupInspection> {
  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      exists: false,
      integrityOk: false,
      missingTables: [],
      error: 'Archivo de backup no encontrado',
    };
  }

  const probe = openProbe(filePath);
  try {
    const integrityRows = await probe.$queryRawUnsafe<Array<Record<string, unknown>>>(
      'PRAGMA integrity_check'
    );
    const integrityValue =
      integrityRows.length > 0 ? Object.values(integrityRows[0])[0] : undefined;
    const integrityOk = String(integrityValue).toLowerCase() === 'ok';

    if (!integrityOk) {
      return {
        ok: false,
        exists: true,
        integrityOk: false,
        integrityError: String(integrityValue),
        missingTables: [],
      };
    }

    const tableRows = await probe.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT name FROM sqlite_master WHERE type = 'table'`
    );
    const existingTables = new Set(tableRows.map((row) => row.name));
    const missingTables = REQUIRED_TABLES.filter((table) => !existingTables.has(table));

    return {
      ok: missingTables.length === 0,
      exists: true,
      integrityOk: true,
      missingTables,
    };
  } catch (error) {
    return {
      ok: false,
      exists: true,
      integrityOk: false,
      missingTables: [],
      error: String(error),
    };
  } finally {
    await probe.$disconnect().catch(() => undefined);
  }
}

/** Mensaje legible para mostrarle al usuario por qué un backup no sirve. */
export function describeInspection(inspection: BackupInspection): string {
  if (inspection.error) return inspection.error;
  if (!inspection.integrityOk) {
    return `la verificación de integridad falló (${inspection.integrityError ?? 'desconocido'})`;
  }
  if (inspection.missingTables.length > 0) {
    return `es de una versión anterior, le faltan tablas: ${inspection.missingTables.join(', ')}`;
  }
  return 'es válido';
}
