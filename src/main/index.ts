import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import path from 'path';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { registerProductHandlers } from './ipc/productHandlers';
import { registerCategoryHandlers } from './ipc/categoryHandlers';
import { registerSaleHandlers } from './ipc/saleHandlers';
import { registerStockHandlers } from './ipc/stockHandlers';
import { registerAuthHandlers, getCurrentSession, restorePersistedSession } from './ipc/authHandlers';
import { installIpcGuards } from './ipc/ipcGuards';
import { registerSettingsHandlers } from './ipc/settingsHandlers';
import { registerCustomerHandlers } from './ipc/customerHandlers';
import { registerBackupHandlers, createAutoBackup } from './ipc/backupHandlers';
import { registerLicenseHandlers, validateLicense } from './ipc/licenseHandlers';
import { registerReportHandlers } from './ipc/reportHandlers';
import { initDatabase } from './database/init';
import { setupAutoUpdater, checkForUpdatesOnStartup } from './services/autoUpdater';
import { beginStartupAfterUpdate, markStartupComplete } from './services/updateRollback';
import { logger } from './utils/logger';

// Manejo global de errores no capturados
process.on('uncaughtException', (error) => {
  const errorMsg = `Error no capturado: ${error.message}\n\nStack: ${error.stack}`;
  fs.writeFileSync(
    path.join(app.getPath('userData'), 'crash-log.txt'),
    `${new Date().toISOString()}\n${errorMsg}\n\n`,
    { flag: 'a' }
  );
  dialog.showErrorBox('Error Fatal - StockPOS', errorMsg);
  app.quit();
});

process.on('unhandledRejection', (reason) => {
  const errorMsg = `Promesa rechazada: ${reason}`;
  fs.writeFileSync(
    path.join(app.getPath('userData'), 'crash-log.txt'),
    `${new Date().toISOString()}\n${errorMsg}\n\n`,
    { flag: 'a' }
  );
  logger.error('App', errorMsg);
});

// Deshabilitar aceleración de hardware si causa problemas
app.disableHardwareAcceleration();

// Prevenir multiples instancias - DEBE ser lo primero
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

let mainWindow: BrowserWindow | null = null;

// Detectar modo desarrollo: solo cuando NODE_ENV es explícitamente 'development'
const isDev = process.env.NODE_ENV === 'development';

// Obtener la ruta del icono
// [H-05] Una sola ruta por entorno: build/ en desarrollo y resources/ en
// producción (electron-builder lo copia ahí vía extraResources en package.json).
// Antes se probaban 3 ubicaciones en cada arranque.
function getIconPath(): string | undefined {
  try {
    const iconPath = isDev
      ? path.join(__dirname, '../../build/icon.ico')
      : path.join(process.resourcesPath, 'icon.ico');

    if (fs.existsSync(iconPath)) {
      logger.debug('App', `Icono encontrado en: ${iconPath}`);
      return iconPath;
    }

    logger.warn('App', `Icono no encontrado en: ${iconPath}`);
    return undefined;
  } catch (e) {
    logger.error('App', 'Error obteniendo ruta de icono', e);
    return undefined;
  }
}

// Verificar licencia al inicio
async function checkLicense(): Promise<boolean> {
  const licenseInfo = await validateLicense();
  if (!licenseInfo.isValid) {
    logger.warn('License', licenseInfo.message);
    // En producción podrías mostrar un diálogo y cerrar la app
    // Por ahora solo logueamos
  }
  logger.info('License', `Estado: ${licenseInfo.type} - ${licenseInfo.message}`);
  return licenseInfo.isValid;
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 700,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    title: 'StockPOS',
    autoHideMenuBar: true,
    backgroundColor: '#0f172a',
    icon: getIconPath(),
    show: false, // No mostrar hasta que esté lista
  });

  // [Fase 5 / SEC-06] La ventana sólo puede mostrar la app. Sin esto, un enlace
  // o un `window.location` podía navegar a un sitio remoto dentro de la ventana
  // que tiene `window.api`, o abrir ventanas nuevas.
  const allowedOrigin = isDev
    ? 'http://localhost:5174'
    : pathToFileURL(path.join(__dirname, '../renderer/index.html')).toString();

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(allowedOrigin)) {
      event.preventDefault();
      logger.warn('Security', `Navegación externa bloqueada: ${url}`);
    }
  });

  // Mostrar cuando esté lista
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    if (!isDev) {
      mainWindow?.maximize();
    }
  });

  // [Fase 4 / SEC-01] Instalar el control de sesión/rol ANTES de registrar los
  // handlers: envuelve ipcMain.handle y aplica la política a todos los canales.
  installIpcGuards(ipcMain, getCurrentSession);

  // Registrar todos los handlers IPC
  registerProductHandlers(ipcMain);
  registerCategoryHandlers(ipcMain);
  registerSaleHandlers(ipcMain);
  registerStockHandlers(ipcMain);
  registerAuthHandlers(ipcMain);
  registerSettingsHandlers();
  registerCustomerHandlers(ipcMain);
  registerBackupHandlers();
  registerLicenseHandlers();
  registerReportHandlers();

  // === APP (bloqueo/pago) ===
  ipcMain.handle('app:openExternal', async (_, url: string) => {
    try {
      const { shell } = require('electron');
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        return { success: false, error: 'URL inválida' };
      }
      await shell.openExternal(url);
      return { success: true };
    } catch (e) {
      logger.error('App', 'Error abriendo URL externa', e);
      return { success: false, error: 'No se pudo abrir el enlace' };
    }
  });
  ipcMain.handle('app:quit', async () => {
    app.quit();
    return { success: true };
  });

  // Configurar auto-updater (solo en producción)
  if (!isDev) {
    setupAutoUpdater(mainWindow);
  }

  if (isDev) {
    mainWindow.loadURL('http://localhost:5174');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Segunda instancia - enfocar ventana existente
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  try {
    logger.info('App', 'Iniciando StockPOS...');

    // [Fase 6 / DIST-02] Si la versión nueva no arrancó las últimas dos veces,
    // se ofrece restaurar el backup previo ANTES de abrir la base de datos.
    // Si el usuario acepta, la app se relanza sola y este arranque no sigue.
    const updateRecoveryStarted = await beginStartupAfterUpdate();
    if (updateRecoveryStarted) {
      return;
    }

    // Verificar licencia
    await checkLicense();
    
    // Inicializar base de datos
    await initDatabase();
    logger.info('Database', 'Base de datos inicializada');

    // [Fase 5 / SEC-05] Reabrir la sesión que guardó el proceso principal tras
    // el último login válido (el renderer ya no puede elegir el usuario).
    await restorePersistedSession();
    
    await createWindow();
    logger.info('App', 'Ventana principal creada');

    // [Fase 6 / DIST-02] El arranque posterior a la actualización llegó hasta
    // acá: no se cuenta como fallo y no se vuelve a ofrecer el rollback.
    markStartupComplete();

    // Verificar actualizaciones en segundo plano (solo producción)
    if (!isDev) {
      checkForUpdatesOnStartup();
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  } catch (error) {
    logger.error('App', 'Error al iniciar', error);
    app.quit();
  }
});

app.on('window-all-closed', async () => {
  // Crear backup automático antes de cerrar
  try {
    await createAutoBackup();
  } catch (error) {
    logger.error('App', 'Error al crear backup automático', error);
  }
  
  if (process.platform !== 'darwin') {
    logger.info('App', 'Cerrando aplicación');
    app.quit();
  }
});
