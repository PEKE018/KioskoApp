import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { logger } from '../utils/logger';

/**
 * [Fase 4 / SEC-01] Hasta ahora sólo `users:*` verificaba sesión y rol: cualquier
 * `window.api.*` podía crear ventas, restaurar backups o tocar stock sin login.
 * Este módulo envuelve `ipcMain.handle` una sola vez, antes de registrar los
 * handlers, y aplica la política a todos los canales.
 */

export interface SessionUser {
  userId: string;
  username: string;
  name: string;
  role: 'ADMIN' | 'CASHIER';
}

type SessionGetter = () => SessionUser | null;
type IpcListener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

// Canales que deben responder antes de que exista una sesión: login, setup
// inicial y servicios que no exponen datos del negocio.
const PUBLIC_CHANNELS = new Set<string>([
  'auth:login',
  'auth:loginWithPin',
  'auth:logout',
  'auth:getCurrentUser',
  'auth:restoreSession',
  'auth:getInitialCredentials',
  'settings:get',
  // El setup corre antes del login. `settingsHandlers` deja guardar sólo
  // mientras la configuración siga siendo la de fábrica.
  'settings:update',
  'license:validate',
  'license:activate',
  'license:getInfo',
  'license:hasFeature',
  'license:getMachineId',
  'app:openExternal',
  'app:quit',
  'updater:check',
  'updater:download',
  // [Fase 6 / DIST-01] `updater:install` salió de los canales públicos: es
  // una acción que cierra la app y no debe poder dispararse desde la pantalla
  // de login. Requiere sesión (cualquier rol), y el proceso principal además
  // exige caja cerrada y backup previo.
  'updater:getCurrentVersion',
]);

// Canales de administración: espejo de las rutas AdminRoute del renderer.
// `products:create` queda fuera a propósito: el POS permite crear un producto
// al escanear un código desconocido.
const ADMIN_CHANNELS = new Set<string>([
  'users:getAll',
  'users:create',
  'users:update',
  'users:delete',
  'categories:create',
  'categories:update',
  'categories:delete',
  'categories:reorder',
  'products:update',
  'products:delete',
  'stock:add',
  'stock:remove',
  'stock:adjust',
  'stock:getAllMovements',
  'reports:salesByDay',
  'reports:topProducts',
  'reports:profit',
  'reports:byCategory',
  'reports:byCashier',
  'reports:cashierHistory',
  'backup:create',
  'backup:restore',
  'backup:list',
  'backup:delete',
  'backup:export',
  'backup:import',
  'backup:getDir',
  'sales:cancel',
]);

export function installIpcGuards(ipcMain: IpcMain, getSession: SessionGetter): void {
  const originalHandle = ipcMain.handle.bind(ipcMain);

  ipcMain.handle = ((channel: string, listener: IpcListener) => {
    originalHandle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      if (PUBLIC_CHANNELS.has(channel)) {
        return listener(event, ...args);
      }

      const session = getSession();

      if (!session) {
        logger.warn('Security', `IPC bloqueado sin sesión: ${channel}`);
        return { success: false, error: 'Sesión no iniciada' };
      }

      if (ADMIN_CHANNELS.has(channel) && session.role !== 'ADMIN') {
        logger.warn('Security', `IPC de administrador bloqueado para ${session.username}: ${channel}`);
        return { success: false, error: 'No tenés permisos para esta acción' };
      }

      return listener(event, ...args);
    });
  }) as typeof ipcMain.handle;
}
