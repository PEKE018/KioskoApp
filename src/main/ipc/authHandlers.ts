import { IpcMain, app } from 'electron';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';
import { prisma } from '../database/init';
import { setCurrentUser } from './stockHandlers';
import { logger } from '../utils/logger';
import {
  ThrottleRecord,
  formatLockMessage,
  lockRemainingMs,
  normalizeRecord,
  registerFailure,
} from '../services/loginThrottle';

interface CreateUserData {
  username: string;
  password: string;
  pin?: string;
  name: string;
  role: 'ADMIN' | 'CASHIER';
}

interface UpdateUserData {
  username?: string;
  name?: string;
  role?: 'ADMIN' | 'CASHIER';
  pin?: string | null;
  active?: boolean;
}

// Sesión actual
let currentSession: {
  userId: string;
  username: string;
  name: string;
  role: 'ADMIN' | 'CASHIER';
} | null = null;

// [Fase 5 / SEC-05] La sesión se guarda en el proceso principal y no en el
// renderer: antes `auth:restoreSession` aceptaba cualquier `userId` enviado por
// la ventana, así que un renderer comprometido podía abrir una sesión de ADMIN.
// Ahora sólo se restaura el usuario que quedó guardado acá tras un login real.
const SESSION_FILE = 'session.json';

function sessionFilePath(): string {
  return path.join(app.getPath('userData'), SESSION_FILE);
}

function persistSession(userId: string): void {
  try {
    const file = sessionFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ userId }), 'utf-8');
  } catch (error) {
    logger.warn('Auth', 'No se pudo guardar la sesión', error);
  }
}

function clearPersistedSession(): void {
  try {
    fs.unlinkSync(sessionFilePath());
  } catch {
    // No había sesión guardada: nada que limpiar.
  }
}

function readPersistedUserId(): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFilePath(), 'utf-8')) as { userId?: unknown };
    return typeof raw.userId === 'string' && raw.userId.length > 0 ? raw.userId : null;
  } catch {
    return null;
  }
}

// [SEC] Intentos fallidos de login. Se guardan en disco (userData) para que
// cerrar y reabrir la app no borre el bloqueo y permita seguir probando PINs.
const ATTEMPTS_FILE = 'login-attempts.json';
let attemptsCache: Record<string, ThrottleRecord> | null = null;

function attemptsFilePath(): string {
  return path.join(app.getPath('userData'), ATTEMPTS_FILE);
}

function loadAttempts(): Record<string, ThrottleRecord> {
  if (attemptsCache) return attemptsCache;

  try {
    const raw = JSON.parse(fs.readFileSync(attemptsFilePath(), 'utf-8')) as unknown;
    attemptsCache = raw && typeof raw === 'object' ? (raw as Record<string, ThrottleRecord>) : {};
  } catch {
    attemptsCache = {};
  }

  return attemptsCache;
}

function persistAttempts(): void {
  try {
    const file = attemptsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(loadAttempts()), 'utf-8');
  } catch (error) {
    logger.warn('Auth', 'No se pudo guardar el registro de intentos', error);
  }
}

/** Devuelve el mensaje de bloqueo si la clave está bloqueada, o null si puede intentar. */
function lockMessageFor(key: string): string | null {
  const now = Date.now();
  const records = loadAttempts();
  const record = normalizeRecord(records[key], now);

  if (!record) {
    if (records[key]) {
      delete records[key];
      persistAttempts();
    }
    return null;
  }

  const remaining = lockRemainingMs(record, now);
  return remaining > 0 ? formatLockMessage(remaining) : null;
}

function registerFailedAttempt(key: string): void {
  const records = loadAttempts();
  const now = Date.now();
  records[key] = registerFailure(normalizeRecord(records[key], now), now);
  persistAttempts();
}

function clearFailedAttempts(key: string): void {
  const records = loadAttempts();

  if (records[key]) {
    delete records[key];
    persistAttempts();
  }
}

/**
 * Reabre en el proceso principal la sesión guardada por un login anterior.
 * Se llama al arrancar, después de inicializar la base de datos.
 */
export async function restorePersistedSession(): Promise<void> {
  const userId = readPersistedUserId();
  if (!userId) return;

  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user || !user.active) {
      clearPersistedSession();
      return;
    }

    currentSession = {
      userId: user.id,
      username: user.username,
      name: user.name,
      role: user.role as 'ADMIN' | 'CASHIER',
    };
    setCurrentUser(user.id);
    logger.info('Auth', `Sesión restaurada para ${user.username}`);
  } catch (error) {
    logger.warn('Auth', 'No se pudo restaurar la sesión guardada', error);
  }
}

interface SeparateCashProductSummary {
  productId: string;
  productName: string;
  quantity: number;
  total: number;
  paymentMethod: string;
}

async function attachCashRegisterUser<T extends { userId: string }>(cashRegister: T | null) {
  if (!cashRegister) {
    return null;
  }

  let userName = 'Usuario desconocido';

  try {
    const user = await prisma.user.findUnique({
      where: { id: cashRegister.userId },
      select: { name: true },
    });

    if (user?.name) {
      userName = user.name;
    }
  } catch (error) {
    logger.warn('Auth', 'No se pudo resolver el usuario de la caja', error);
  }

  return {
    ...cashRegister,
    user: { name: userName },
  };
}

function calculateSeparateCashBreakdown(
  salesWithItems: Array<{
    total: number;
    paymentMethod: string;
    mixedPaymentMethod1: string | null;
    mixedPaymentAmount1: number | null;
    mixedPaymentMethod2: string | null;
    mixedPaymentAmount2: number | null;
    items: Array<{
      quantity: number;
      subtotal: number;
      product: { id: string; name: string; separateCash: boolean };
    }>;
  }>
) {
  let separateCashTotal = 0;
  const separateCashProducts: SeparateCashProductSummary[] = [];

  for (const sale of salesWithItems) {
    for (const item of sale.items) {
      if (!item.product.separateCash) {
        continue;
      }

      separateCashTotal += item.subtotal;

      if (sale.paymentMethod === 'MIXED' && sale.mixedPaymentMethod1 && sale.mixedPaymentMethod2) {
        const saleTotal = sale.total || 1;
        const proportion1 = (sale.mixedPaymentAmount1 || 0) / saleTotal;
        const proportion2 = (sale.mixedPaymentAmount2 || 0) / saleTotal;
        const amount1 = item.subtotal * proportion1;
        const amount2 = item.subtotal * proportion2;

        const existing1 = separateCashProducts.find(
          (product) => product.productId === item.product.id && product.paymentMethod === sale.mixedPaymentMethod1
        );
        if (existing1) {
          existing1.quantity += item.quantity * proportion1;
          existing1.total += amount1;
        } else {
          separateCashProducts.push({
            productId: item.product.id,
            productName: item.product.name,
            quantity: item.quantity * proportion1,
            total: amount1,
            paymentMethod: sale.mixedPaymentMethod1,
          });
        }

        const existing2 = separateCashProducts.find(
          (product) => product.productId === item.product.id && product.paymentMethod === sale.mixedPaymentMethod2
        );
        if (existing2) {
          existing2.quantity += item.quantity * proportion2;
          existing2.total += amount2;
        } else {
          separateCashProducts.push({
            productId: item.product.id,
            productName: item.product.name,
            quantity: item.quantity * proportion2,
            total: amount2,
            paymentMethod: sale.mixedPaymentMethod2,
          });
        }

        continue;
      }

      const existing = separateCashProducts.find(
        (product) => product.productId === item.product.id && product.paymentMethod === sale.paymentMethod
      );
      if (existing) {
        existing.quantity += item.quantity;
        existing.total += item.subtotal;
      } else {
        separateCashProducts.push({
          productId: item.product.id,
          productName: item.product.name,
          quantity: item.quantity,
          total: item.subtotal,
          paymentMethod: sale.paymentMethod,
        });
      }
    }
  }

  return {
    separateCashTotal,
    separateCashProducts,
  };
}

const PAYMENT_METHOD_ORDER = ['CASH', 'DEBIT', 'TRANSFER', 'CREDIT', 'FIADO', 'OTHER'];

interface PaymentMethodBreakdownEntry {
  method: string;
  total: number;
  products: SeparateCashProductSummary[];
}

/**
 * Desglosa TODOS los productos vendidos (no solo los de "caja aparte") por
 * medio de pago: cuánto entró en efectivo, débito, transferencia, etc., y
 * el listado completo de productos vendidos bajo cada medio.
 *
 * Reusa el mismo criterio que calculateSeparateCashBreakdown para ventas
 * con pago mixto: reparte cantidad/importe de cada item de forma
 * proporcional entre los dos medios de pago usados en esa venta.
 */
function calculatePaymentMethodBreakdown(
  salesWithItems: Array<{
    total: number;
    paymentMethod: string;
    mixedPaymentMethod1: string | null;
    mixedPaymentAmount1: number | null;
    mixedPaymentMethod2: string | null;
    mixedPaymentAmount2: number | null;
    items: Array<{
      quantity: number;
      subtotal: number;
      product: { id: string; name: string };
    }>;
  }>
): PaymentMethodBreakdownEntry[] {
  const buckets = new Map<string, SeparateCashProductSummary[]>();

  const addToBucket = (
    method: string,
    productId: string,
    productName: string,
    quantity: number,
    total: number
  ) => {
    const list = buckets.get(method) ?? [];
    const existing = list.find((product) => product.productId === productId);

    if (existing) {
      existing.quantity += quantity;
      existing.total += total;
    } else {
      list.push({ productId, productName, quantity, total, paymentMethod: method });
    }

    buckets.set(method, list);
  };

  for (const sale of salesWithItems) {
    for (const item of sale.items) {
      if (sale.paymentMethod === 'MIXED' && sale.mixedPaymentMethod1 && sale.mixedPaymentMethod2) {
        const saleTotal = sale.total || 1;
        const proportion1 = (sale.mixedPaymentAmount1 || 0) / saleTotal;
        const proportion2 = (sale.mixedPaymentAmount2 || 0) / saleTotal;

        addToBucket(
          sale.mixedPaymentMethod1,
          item.product.id,
          item.product.name,
          item.quantity * proportion1,
          item.subtotal * proportion1
        );
        addToBucket(
          sale.mixedPaymentMethod2,
          item.product.id,
          item.product.name,
          item.quantity * proportion2,
          item.subtotal * proportion2
        );
        continue;
      }

      addToBucket(sale.paymentMethod, item.product.id, item.product.name, item.quantity, item.subtotal);
    }
  }

  const methods = Array.from(buckets.keys()).sort((a, b) => {
    const indexA = PAYMENT_METHOD_ORDER.indexOf(a);
    const indexB = PAYMENT_METHOD_ORDER.indexOf(b);
    return (indexA === -1 ? 999 : indexA) - (indexB === -1 ? 999 : indexB);
  });

  return methods.map((method) => {
    const products = buckets.get(method)!;
    const total = products.reduce((sum, product) => sum + product.total, 0);
    return { method, total, products };
  });
}

async function buildCashRegisterDetails(cashRegisterId: string) {
  const cashRegister = await prisma.cashRegister.findUnique({
    where: { id: cashRegisterId },
  });

  if (!cashRegister) {
    return null;
  }

  const cashRegisterWithUser = await attachCashRegisterUser(cashRegister);
  const salesWithItems = await prisma.sale.findMany({
    where: { cashRegisterId },
    include: {
      items: {
        include: {
          product: {
            select: { id: true, name: true, separateCash: true },
          },
        },
      },
    },
  });

  const { separateCashTotal, separateCashProducts } = calculateSeparateCashBreakdown(salesWithItems);
  const generalCashTotal = cashRegister.salesTotal - separateCashTotal;
  const paymentMethodBreakdown = calculatePaymentMethodBreakdown(salesWithItems);
  const creditPayments = await prisma.creditPayment.findMany({
    where: { cashRegisterId },
    include: {
      customer: { select: { name: true } },
      user: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
  const creditPaymentsTotal = creditPayments.reduce((total, payment) => total + payment.amount, 0);

  return {
    ...cashRegisterWithUser,
    separateCashTotal,
    separateCashProducts,
    generalCashTotal,
    paymentMethodBreakdown,
    creditPayments,
    creditPaymentsTotal,
  };
}

export function registerAuthHandlers(ipcMain: IpcMain): void {
  // Login con usuario y contraseña
  ipcMain.handle('auth:login', async (_, username: string, password: string) => {
    try {
      const throttleKey = `password:${String(username ?? '').trim().toLowerCase()}`;
      const lockedMessage = lockMessageFor(throttleKey);

      if (lockedMessage) {
        return { success: false, error: lockedMessage };
      }

      const user = await prisma.user.findUnique({
        where: { username },
      });

      if (!user || !user.active) {
        registerFailedAttempt(throttleKey);
        return { success: false, error: 'Usuario o contraseña incorrectos' };
      }

      const isValid = await bcrypt.compare(password, user.password);

      if (!isValid) {
        registerFailedAttempt(throttleKey);
        return { success: false, error: 'Usuario o contraseña incorrectos' };
      }

      clearFailedAttempts(throttleKey);

      // Guardar sesión
      currentSession = {
        userId: user.id,
        username: user.username,
        name: user.name,
        role: user.role as 'ADMIN' | 'CASHIER',
      };

      // Setear usuario para handlers de stock
      setCurrentUser(user.id);
      persistSession(user.id);

      return {
        success: true,
        data: {
          id: user.id,
          username: user.username,
          name: user.name,
          role: user.role,
        },
      };
    } catch (error) {
      logger.error('Auth', '\Error logging in:', error);
      return { success: false, error: 'Error al iniciar sesión' };
    }
  });

  // Login rápido con PIN
  ipcMain.handle('auth:loginWithPin', async (_, pin: string) => {
    try {
      // El PIN se prueba sobre el único equipo del negocio, así que el límite
      // es global y no por usuario: si no, girar entre usuarios lo esquivaría.
      const throttleKey = 'pin';
      const lockedMessage = lockMessageFor(throttleKey);

      if (lockedMessage) {
        return { success: false, error: lockedMessage };
      }

      const user = await prisma.user.findUnique({
        where: { pin },
      });

      if (!user || !user.active) {
        registerFailedAttempt(throttleKey);
        return { success: false, error: 'PIN incorrecto' };
      }

      clearFailedAttempts(throttleKey);

      // Guardar sesión
      currentSession = {
        userId: user.id,
        username: user.username,
        name: user.name,
        role: user.role as 'ADMIN' | 'CASHIER',
      };

      setCurrentUser(user.id);
      persistSession(user.id);

      return {
        success: true,
        data: {
          id: user.id,
          username: user.username,
          name: user.name,
          role: user.role,
        },
      };
    } catch (error) {
      logger.error('Auth', '\Error logging in with PIN:', error);
      return { success: false, error: 'Error al iniciar sesión' };
    }
  });

  // Logout
  ipcMain.handle('auth:logout', async () => {
    currentSession = null;
    setCurrentUser(null);
    clearPersistedSession();
    return { success: true };
  });

  // Obtener usuario actual
  ipcMain.handle('auth:getCurrentUser', async () => {
    if (!currentSession) {
      return { success: false, data: null };
    }
    // Exponer `id` (no `userId`) para que el renderer use la misma forma que
    // login/restoreSession y no pierda el identificador del usuario.
    return {
      success: true,
      data: {
        id: currentSession.userId,
        username: currentSession.username,
        name: currentSession.name,
        role: currentSession.role,
      },
    };
  });

  // Restaurar sesión (cuando el frontend tiene usuario guardado pero el backend se reinició).
  // [Fase 5 / SEC-05] No recibe `userId`: usa el guardado por este proceso.
  ipcMain.handle('auth:restoreSession', async () => {
    try {
      const userId = readPersistedUserId();

      if (!userId) {
        return { success: false, data: null, error: 'No hay sesión guardada' };
      }

      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user || !user.active) {
        clearPersistedSession();
        return { success: false, data: null, error: 'Usuario no encontrado o inactivo' };
      }

      // Restaurar sesión
      currentSession = {
        userId: user.id,
        username: user.username,
        name: user.name,
        role: user.role as 'ADMIN' | 'CASHIER',
      };

      // Setear usuario para handlers de stock
      setCurrentUser(user.id);

      return {
        success: true,
        data: {
          id: user.id,
          username: user.username,
          name: user.name,
          role: user.role,
        },
      };
    } catch (error) {
      logger.error('Auth', '\Error restoring session:', error);
      return { success: false, error: 'Error al restaurar sesión' };
    }
  });

  // Cambiar contraseña
  ipcMain.handle('auth:changePassword', async (_, oldPassword: string, newPassword: string) => {
    try {
      if (!currentSession) {
        return { success: false, error: 'No hay sesión activa' };
      }

      const user = await prisma.user.findUnique({
        where: { id: currentSession.userId },
      });

      if (!user) {
        return { success: false, error: 'Usuario no encontrado' };
      }

      const isValid = await bcrypt.compare(oldPassword, user.password);

      if (!isValid) {
        return { success: false, error: 'Contraseña actual incorrecta' };
      }

      const hashedPassword = await bcrypt.hash(newPassword, 10);

      await prisma.user.update({
        where: { id: user.id },
        data: { password: hashedPassword },
      });

      // Marcar que ya no requiere cambio de contraseña
      try {
        await prisma.$executeRawUnsafe('UPDATE "User" SET "requirePasswordChange" = 0 WHERE id = ?;', user.id);
      } catch (e) {
        // Columna puede no existir en versiones antiguas
      }

      // Eliminar archivo de credenciales iniciales si existe (buscar en ambas rutas posibles)
      const isDev = !app.isPackaged;
      const credentialsPaths = [
        path.join(app.getPath('userData'), 'CREDENCIALES_INICIALES.txt'),
        ...(isDev ? [path.join(__dirname, '../../../CREDENCIALES_INICIALES.txt')] : [])
      ];
      
      for (const credPath of credentialsPaths) {
        if (fs.existsSync(credPath)) {
          fs.unlinkSync(credPath);
          logger.info('Auth', 'Archivo de credenciales iniciales eliminado', { path: credPath });
        }
      }

      return { success: true };
    } catch (error) {
      logger.error('Auth', '\Error changing password:', error);
      return { success: false, error: 'Error al cambiar contraseña' };
    }
  });

  // === GESTIÓN DE USUARIOS (solo admin) ===

  // Obtener todos los usuarios
  ipcMain.handle('users:getAll', async () => {
    try {
      if (!currentSession || currentSession.role !== 'ADMIN') {
        return { success: false, error: 'Sin permisos' };
      }

      const users = await prisma.user.findMany({
        select: {
          id: true,
          username: true,
          name: true,
          role: true,
          active: true,
          createdAt: true,
        },
        orderBy: { name: 'asc' },
      });

      return { success: true, data: users };
    } catch (error) {
      logger.error('Auth', '\Error getting users:', error);
      return { success: false, error: 'Error al obtener usuarios' };
    }
  });

  // Crear usuario
  ipcMain.handle('users:create', async (_, data: CreateUserData) => {
    try {
      if (!currentSession || currentSession.role !== 'ADMIN') {
        return { success: false, error: 'Sin permisos' };
      }

      // Verificar username único
      const existing = await prisma.user.findUnique({
        where: { username: data.username },
      });

      if (existing) {
        return { success: false, error: 'El nombre de usuario ya existe' };
      }

      // Un PIN vacío debe guardarse como NULL: la columna es UNIQUE y dos
      // usuarios sin PIN con '' chocaban ('El PIN ya está en uso' / error
      // genérico), por lo que el segundo usuario nuevo no se creaba.
      const pin = typeof data.pin === 'string' && data.pin.trim() ? data.pin.trim() : null;

      // Verificar PIN único si se proporciona
      if (pin) {
        const pinExists = await prisma.user.findUnique({
          where: { pin },
        });
        if (pinExists) {
          return { success: false, error: 'El PIN ya está en uso' };
        }
      }

      const hashedPassword = await bcrypt.hash(data.password, 10);

      const user = await prisma.user.create({
        data: {
          username: data.username,
          password: hashedPassword,
          pin,
          name: data.name,
          role: data.role,
        },
        select: {
          id: true,
          username: true,
          name: true,
          role: true,
          active: true,
        },
      });

      return { success: true, data: user };
    } catch (error) {
      logger.error('Auth', '\Error creating user:', error);
      return { success: false, error: 'Error al crear usuario' };
    }
  });

  // Actualizar usuario
  ipcMain.handle('users:update', async (_, id: string, data: UpdateUserData) => {
    try {
      if (!currentSession || currentSession.role !== 'ADMIN') {
        return { success: false, error: 'Sin permisos' };
      }

      // Verificar si el username ya existe (si se está cambiando)
      if (data.username) {
        const existing = await prisma.user.findFirst({
          where: { username: data.username, NOT: { id } },
        });
        if (existing) {
          return { success: false, error: 'El nombre de usuario ya existe' };
        }
      }

      // Normalizar PIN vacío a NULL (misma razón que en users:create)
      const updateData: UpdateUserData = { ...data };
      const rawPin = updateData.pin;
      if (rawPin !== undefined) {
        updateData.pin = typeof rawPin === 'string' && rawPin.trim() ? rawPin.trim() : null;
      }

      // Verificar PIN único si se está cambiando
      if (updateData.pin) {
        const pinExists = await prisma.user.findFirst({
          where: { pin: updateData.pin, NOT: { id } },
        });
        if (pinExists) {
          return { success: false, error: 'El PIN ya está en uso' };
        }
      }

      const user = await prisma.user.update({
        where: { id },
        data: updateData,
        select: {
          id: true,
          username: true,
          name: true,
          role: true,
          active: true,
        },
      });

      return { success: true, data: user };
    } catch (error) {
      logger.error('Auth', '\Error updating user:', error);
      return { success: false, error: 'Error al actualizar usuario' };
    }
  });

  // Eliminar usuario (soft delete)
  ipcMain.handle('users:delete', async (_, id: string) => {
    try {
      if (!currentSession || currentSession.role !== 'ADMIN') {
        return { success: false, error: 'Sin permisos' };
      }

      // No permitir eliminarse a sí mismo
      if (id === currentSession.userId) {
        return { success: false, error: 'No puede eliminarse a sí mismo' };
      }

      await prisma.user.update({
        where: { id },
        data: { active: false },
      });

      return { success: true };
    } catch (error) {
      logger.error('Auth', '\Error deleting user:', error);
      return { success: false, error: 'Error al eliminar usuario' };
    }
  });

  // === CAJA REGISTRADORA ===

  // Abrir caja
  ipcMain.handle('cashRegister:open', async (_, initialAmount: number) => {
    try {
      if (!currentSession) {
        return { success: false, error: 'No hay sesión activa' };
      }

      // [S-08] Cada turno/usuario tiene su propia caja: la caja abierta de
      // otro usuario no impide abrir la propia.
      const openCash = await prisma.cashRegister.findFirst({
        where: { status: 'OPEN', userId: currentSession.userId },
      });

      if (openCash) {
        return { success: false, error: 'Ya hay una caja abierta en este turno' };
      }

      const cashRegister = await prisma.cashRegister.create({
        data: {
          initialAmount,
          userId: currentSession.userId,
        },
      });

      const cashRegisterWithUser = await attachCashRegisterUser(cashRegister);

      return { success: true, data: cashRegisterWithUser };
    } catch (error) {
      logger.error('Auth', '\Error opening cash register:', error);
      return { success: false, error: 'Error al abrir caja' };
    }
  });

  // Cerrar caja
  ipcMain.handle('cashRegister:close', async (_, finalAmount: number, notes?: string) => {
    try {
      if (!currentSession) {
        return { success: false, error: 'No hay sesión activa' };
      }

      // [S-08] Se cierra la caja del turno activo, no la de otro usuario
      const openCash = await prisma.cashRegister.findFirst({
        where: { status: 'OPEN', userId: currentSession.userId },
      });

      if (!openCash) {
        return { success: false, error: 'No hay una caja abierta en este turno' };
      }

      const currentDetails = await buildCashRegisterDetails(openCash.id);
      if (!currentDetails) {
        return { success: false, error: 'No se pudo obtener el detalle de caja' };
      }

      // El total esperado en caja general NO incluye los productos de caja aparte
      const expectedAmount = openCash.initialAmount + currentDetails.generalCashTotal;
      const difference = finalAmount - expectedAmount;

      const cashRegister = await prisma.cashRegister.update({
        where: { id: openCash.id },
        data: {
          status: 'CLOSED',
          finalAmount,
          difference,
          notes: notes?.trim() || null,
          closedAt: new Date(),
        },
      });

      const closedDetails = await buildCashRegisterDetails(cashRegister.id);

      // Agregar información de caja aparte al resultado
      return { 
        success: true, 
        data: {
          ...closedDetails,
        }
      };
    } catch (error) {
      logger.error('Auth', '\Error closing cash register:', error);
      return { success: false, error: 'Error al cerrar caja' };
    }
  });

  // Obtener caja actual (la del turno del usuario logueado)
  ipcMain.handle('cashRegister:getCurrent', async () => {
    try {
      if (!currentSession) {
        return { success: true, data: null };
      }

      const openCash = await prisma.cashRegister.findFirst({
        where: { status: 'OPEN', userId: currentSession.userId },
      });

      if (!openCash) {
        return { success: true, data: null };
      }
      const currentDetails = await buildCashRegisterDetails(openCash.id);

      return { 
        success: true, 
        data: currentDetails,
      };
    } catch (error) {
      logger.error('Auth', '\Error getting current cash register:', error);
      return { success: false, error: 'Error al obtener caja' };
    }
  });

  ipcMain.handle('cashRegister:getById', async (_, cashRegisterId: string) => {
    try {
      const cashRegisterDetails = await buildCashRegisterDetails(cashRegisterId);

      if (!cashRegisterDetails) {
        return { success: false, error: 'Caja no encontrada' };
      }

      return { success: true, data: cashRegisterDetails };
    } catch (error) {
      logger.error('Auth', 'Error getting cash register by id:', error);
      return { success: false, error: 'Error al obtener detalle de caja' };
    }
  });

  // Forzar cierre de caja (para casos de inconsistencia después de actualizaciones)
  ipcMain.handle('cashRegister:forceClose', async () => {
    try {
      if (!currentSession) {
        return { success: false, error: 'No hay sesión activa' };
      }

      // [S-08] Un admin repara todos los turnos; un cajero, sólo el suyo
      const openRegisters = await prisma.cashRegister.findMany({
        where: currentSession.role === 'ADMIN'
          ? { status: 'OPEN' }
          : { status: 'OPEN', userId: currentSession.userId },
      });

      // [S-09] Cerrar preservando montos: el cierre forzado no debe dejar la
      // caja en 0 ni borrar el efectivo que ya había y se vendió.
      let count = 0;

      for (const openCash of openRegisters) {
        const details = await buildCashRegisterDetails(openCash.id);
        const expectedAmount = details
          ? openCash.initialAmount + details.generalCashTotal
          : openCash.initialAmount;

        const notes = [
          openCash.notes?.trim(),
          'Cierre forzado: se conservó el monto esperado en caja.',
        ]
          .filter(Boolean)
          .join(' | ');

        await prisma.cashRegister.update({
          where: { id: openCash.id },
          data: {
            status: 'CLOSED',
            closedAt: new Date(),
            finalAmount: expectedAmount,
            difference: 0,
            notes,
          },
        });

        count += 1;
      }

      logger.info('Auth', `Cajas forzadamente cerradas: ${count}`);
      return { success: true, count };
    } catch (error) {
      logger.error('Auth', 'Error forzando cierre de caja:', error);
      return { success: false, error: 'Error al forzar cierre' };
    }
  });

  // Historial de cajas
  ipcMain.handle('cashRegister:getHistory', async () => {
    try {
      const history = await prisma.cashRegister.findMany({
        orderBy: { openedAt: 'desc' },
        take: 30,
      });

      const historyWithUsers = await Promise.all(
        history.map((cashRegister) => attachCashRegisterUser(cashRegister))
      );

      return { success: true, data: historyWithUsers };
    } catch (error) {
      logger.error('Auth', '\Error getting cash register history:', error);
      return { success: false, error: 'Error al obtener historial' };
    }
  });

  // Obtener credenciales iniciales (solo si existe el archivo)
  ipcMain.handle('auth:getInitialCredentials', async () => {
    try {
      // Buscar en ambas rutas posibles (producción y desarrollo)
      const isDev = !app.isPackaged;
      const credentialsPaths = [
        path.join(app.getPath('userData'), 'CREDENCIALES_INICIALES.txt'),
        ...(isDev ? [path.join(__dirname, '../../../CREDENCIALES_INICIALES.txt')] : [])
      ];
      
      let credentialsPath = '';
      for (const credPath of credentialsPaths) {
        if (fs.existsSync(credPath)) {
          credentialsPath = credPath;
          break;
        }
      }
      
      if (!credentialsPath) {
        return { success: true, data: null };
      }

      const content = fs.readFileSync(credentialsPath, 'utf-8');
      const lines = content.split('\n');
      
      let username = '';
      let password = '';
      
      for (const line of lines) {
        if (line.startsWith('Usuario:')) {
          username = line.replace('Usuario:', '').trim();
        } else if (line.startsWith('Contraseña:')) {
          password = line.replace('Contraseña:', '').trim();
        }
      }

      if (username && password) {
        return { success: true, data: { username, password } };
      }

      return { success: true, data: null };
    } catch (error) {
      logger.error('Auth', 'Error getting initial credentials:', error);
      return { success: true, data: null };
    }
  });
}

export function getCurrentSession() {
  return currentSession;
}
