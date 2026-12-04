import { IpcMain } from 'electron';
import { logger } from '../utils/logger';
import { prisma } from '../database/init';
import { getCurrentSession } from './authHandlers';

interface SaleItemData {
  productId: string;
  quantity: number;
  unitPrice: number;
}

interface CreateSaleData {
  items: SaleItemData[];
  paymentMethod: 'CASH' | 'DEBIT' | 'CREDIT' | 'MIXED' | 'TRANSFER' | 'FIADO' | 'OTHER';
  amountPaid: number;
  discount?: number;
  transferFee?: number;
  /** Ignorado: el usuario de la venta sale de la sesión del proceso principal. */
  userId?: string;
  cashRegisterId?: string;
  customerId?: string; // Para ventas fiadas
  // Pago mixto
  mixedPaymentMethod1?: string;
  mixedPaymentAmount1?: number;
  mixedPaymentMethod2?: string;
  mixedPaymentAmount2?: number;
}

// Error de validación de la venta: el mensaje es seguro para mostrar al cajero.
class SaleValidationError extends Error {}

// Monto que la venta realmente suma/resta del efectivo de la caja.
function getCashRegisterIncrement(sale: {
  paymentMethod: string;
  total: number;
  mixedPaymentMethod1?: string | null;
  mixedPaymentAmount1?: number | null;
  mixedPaymentMethod2?: string | null;
  mixedPaymentAmount2?: number | null;
}): number {
  if (sale.paymentMethod === 'CASH') {
    return sale.total;
  }
  if (sale.paymentMethod === 'MIXED') {
    let amount = 0;
    if (sale.mixedPaymentMethod1 === 'CASH') {
      amount += sale.mixedPaymentAmount1 || 0;
    }
    if (sale.mixedPaymentMethod2 === 'CASH') {
      amount += sale.mixedPaymentAmount2 || 0;
    }
    return amount;
  }
  return 0;
}

export function registerSaleHandlers(ipcMain: IpcMain): void {
  // Crear venta (punto de venta)
  ipcMain.handle('sales:create', async (_, data: CreateSaleData) => {
    try {
      // [SEC] El usuario de la venta no lo elige el renderer: se toma de la
      // sesión abierta en el proceso principal. Antes `data.userId` permitía
      // atribuir ventas a otro usuario (y usar su caja) desde un renderer
      // comprometido.
      const session = getCurrentSession();

      if (!session) {
        return { success: false, error: 'Sesión no iniciada' };
      }

      const userId = session.userId;

      // [S-02] Una venta sin items no es válida
      if (!Array.isArray(data.items) || data.items.length === 0) {
        return { success: false, error: 'La venta no tiene productos' };
      }

      // Calcular totales
      const subtotal = data.items.reduce(
        (sum, item) => sum + item.quantity * item.unitPrice,
        0
      );
      const discount = data.discount ?? 0;
      const transferFee = data.transferFee ?? 0;
      const total = subtotal - discount + transferFee;
      const change = data.amountPaid - total;

      // Transacción: crear venta + descontar stock
      const result = await prisma.$transaction(async (tx) => {
        // [S-08] La venta sólo puede sumar a la caja del turno que la realizó:
        // no se acepta una caja cerrada ni la de otro usuario. Si el POS no
        // manda caja, se usa la caja abierta del propio turno.
        let cashRegisterId = data.cashRegisterId;

        if (cashRegisterId) {
          const cashRegister = await tx.cashRegister.findUnique({
            where: { id: cashRegisterId },
          });

          if (!cashRegister || cashRegister.status !== 'OPEN' || cashRegister.userId !== userId) {
            throw new SaleValidationError('La caja de este turno no está abierta');
          }
        } else {
          const ownOpenRegister = await tx.cashRegister.findFirst({
            where: { status: 'OPEN', userId },
          });
          cashRegisterId = ownOpenRegister?.id;
        }

        // 1. Crear la venta
        const sale = await tx.sale.create({
          data: {
            subtotal,
            discount,
            total,
            paymentMethod: data.paymentMethod,
            amountPaid: data.amountPaid,
            change: change > 0 ? change : 0,
            userId,
            cashRegisterId,
            customerId: data.customerId, // Para ventas fiadas
            // Pago mixto
            mixedPaymentMethod1: data.mixedPaymentMethod1,
            mixedPaymentAmount1: data.mixedPaymentAmount1,
            mixedPaymentMethod2: data.mixedPaymentMethod2,
            mixedPaymentAmount2: data.mixedPaymentAmount2,
            items: {
              create: data.items.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                subtotal: item.quantity * item.unitPrice,
              })),
            },
          },
          include: {
            items: { include: { product: true } },
            user: { select: { name: true } },
            customer: { select: { name: true } },
          },
        });

        // 2. Descontar stock de cada producto (o componentes si es combo)
        for (const item of data.items) {
          const product = await tx.product.findUnique({
            where: { id: item.productId },
            include: {
              comboComponents: {
                include: {
                  component: true
                }
              }
            }
          });

          if (!product) {
            throw new SaleValidationError(`Producto no encontrado: ${item.productId}`);
          }

          // [S-02] Validar cantidad y precio antes de tocar el stock
          if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
            throw new SaleValidationError(`Cantidad inválida para "${product.name}"`);
          }
          if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
            throw new SaleValidationError(`Precio inválido para "${product.name}"`);
          }

          // Si es un combo, descontar stock de los componentes
          if (product.isCombo && product.comboComponents.length > 0) {
            for (const comboComp of product.comboComponents) {
              const componentProduct = comboComp.component;
              const quantityToDeduct = comboComp.quantity * item.quantity;

              // [S-02] No permitir stock negativo del componente
              if (componentProduct.stock < quantityToDeduct) {
                throw new SaleValidationError(
                  `Stock insuficiente de "${componentProduct.name}" para el combo "${product.name}" (disponible: ${componentProduct.stock}, requerido: ${quantityToDeduct})`
                );
              }

              const newStock = componentProduct.stock - quantityToDeduct;

              // Actualizar stock del componente
              await tx.product.update({
                where: { id: componentProduct.id },
                data: { stock: newStock },
              });

              // Registrar movimiento de stock del componente
              await tx.stockMovement.create({
                data: {
                  type: 'SALE',
                  quantity: -quantityToDeduct,
                  reason: `Venta combo "${product.name}" #${sale.id.slice(0, 8)}`,
                  stockBefore: componentProduct.stock,
                  stockAfter: newStock,
                  productId: componentProduct.id,
                  userId,
                  saleId: sale.id,
                },
              });
            }
          } else {
            // [S-02] No permitir stock negativo
            if (product.stock < item.quantity) {
              throw new SaleValidationError(
                `Stock insuficiente de "${product.name}" (disponible: ${product.stock}, solicitado: ${item.quantity})`
              );
            }

            // Producto simple: descontar stock normal
            const newStock = product.stock - item.quantity;

            // Actualizar stock
            await tx.product.update({
              where: { id: item.productId },
              data: { stock: newStock },
            });

            // Registrar movimiento de stock
            await tx.stockMovement.create({
              data: {
                type: 'SALE',
                quantity: -item.quantity,
                reason: `Venta #${sale.id.slice(0, 8)}`,
                stockBefore: product.stock,
                stockAfter: newStock,
                productId: item.productId,
                userId,
                saleId: sale.id,
              },
            });
          }
        }

        // 3. Actualizar total de ventas en caja con el monto que realmente entra en caja
        const cashRegisterIncrement = getCashRegisterIncrement({
          paymentMethod: data.paymentMethod,
          total,
          mixedPaymentMethod1: data.mixedPaymentMethod1,
          mixedPaymentAmount1: data.mixedPaymentAmount1,
          mixedPaymentMethod2: data.mixedPaymentMethod2,
          mixedPaymentAmount2: data.mixedPaymentAmount2,
        });

        if (cashRegisterId && cashRegisterIncrement > 0) {
          await tx.cashRegister.update({
            where: { id: cashRegisterId },
            data: {
              salesTotal: { increment: cashRegisterIncrement },
            },
          });
        }

        // 4. Si es fiado, actualizar balance del cliente
        if (data.paymentMethod === 'FIADO' && data.customerId) {
          await tx.customer.update({
            where: { id: data.customerId },
            data: {
              balance: { increment: total },
            },
          });
        }

        return sale;
      }, { timeout: 20000 });

      return { success: true, data: result };
    } catch (error) {
      logger.error('Sale', 'Error creating sale', error);
      if (error instanceof SaleValidationError) {
        return { success: false, error: error.message };
      }
      return { success: false, error: 'Error al procesar la venta' };
    }
  });

  // Obtener ventas del día
  ipcMain.handle('sales:getToday', async () => {
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const tomorrow = new Date(today);
      tomorrow.setDate(tomorrow.getDate() + 1);

      const sales = await prisma.sale.findMany({
        where: {
          createdAt: {
            gte: today,
            lt: tomorrow,
          },
        },
        include: {
          items: { include: { product: true } },
          user: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      return { success: true, data: sales };
    } catch (error) {
      logger.error('Sale', 'Error getting today sales', error);
      return { success: false, error: 'Error al obtener ventas del día' };
    }
  });

  // Obtener ventas por rango de fechas
  ipcMain.handle('sales:getByDateRange', async (_, start: Date, end: Date) => {
    try {
      const sales = await prisma.sale.findMany({
        where: {
          createdAt: {
            gte: new Date(start),
            lte: new Date(end),
          },
        },
        include: {
          items: { include: { product: true } },
          user: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      return { success: true, data: sales };
    } catch (error) {
      logger.error('Sale', 'Error getting sales by date range', error);
      return { success: false, error: 'Error al obtener ventas' };
    }
  });

  // Obtener venta por ID
  ipcMain.handle('sales:getById', async (_, id: string) => {
    try {
      const sale = await prisma.sale.findUnique({
        where: { id },
        include: {
          items: { include: { product: true } },
          user: { select: { name: true } },
        },
      });

      if (!sale) {
        return { success: false, error: 'Venta no encontrada' };
      }

      return { success: true, data: sale };
    } catch (error) {
      logger.error('Sale', 'Error getting sale', error);
      return { success: false, error: 'Error al obtener venta' };
    }
  });

  // Cancelar venta (y restaurar stock)
  ipcMain.handle('sales:cancel', async (_, id: string, reason: string) => {
    try {
      const result = await prisma.$transaction(async (tx) => {
        // Obtener la venta
        const sale = await tx.sale.findUnique({
          where: { id },
          include: { items: true },
        });

        if (!sale) {
          throw new Error('Venta no encontrada');
        }

        if (sale.status === 'CANCELLED') {
          throw new Error('La venta ya está cancelada');
        }

        // Restaurar stock de cada producto (o de sus componentes si es un combo)
        for (const item of sale.items) {
          const product = await tx.product.findUnique({
            where: { id: item.productId },
            include: {
              comboComponents: { include: { component: true } },
            },
          });

          if (!product) continue;

          // [S-03] Un combo no tiene stock propio: lo que se descontó fue
          // el stock de sus componentes, así que eso es lo que se restaura.
          if (product.isCombo && product.comboComponents.length > 0) {
            for (const comboComp of product.comboComponents) {
              const componentProduct = comboComp.component;
              const quantityToRestore = comboComp.quantity * item.quantity;
              const newStock = componentProduct.stock + quantityToRestore;

              await tx.product.update({
                where: { id: componentProduct.id },
                data: { stock: newStock },
              });

              await tx.stockMovement.create({
                data: {
                  type: 'RETURN',
                  quantity: quantityToRestore,
                  reason: `Cancelación venta combo "${product.name}" #${sale.id.slice(0, 8)}: ${reason}`,
                  stockBefore: componentProduct.stock,
                  stockAfter: newStock,
                  productId: componentProduct.id,
                  userId: sale.userId,
                },
              });
            }
            continue;
          }

          const newStock = product.stock + item.quantity;

          await tx.product.update({
            where: { id: item.productId },
            data: { stock: newStock },
          });

          await tx.stockMovement.create({
            data: {
              type: 'RETURN',
              quantity: item.quantity,
              reason: `Cancelación venta #${sale.id.slice(0, 8)}: ${reason}`,
              stockBefore: product.stock,
              stockAfter: newStock,
              productId: item.productId,
              userId: sale.userId,
            },
          });
        }

        // [S-03] Revertir el efectivo que la venta había sumado a la caja.
        const cashRefund = getCashRegisterIncrement(sale);
        if (sale.cashRegisterId && cashRefund > 0) {
          await tx.cashRegister.update({
            where: { id: sale.cashRegisterId },
            data: { salesTotal: { decrement: cashRefund } },
          });
        }

        // [S-03] Revertir la deuda del cliente si la venta fue fiada.
        if (sale.paymentMethod === 'FIADO' && sale.customerId) {
          await tx.customer.update({
            where: { id: sale.customerId },
            data: { balance: { decrement: sale.total } },
          });
        }

        // Marcar venta como cancelada
        const updatedSale = await tx.sale.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            cancelReason: reason,
          },
        });

        return updatedSale;
      }, { timeout: 20000 });

      return { success: true, data: result };
    } catch (error) {
      logger.error('Sale', 'Error cancelling sale', error);
      return { success: false, error: 'Error al cancelar venta' };
    }
  });

  // Resumen diario de ventas
  ipcMain.handle('sales:getDailySummary', async () => {
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const tomorrow = new Date(today);
      tomorrow.setDate(tomorrow.getDate() + 1);

      const [salesData, countByPayment] = await Promise.all([
        // Total general
        prisma.sale.aggregate({
          where: {
            createdAt: { gte: today, lt: tomorrow },
            status: 'COMPLETED',
          },
          _sum: { total: true },
          _count: true,
        }),
        // Por método de pago
        prisma.sale.groupBy({
          by: ['paymentMethod'],
          where: {
            createdAt: { gte: today, lt: tomorrow },
            status: 'COMPLETED',
          },
          _sum: { total: true },
          _count: true,
        }),
      ]);

      return {
        success: true,
        data: {
          totalSales: salesData._sum.total ?? 0,
          salesCount: salesData._count,
          byPaymentMethod: countByPayment,
        },
      };
    } catch (error) {
      logger.error('Sale', 'Error getting daily summary', error);
      return { success: false, error: 'Error al obtener resumen' };
    }
  });
}
