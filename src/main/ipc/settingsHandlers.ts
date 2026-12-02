import { ipcMain } from 'electron';
import { logger } from '../utils/logger';
import { prisma } from '../database/init';
import { getCurrentSession } from './authHandlers';

// Nombres que el setup inicial considera "sin configurar". Deben coincidir con
// los que usa App.tsx para decidir si muestra la pantalla de bienvenida.
const DEFAULT_BUSINESS_NAMES = ['Mi Negocio', 'Mi Kiosko', 'Mi Kiosco'];

export function registerSettingsHandlers() {
  // Obtener configuración
  ipcMain.handle('settings:get', async () => {
    try {
      let config = await prisma.appConfig.findUnique({
        where: { id: 'config' },
      });

      // Si no existe, crear con valores por defecto
      if (!config) {
        config = await prisma.appConfig.create({
          data: { id: 'config' },
        });
      }

      return { success: true, data: config };
    } catch (error) {
      logger.error('Settings', 'Error getting settings', error);
      return { success: false, error: 'Error al obtener configuración' };
    }
  });

  // Guardar configuración
  ipcMain.handle('settings:update', async (_, data: {
    businessName?: string;
    businessAddress?: string;
    businessPhone?: string;
    businessCuit?: string;
    ticketHeader?: string;
    ticketFooter?: string;
    transferFeePercent?: number;
    defaultMinStock?: number;
    autoBackup?: boolean;
    sessionTimeout?: number;
  }) => {
    try {
      // [Fase 4 / SEC-01] Cambiar la configuración es sólo para ADMIN. La única
      // excepción es el setup inicial, que corre antes del login y únicamente
      // mientras el negocio siga con el nombre de fábrica.
      const session = getCurrentSession();

      if (session && session.role !== 'ADMIN') {
        logger.warn('Security', `settings:update bloqueado para ${session.username}`);
        return { success: false, error: 'No tenés permisos para cambiar la configuración' };
      }

      if (!session) {
        const config = await prisma.appConfig.findUnique({ where: { id: 'config' } });
        const businessName = config?.businessName?.trim();
        const isFactoryDefault = !businessName || DEFAULT_BUSINESS_NAMES.includes(businessName);

        if (!isFactoryDefault) {
          logger.warn('Security', 'settings:update bloqueado sin sesión');
          return { success: false, error: 'Sesión no iniciada' };
        }
      }

      const config = await prisma.appConfig.upsert({
        where: { id: 'config' },
        update: data,
        create: { id: 'config', ...data },
      });

      return { success: true, data: config };
    } catch (error) {
      logger.error('Settings', 'Error updating settings', error);
      return { success: false, error: 'Error al guardar configuración' };
    }
  });
}
