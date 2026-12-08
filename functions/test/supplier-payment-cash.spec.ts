/**
 * SPEC 72: pago a proveedor desde la caja, factura pagada al capturarla,
 * abono sin conexión que excede el saldo y gasto `supplier` bloqueado.
 */

jest.mock('../src/utils/storage', () => ({
    getFileMetadata: jest.fn(async () => ({ fileName: 'f.pdf', mimeType: 'application/pdf' })),
    getFileUrl: jest.fn(async () => 'https://signed.example/f.pdf'),
}));

const sendAlert = jest.fn(async () => undefined);
jest.mock('../src/services/supplier-payment-alert-sender.service', () => ({
    sendUnreconciledSupplierPaymentAlert: sendAlert,
}));

import * as cashSessionsService from '../src/services/cash-sessions.service';
import * as invoicesService from '../src/services/invoices.service';
import * as suppliersRepo from '../src/repositories/suppliers.repository';
import {
    runIdempotentSupplierPayment,
} from '../src/services/supplier-payment-idempotency.service';
import { db } from '../src/utils/firestore';
import { InvoicesController } from '../src/modules/inventory/invoices.controller';
import * as accountingCore from '../src/services/accounting-core.service';
import * as accountingService from '../src/services/accounting.service';
import * as accountingRepo from '../src/repositories/accounting.repository';
import { AuthUser, RolePermission } from '../src/types';

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 10)}`;
const isoDay = (offset: number): string =>
    new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const supplier = () => suppliersRepo.createSupplier({ name: unique('Prov'), isActive: true });

const invoice = (supplierId: string, totalAmount: number, invoiceDate = isoDay(-5)) =>
    invoicesService.createInvoice({
        supplierId,
        invoiceNumber: unique('FAC'),
        invoiceDate,
        totalAmount,
        hasInvoice: false,
        userId: 'admin-user',
    });

const movementsOf = async (cashSessionId: string) =>
    (await db().collection('cashMovements').where('cashSessionId', '==', cashSessionId).get())
        .docs.map((doc) => doc.data());

const paidTotal = async (invoiceId: string) =>
    (await db().collection('invoices').doc(invoiceId).get()).get('paidTotal');

describe('SPEC 72 · abono en efectivo ligado al turno', () => {
    it('baja el saldo y sale como «Pagos a proveedor» en el X y el Z', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const s = await supplier();
        const created = await invoice(s.id, 300);

        const { payment, invoice: updated } = await invoicesService.registerPayment(created.id, {
            amount: 300,
            paymentMethod: 'cash',
            cashSessionId: session.id,
            userId: cajero,
            roleSlug: 'cashier',
        });

        expect(payment.cashSessionId).toBe(session.id);
        expect(updated.balance).toBe(0);
        const [movement] = await movementsOf(session.id);
        expect(movement).toMatchObject({
            type: 'withdrawal',
            amount: 300,
            supplierPaymentId: payment.id,
            branch: 'pharmacy',
        });
        expect(movement.reason).toBe(`Pago a ${s.name}, factura ${created.invoiceNumber}`);

        const x = await cashSessionsService.buildXReport(session.id, cajero, 'cashier');
        expect(x.summary.supplierPayments).toBe(300);
        expect(x.summary.movements.withdrawals.total).toBe(300);
        expect(x.html).toContain('Pagos a proveedor');

        const closed = await cashSessionsService.closeSession(session.id, cajero, 'cashier', 700);
        expect(closed.summary.supplierPayments).toBe(300);
        expect(closed.session.cashDifference).toBe(0);
    });

    it('con tarjeta baja el saldo y no toca ningún turno', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 100);
        const s = await supplier();
        const created = await invoice(s.id, 250);

        const { payment } = await invoicesService.registerPayment(created.id, {
            amount: 250,
            paymentMethod: 'card',
            userId: cajero,
            roleSlug: 'cashier',
        });

        expect(payment.cashSessionId).toBeNull();
        expect(await paidTotal(created.id)).toBe(250);
        expect(await movementsOf(session.id)).toHaveLength(0);
    });

    it('rechaza turno cerrado (409), ajeno (403) y método distinto de efectivo', async () => {
        const s = await supplier();
        const created = await invoice(s.id, 500);
        const dueño = unique('cajero');
        const otro = unique('otro');
        const session = await cashSessionsService.openSession(dueño, 0);

        await expect(invoicesService.registerPayment(created.id, {
            amount: 100, paymentMethod: 'cash', cashSessionId: session.id,
            userId: otro, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 403 });

        await expect(invoicesService.registerPayment(created.id, {
            amount: 100, paymentMethod: 'card', cashSessionId: session.id,
            userId: dueño, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 400 });

        await cashSessionsService.closeSession(session.id, dueño, 'cashier', 0);
        await expect(invoicesService.registerPayment(created.id, {
            amount: 100, paymentMethod: 'cash', cashSessionId: session.id,
            userId: dueño, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 409 });

        expect(await paidTotal(created.id)).toBe(0);
    });

    it('en línea, un abono mayor al saldo se rechaza y no escribe nada', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 0);
        const s = await supplier();
        const created = await invoice(s.id, 100);

        await expect(invoicesService.registerPayment(created.id, {
            amount: 150, paymentMethod: 'cash', cashSessionId: session.id,
            userId: cajero, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 400 });
        expect(await movementsOf(session.id)).toHaveLength(0);
    });

    it('rechaza un proveedor inactivo', async () => {
        const s = await supplier();
        const created = await invoice(s.id, 100);
        await db().collection('suppliers').doc(s.id).update({ isActive: false });

        await expect(invoicesService.registerPayment(created.id, {
            amount: 50, paymentMethod: 'card', userId: 'admin-user', roleSlug: 'admin',
        })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('cancelar con el turno abierto escribe el depósito inverso', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 500);
        const s = await supplier();
        const created = await invoice(s.id, 200);
        const { payment } = await invoicesService.registerPayment(created.id, {
            amount: 200, paymentMethod: 'cash', cashSessionId: session.id,
            userId: cajero, roleSlug: 'cashier',
        });

        await invoicesService.voidPayment(payment.id, {
            reason: 'error de captura', userId: cajero, roleSlug: 'cashier',
        });

        const deposit = (await movementsOf(session.id)).find((m) => m.type === 'deposit');
        expect(deposit).toMatchObject({ amount: 200, supplierPaymentId: payment.id });
        const summary = await cashSessionsService.getSessionSummary(session.id, cajero, 'cashier');
        expect(summary.expectedCashAmount).toBe(500);
        expect(summary.summary.supplierPayments).toBe(0);
        expect(await paidTotal(created.id)).toBe(0);
    });

    it('cancelar con el turno cerrado no toca la caja', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 500);
        const s = await supplier();
        const created = await invoice(s.id, 200);
        const { payment } = await invoicesService.registerPayment(created.id, {
            amount: 200, paymentMethod: 'cash', cashSessionId: session.id,
            userId: cajero, roleSlug: 'cashier',
        });
        await cashSessionsService.closeSession(session.id, cajero, 'cashier', 300);

        await invoicesService.voidPayment(payment.id, {
            reason: 'error de captura', userId: 'admin-user', roleSlug: 'admin',
        });
        expect((await movementsOf(session.id)).filter((m) => m.type === 'deposit')).toHaveLength(0);
    });

    it('reintentar con la misma llave no duplica el abono ni el retiro', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 500);
        const s = await supplier();
        const created = await invoice(s.id, 400);
        const key = unique('llave');
        const again = () => runIdempotentSupplierPayment({
            userId: cajero,
            invoiceId: created.id,
            key,
            run: () => invoicesService.registerPayment(created.id, {
                amount: 100, paymentMethod: 'cash', cashSessionId: session.id,
                userId: cajero, roleSlug: 'cashier',
            }),
        });
        const first = await again();
        const second = await again();
        expect(second.payment.id).toBe(first.payment.id);
        expect(await paidTotal(created.id)).toBe(100);
        expect(await movementsOf(session.id)).toHaveLength(1);
    });
});

describe('SPEC 72 · factura pagada al capturarla', () => {
    it('en efectivo nace con paidTotal = total y un retiro en el turno', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const s = await supplier();

        const { invoice: created, payment } = await invoicesService.createInvoiceWithPayment({
            supplierId: s.id,
            invoiceNumber: unique('FAC'),
            invoiceDate: isoDay(-3),
            totalAmount: 450,
            hasInvoice: false,
            userId: cajero,
            roleSlug: 'cashier',
            payment: { paymentMethod: 'cash', cashSessionId: session.id },
        });

        expect(created.paidTotal).toBe(450);
        expect(created.balance).toBe(0);
        expect(created.paymentStatus).toBe('paid');
        expect(payment?.cashSessionId).toBe(session.id);
        // Con turno, el efectivo sale hoy.
        expect(payment?.paidAt.toDate().toISOString().slice(0, 10)).toBe(isoDay(0));
        const [movement] = await movementsOf(session.id);
        expect(movement).toMatchObject({ type: 'withdrawal', amount: 450 });
        expect((await db().collection('invoices').doc(created.id).get()).get('outstanding'))
            .toBe(false);
    });

    it('sin turno se fecha en su fecha de factura', async () => {
        const s = await supplier();
        const { payment } = await invoicesService.createInvoiceWithPayment({
            supplierId: s.id,
            invoiceNumber: unique('FAC'),
            invoiceDate: isoDay(-10),
            totalAmount: 90,
            hasInvoice: false,
            userId: 'admin-user',
            roleSlug: 'admin',
            payment: { paymentMethod: 'card' },
        });
        expect(payment?.paidAt.toDate().toISOString().slice(0, 10)).toBe(isoDay(-10));
    });

    it('si falla el abono la factura no se crea', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 0);
        await cashSessionsService.closeSession(session.id, cajero, 'cashier', 0);
        const s = await supplier();
        const invoiceNumber = unique('FAC');

        await expect(invoicesService.createInvoiceWithPayment({
            supplierId: s.id,
            invoiceNumber,
            invoiceDate: isoDay(-1),
            totalAmount: 90,
            hasInvoice: false,
            userId: cajero,
            roleSlug: 'cashier',
            payment: { paymentMethod: 'cash', cashSessionId: session.id },
        })).rejects.toMatchObject({ statusCode: 409 });

        const found = await db().collection('invoices')
            .where('invoiceNumber', '==', invoiceNumber).get();
        expect(found.empty).toBe(true);
    });

    it('el folio duplicado se rechaza antes de cualquier abono', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 0);
        const s = await supplier();
        const existing = await invoice(s.id, 80);

        await expect(invoicesService.createInvoiceWithPayment({
            supplierId: s.id,
            invoiceNumber: existing.invoiceNumber,
            invoiceDate: isoDay(-1),
            totalAmount: 80,
            hasInvoice: false,
            userId: cajero,
            roleSlug: 'cashier',
            payment: { paymentMethod: 'cash', cashSessionId: session.id },
        })).rejects.toMatchObject({ statusCode: 409 });
        expect(await movementsOf(session.id)).toHaveLength(0);
    });
});

describe('SPEC 72 · abono sin conexión que excede el saldo', () => {
    it('queda no conciliado: no suma a paidTotal, sí escribe el retiro', async () => {
        sendAlert.mockClear();
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const s = await supplier();
        const created = await invoice(s.id, 200);
        const other = await invoice(s.id, 500);

        // Otra caja ya la pagó.
        await invoicesService.registerPayment(created.id, {
            amount: 200, paymentMethod: 'card', userId: 'admin-user', roleSlug: 'admin',
        });

        const { payment } = await invoicesService.registerPayment(created.id, {
            amount: 200,
            paymentMethod: 'cash',
            cashSessionId: session.id,
            offline: true,
            userId: cajero,
            roleSlug: 'cashier',
        });

        expect(payment.status).toBe('unreconciled');
        expect(await paidTotal(created.id)).toBe(200);
        expect(await movementsOf(session.id)).toHaveLength(1);
        expect(sendAlert).toHaveBeenCalledTimes(1);
        const pending = await invoicesService.listUnreconciledPayments();
        expect(pending.map((p) => p.id)).toContain(payment.id);

        // Un no conciliado no se cancela: se resuelve.
        await expect(invoicesService.voidPayment(payment.id, {
            reason: 'x', userId: 'admin-user', roleSlug: 'admin',
        })).rejects.toMatchObject({ statusCode: 400 });

        const resolved = await invoicesService.resolveUnreconciledPayment(payment.id, {
            action: 'apply',
            invoiceId: other.id,
            reason: 'se pagó la otra factura',
            userId: 'admin-user',
            roleSlug: 'admin',
        });
        expect(resolved.payment.status).toBe('applied');
        expect(resolved.invoice?.paidTotal).toBe(200);
        expect(await paidTotal(other.id)).toBe(200);
        expect((await invoicesService.listUnreconciledPayments()).map((p) => p.id))
            .not.toContain(payment.id);

        await expect(invoicesService.resolveUnreconciledPayment(payment.id, {
            action: 'discard', reason: 'segunda vez', userId: 'admin-user', roleSlug: 'admin',
        })).rejects.toMatchObject({ statusCode: 409 });
    });

    it('descartar lo cierra sin tocar ninguna factura', async () => {
        const s = await supplier();
        const created = await invoice(s.id, 50);
        await invoicesService.registerPayment(created.id, {
            amount: 50, paymentMethod: 'card', userId: 'admin-user', roleSlug: 'admin',
        });
        const { payment } = await invoicesService.registerPayment(created.id, {
            amount: 50, paymentMethod: 'card', offline: true,
            userId: 'admin-user', roleSlug: 'admin',
        });
        const resolved = await invoicesService.resolveUnreconciledPayment(payment.id, {
            action: 'discard', reason: 'el proveedor lo devolvió',
            userId: 'admin-user', roleSlug: 'admin',
        });
        expect(resolved.payment.status).toBe('discarded');
        expect(await paidTotal(created.id)).toBe(50);
    });
});

describe('SPEC 72 · gasto supplier', () => {
    it('un POS nuevo lo recibe rechazado; uno viejo se acepta con review', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 500);
        const base = {
            type: 'expense' as const,
            amount: 40,
            reason: 'Pago a proveedor',
            category: 'supplier' as const,
            description: 'Factura',
        };

        await expect(cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            ...base, appVersion: '1.2.0',
        })).rejects.toMatchObject({
            statusCode: 400,
            message: 'Para pagar a un proveedor usa Pagar a proveedor',
        });

        const legacy = await cashSessionsService.addMovement(session.id, cajero, 'cashier', base);
        expect(legacy.review).toBe(true);
        const old = await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            ...base, appVersion: '1.1.0',
        });
        expect(old.review).toBe(true);
        const unreadable = await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            ...base, appVersion: 'vE1.3.0',
        });
        expect(unreadable.review).toBe(true);

        const audits = await db().collection('auditLogs')
            .where('action', '==', 'cash.supplier_expense_legacy').get();
        expect(audits.size).toBe(3);
    });

    it('un gasto no se puede corregir a categoría supplier', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 500);
        const gasto = await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'expense', amount: 30, reason: 'Papelería', category: 'other',
            description: 'Hojas', appVersion: '1.2.0',
        });
        await expect(cashSessionsService.updateExpense(gasto.id, cajero, 'cashier', {
            category: 'supplier',
        })).rejects.toMatchObject({
            statusCode: 400,
            message: 'Para pagar a un proveedor usa Pagar a proveedor',
        });
    });
});


const user = (uid: string, slug: string, permissions: RolePermission[]): AuthUser => ({
    uid,
    email: `${uid}@test.local`,
    displayName: uid,
    roleId: slug,
    role: { id: slug, name: slug, slug } as AuthUser['role'],
    permissions,
});

describe('SPEC 72 · controlador', () => {
    const controller = new InvoicesController();

    it('un cajero no regulariza en lote ni resuelve no conciliados', async () => {
        const s = await supplier();
        const created = await invoice(s.id, 80);
        const cajero = user(unique('cajero'), 'cashier', [{ area: 'invoices', level: 'write' }]);

        await expect(controller.bulkPayments({
            paymentMethod: 'cash',
            items: [{ invoiceId: created.id, idempotencyKey: unique('lote') }],
        }, cajero)).rejects.toMatchObject({ statusCode: 403 });
        expect((await invoicesService.getInvoice(created.id)).balance).toBe(80);

        await expect(invoicesService.resolveUnreconciledPayment('cualquiera', {
            action: 'discard', reason: 'cierro mi propio faltante',
            userId: cajero.uid, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 403 });
    });

    it('marcar 10 facturas en lote las salda en su fecha; reintentar no cambia nada', async () => {
        const s = await supplier();
        const admin = user(unique('admin'), 'admin', []);
        const invoices = await Promise.all(
            Array.from({ length: 10 }, (_, index) =>
                invoice(s.id, 100 + index, isoDay(-20 - index))),
        );
        const body = {
            paymentMethod: 'cash' as const,
            items: invoices.map((created) => ({
                invoiceId: created.id,
                idempotencyKey: unique('lote'),
            })),
        };

        const first = await controller.bulkPayments(body, admin);
        expect(first.data.every((result) => result.ok)).toBe(true);
        for (const created of invoices) {
            const fresh = await invoicesService.getInvoice(created.id);
            expect(fresh.balance).toBe(0);
            const [payment] = await invoicesService.listPayments(created.id);
            expect(payment.cashSessionId).toBeNull();
            // Mediodía UTC: en México sigue siendo el día de la factura.
            expect(payment.paidAt.toDate().toISOString()).toBe(
                `${created.invoiceDate.toDate().toISOString().slice(0, 10)}T12:00:00.000Z`,
            );
        }

        const again = await controller.bulkPayments(body, admin);
        expect(again.data.map((r) => r.ok && r.paymentId))
            .toEqual(first.data.map((r) => r.ok && r.paymentId));
        const payments = await db().collection('supplierPayments')
            .where('supplierId', '==', s.id).get();
        expect(payments.size).toBe(10);
    }, 60_000);

    it('agotado el presupuesto las facturas responden diferidas sin consumir llave',
        async () => {
            const s = await supplier();
            const admin = user(unique('admin'), 'admin', []);
            const created = await invoice(s.id, 90);
            const body = {
                paymentMethod: 'cash' as const,
                items: [{ invoiceId: created.id, idempotencyKey: unique('lote') }],
            };
            const local = new InvoicesController();
            local.bulkBudgetMs = 0;
            const deferred = await local.bulkPayments(body, admin);
            expect(deferred.data).toEqual([{
                invoiceId: created.id, ok: false, error: 'Diferida: reintenta', deferred: true,
            }]);
            expect(await paidTotal(created.id)).toBe(0);

            const retried = await controller.bulkPayments(body, admin);
            expect(retried.data[0].ok).toBe(true);
            expect(await paidTotal(created.id)).toBe(90);
        });

    it('el lote no abona en el último día de un periodo cerrado', async () => {
        const s = await supplier();
        const admin = user(unique('admin'), 'admin', []);
        const created = await invoice(s.id, 70, '2026-10-31');
        await accountingCore.closePeriod('2026-10-31', 'admin-user', 'admin');
        try {
            const result = await controller.bulkPayments({
                paymentMethod: 'card',
                items: [{ invoiceId: created.id, idempotencyKey: unique('lote') }],
            }, admin);
            expect(result.data[0].ok).toBe(false);
            expect(await paidTotal(created.id)).toBe(0);
        } finally {
            await accountingCore.closePeriod(null, 'admin-user', 'admin');
        }
    });

    it('el lote reporta la factura que falla y aplica las demás', async () => {
        const s = await supplier();
        const admin = user(unique('admin'), 'admin', []);
        const good = await invoice(s.id, 100);
        const paid = await invoice(s.id, 100);
        await invoicesService.registerPayment(paid.id, {
            amount: 100, paymentMethod: 'card', userId: admin.uid, roleSlug: 'admin',
        });

        const result = await controller.bulkPayments({
            paymentMethod: 'card',
            items: [
                { invoiceId: paid.id, idempotencyKey: unique('lote') },
                { invoiceId: good.id, idempotencyKey: unique('lote') },
            ],
        }, admin);
        expect(result.data.map((r) => r.ok)).toEqual([false, true]);
        expect(await paidTotal(good.id)).toBe(100);
    });

    it('pos:write + invoices:read paga del cajón o con tarjeta en turno', async () => {
        const s = await supplier();
        const created = await invoice(s.id, 300);
        const cajero = user(unique('cajero'), 'custom', [
            { area: 'pos', level: 'write' },
            { area: 'invoices', level: 'read' },
        ]);

        // Sin turno no puede pagar con tarjeta ni sin cajón.
        await expect(controller.addPayment(
            { id: created.id }, { amount: 50, paymentMethod: 'card' }, cajero,
        )).rejects.toMatchObject({ statusCode: 403 });

        const session = await cashSessionsService.openSession(cajero.uid, 500);
        await controller.addPayment(
            { id: created.id },
            { amount: 100, paymentMethod: 'cash', cashSessionId: session.id },
            cajero,
        );
        await controller.addPayment(
            { id: created.id }, { amount: 50, paymentMethod: 'card' }, cajero,
        );
        // Transferencia sigue siendo de quien tiene `invoices:write`.
        await expect(controller.addPayment(
            { id: created.id }, { amount: 50, paymentMethod: 'transfer' }, cajero,
        )).rejects.toMatchObject({ statusCode: 403 });
        expect(await paidTotal(created.id)).toBe(150);

        const sinLectura = user(unique('sin'), 'custom', [{ area: 'pos', level: 'write' }]);
        await expect(controller.addPayment(
            { id: created.id }, { amount: 10, paymentMethod: 'card' }, sinLectura,
        )).rejects.toMatchObject({ statusCode: 403 });
    });
});

describe('SPEC 72 · balance', () => {
    afterAll(() => accountingRepo.saveSettings({ startDate: null, closedThrough: null }, 'test'));

    it('el retiro ligado al abono no saca el efectivo dos veces', async () => {
        await accountingCore.updateSettings(
            { startDate: isoDay(-30), openingBalances: { cash: 5000, bank: 0 } },
            'admin-user',
            'admin',
        );
        const before = (await accountingService.getBalanceSheet()).assets.cash;

        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 0);
        const s = await supplier();
        const created = await invoice(s.id, 300);
        await invoicesService.registerPayment(created.id, {
            amount: 300, paymentMethod: 'cash', cashSessionId: session.id,
            userId: cajero, roleSlug: 'cashier',
        });

        const after = (await accountingService.getBalanceSheet()).assets.cash;
        expect(Math.round((before - after) * 100) / 100).toBe(300);
    });
});
