import { IpcMain } from 'electron';
import { logger } from '../utils/logger';
import { prisma } from '../database/init';
import { getCurrentSession } from './authHandlers';

interface CreateCustomerData {
  name: string;
  phone?: string;
  notes?: string;
}

interface UpdateCustomerData {
  name?: string;
  phone?: string;
  notes?: string;
  active?: boolean;
}

interface RegisterPaymentData {
  customerId: string;
  amount: number;
  paymentMethod: string;
  mixedPaymentMethod1?: string;
  mixedPaymentAmount1?: number;
  mixedPaymentMethod2?: string;
  mixedPaymentAmount2?: number;
  notes?: string;
}

const CREDIT_PAYMENT_METHODS = new Set(['CASH', 'DEBIT', 'CREDIT', 'TRANSFER', 'MIXED', 'OTHER']);
const MIXED_PAYMENT_METHODS = new Set(['CASH', 'DEBIT', 'CREDIT', 'TRANSFER']);

class NoOpenCashRegisterError extends Error {}

export function registerCustomerHandlers(ipcMain: IpcMain): void {
  // Obtener todos los clientes
  ipcMain.handle('customers:getAll', async () => {
    try {
      const customers = await prisma.customer.findMany({
        where: { active: true },
        orderBy: { name: 'asc' },
        include: {
          _count: {
            select: { sales: true, payments: true }
          }
        }
      });
      return { success: true, data: customers };
    } catch (error) {
      logger.error('Customer', '\Error getting customers:', error);
      return { success: false, error: 'Error al obtener clientes' };
    }
  });

  // Obtener cliente por ID con historial
  ipcMain.handle('customers:getById', async (_, id: string) => {
    try {
      const customer = await prisma.customer.findUnique({
        where: { id },
        include: {
          sales: {
            where: { paymentMethod: 'FIADO' },
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: {
              items: { include: { product: { select: { name: true } } } }
            }
          },
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 50,
            include: { user: { select: { name: true } } }
          }
        }
      });
      return { success: true, data: customer };
    } catch (error) {
      logger.error('Customer', '\Error getting customer:', error);
      return { success: false, error: 'Error al obtener cliente' };
    }
  });

  // Buscar clientes por nombre
  ipcMain.handle('customers:search', async (_, query: string) => {
    try {
      const customers = await prisma.customer.findMany({
        where: {
          active: true,
          name: { contains: query }
        },
        orderBy: { name: 'asc' },
        take: 10
      });
      return { success: true, data: customers };
    } catch (error) {
      logger.error('Customer', '\Error searching customers:', error);
      return { success: false, error: 'Error al buscar clientes' };
    }
  });

  // Crear cliente
  ipcMain.handle('customers:create', async (_, data: CreateCustomerData) => {
    try {
      const customer = await prisma.customer.create({
        data: {
          name: data.name,
          phone: data.phone,
          notes: data.notes,
          balance: 0
        }
      });
      return { success: true, data: customer };
    } catch (error) {
      logger.error('Customer', '\Error creating customer:', error);
      return { success: false, error: 'Error al crear cliente' };
    }
  });

  // Actualizar cliente
  ipcMain.handle('customers:update', async (_, id: string, data: UpdateCustomerData) => {
    try {
      const customer = await prisma.customer.update({
        where: { id },
        data
      });
      return { success: true, data: customer };
    } catch (error) {
      logger.error('Customer', '\Error updating customer:', error);
      return { success: false, error: 'Error al actualizar cliente' };
    }
  });

  // Registrar pago de cliente
  ipcMain.handle('customers:registerPayment', async (_, data: RegisterPaymentData) => {
    const session = getCurrentSession();
    if (!session) {
      return { success: false, error: 'Sesión no iniciada' };
    }

    if (!data || !Number.isFinite(data.amount) || data.amount <= 0) {
      return { success: false, error: 'Ingrese un monto válido' };
    }

    if (!CREDIT_PAYMENT_METHODS.has(data.paymentMethod)) {
      return { success: false, error: 'Seleccione un medio de pago válido' };
    }

    if (data.paymentMethod === 'MIXED') {
      const amount1 = data.mixedPaymentAmount1;
      const amount2 = data.mixedPaymentAmount2;
      if (
        !data.mixedPaymentMethod1 ||
        !data.mixedPaymentMethod2 ||
        !MIXED_PAYMENT_METHODS.has(data.mixedPaymentMethod1) ||
        !MIXED_PAYMENT_METHODS.has(data.mixedPaymentMethod2) ||
        data.mixedPaymentMethod1 === data.mixedPaymentMethod2 ||
        typeof amount1 !== 'number' ||
        !Number.isFinite(amount1) ||
        typeof amount2 !== 'number' ||
        !Number.isFinite(amount2) ||
        (amount1 ?? 0) <= 0 ||
        (amount2 ?? 0) <= 0 ||
        Math.abs((amount1 ?? 0) + (amount2 ?? 0) - data.amount) > 0.01
      ) {
        return { success: false, error: 'Verifique los medios y montos del pago mixto' };
      }
    }

    const cashAmount = data.paymentMethod === 'CASH'
      ? data.amount
      : data.paymentMethod === 'MIXED'
        ? (data.mixedPaymentMethod1 === 'CASH' ? data.mixedPaymentAmount1 ?? 0 : 0) +
          (data.mixedPaymentMethod2 === 'CASH' ? data.mixedPaymentAmount2 ?? 0 : 0)
        : 0;

    try {
      const result = await prisma.$transaction(async (tx) => {
        const cashRegister = await tx.cashRegister.findFirst({
          where: { status: 'OPEN', userId: session.userId },
        });

        if (!cashRegister) {
          throw new NoOpenCashRegisterError('Abrí la caja de tu turno antes de registrar un pago de fiado');
        }

        const payment = await tx.creditPayment.create({
          data: {
            customerId: data.customerId,
            amount: data.amount,
            paymentMethod: data.paymentMethod,
            mixedPaymentMethod1: data.paymentMethod === 'MIXED' ? data.mixedPaymentMethod1 : null,
            mixedPaymentAmount1: data.paymentMethod === 'MIXED' ? data.mixedPaymentAmount1 : null,
            mixedPaymentMethod2: data.paymentMethod === 'MIXED' ? data.mixedPaymentMethod2 : null,
            mixedPaymentAmount2: data.paymentMethod === 'MIXED' ? data.mixedPaymentAmount2 : null,
            notes: data.notes?.trim() || null,
            userId: session.userId,
            cashRegisterId: cashRegister.id,
          }
        });

        const customer = await tx.customer.update({
          where: { id: data.customerId },
          data: {
            balance: { decrement: data.amount }
          }
        });

        if (cashAmount > 0) {
          await tx.cashRegister.update({
            where: { id: cashRegister.id },
            data: { salesTotal: { increment: cashAmount } },
          });
        }

        return { payment, customer };
      });

      return { success: true, data: result };
    } catch (error) {
      if (error instanceof NoOpenCashRegisterError) {
        return { success: false, error: error.message };
      }
      logger.error('Customer', '\Error registering payment:', error);
      return { success: false, error: 'Error al registrar pago' };
    }
  });

  // Eliminar cliente (soft delete)
  ipcMain.handle('customers:delete', async (_, id: string) => {
    try {
      // Verificar si tiene deuda
      const customer = await prisma.customer.findUnique({ where: { id } });
      if (customer && customer.balance > 0) {
        return { success: false, error: 'No se puede eliminar un cliente con deuda pendiente' };
      }

      await prisma.customer.update({
        where: { id },
        data: { active: false }
      });
      return { success: true };
    } catch (error) {
      logger.error('Customer', '\Error deleting customer:', error);
      return { success: false, error: 'Error al eliminar cliente' };
    }
  });

  // Obtener clientes con deuda
  ipcMain.handle('customers:getWithDebt', async () => {
    try {
      const customers = await prisma.customer.findMany({
        where: {
          active: true,
          balance: { gt: 0 }
        },
        orderBy: { balance: 'desc' }
      });
      return { success: true, data: customers };
    } catch (error) {
      logger.error('Customer', '\Error getting customers with debt:', error);
      return { success: false, error: 'Error al obtener clientes con deuda' };
    }
  });
}
