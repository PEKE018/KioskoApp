import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMain } from 'electron';

const mocks = vi.hoisted(() => ({
  getCurrentSession: vi.fn(),
  transaction: vi.fn(),
  findOpenCashRegister: vi.fn(),
  createPayment: vi.fn(),
  updateCustomer: vi.fn(),
  updateCashRegister: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('../../main/database/init', () => ({
  prisma: { $transaction: mocks.transaction },
}));

vi.mock('../../main/ipc/authHandlers', () => ({
  getCurrentSession: mocks.getCurrentSession,
}));

vi.mock('../../main/utils/logger', () => ({
  logger: { error: mocks.logError },
}));

import { registerCustomerHandlers } from '../../main/ipc/customerHandlers';

const openCashRegister = { id: 'cash-1' };
const session = { userId: 'user-1', username: 'cashier', name: 'Cajero', role: 'CASHIER' as const };

function createPaymentHandler() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  } as unknown as IpcMain;

  registerCustomerHandlers(ipcMain);
  return handlers.get('customers:registerPayment')!;
}

describe('customers:registerPayment', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getCurrentSession.mockReturnValue(session);
    mocks.findOpenCashRegister.mockResolvedValue(openCashRegister);
    mocks.createPayment.mockResolvedValue({ id: 'payment-1' });
    mocks.updateCustomer.mockResolvedValue({ id: 'customer-1', balance: 50 });
    mocks.updateCashRegister.mockResolvedValue(openCashRegister);
    mocks.transaction.mockImplementation((callback: (tx: unknown) => unknown) =>
      Promise.resolve(callback({
        cashRegister: {
          findFirst: mocks.findOpenCashRegister,
          update: mocks.updateCashRegister,
        },
        creditPayment: { create: mocks.createPayment },
        customer: { update: mocks.updateCustomer },
      }))
    );
  });

  it('records a cash payment with the active cashier and increments drawer cash', async () => {
    const handler = createPaymentHandler();
    const result = await handler({}, { customerId: 'customer-1', amount: 100, paymentMethod: 'CASH' });

    expect(result).toMatchObject({ success: true });
    expect(mocks.createPayment).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerId: 'customer-1',
        amount: 100,
        paymentMethod: 'CASH',
        userId: 'user-1',
        cashRegisterId: 'cash-1',
      }),
    });
    expect(mocks.updateCustomer).toHaveBeenCalledWith({
      where: { id: 'customer-1' },
      data: { balance: { decrement: 100 } },
    });
    expect(mocks.updateCashRegister).toHaveBeenCalledWith({
      where: { id: 'cash-1' },
      data: { salesTotal: { increment: 100 } },
    });
  });

  it('records a non-cash payment without increasing physical cash', async () => {
    const handler = createPaymentHandler();
    const result = await handler({}, { customerId: 'customer-1', amount: 75, paymentMethod: 'TRANSFER' });

    expect(result).toMatchObject({ success: true });
    expect(mocks.createPayment).toHaveBeenCalledWith({
      data: expect.objectContaining({ paymentMethod: 'TRANSFER', cashRegisterId: 'cash-1' }),
    });
    expect(mocks.updateCashRegister).not.toHaveBeenCalled();
  });

  it('only adds the cash portion of a mixed payment to the drawer', async () => {
    const handler = createPaymentHandler();
    const result = await handler({}, {
      customerId: 'customer-1',
      amount: 100,
      paymentMethod: 'MIXED',
      mixedPaymentMethod1: 'CASH',
      mixedPaymentAmount1: 40,
      mixedPaymentMethod2: 'TRANSFER',
      mixedPaymentAmount2: 60,
    });

    expect(result).toMatchObject({ success: true });
    expect(mocks.updateCashRegister).toHaveBeenCalledWith({
      where: { id: 'cash-1' },
      data: { salesTotal: { increment: 40 } },
    });
  });

  it('does not record a payment when the cashier has no open register', async () => {
    mocks.findOpenCashRegister.mockResolvedValue(null);
    const handler = createPaymentHandler();
    const result = await handler({}, { customerId: 'customer-1', amount: 100, paymentMethod: 'CASH' });

    expect(result).toMatchObject({
      success: false,
      error: 'Abrí la caja de tu turno antes de registrar un pago de fiado',
    });
    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.updateCustomer).not.toHaveBeenCalled();
  });
});
