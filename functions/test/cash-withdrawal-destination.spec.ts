/**
 * SPEC 73: retiros de caja con destino (socio, banco, otro), su cancelación y la
 * regularización del cajón.
 */

jest.mock('../src/utils/storage', () => ({
    getFileMetadata: jest.fn(async () => ({ fileName: 'f.pdf', mimeType: 'application/pdf' })),
    getFileUrl: jest.fn(async () => 'https://signed.example/f.pdf'),
}));

import * as cashSessionsService from '../src/services/cash-sessions.service';
import { cancelCashMovement } from '../src/services/cash-destinations.service';
import {
    NO_SUPPLIER_PAYMENTS_WARNING,
    previewCashRegularization,
    regularizeCash,
} from '../src/services/cash-regularization.service';
import * as invoicesService from '../src/services/invoices.service';
import * as accountingService from '../src/services/accounting.service';
import * as bankService from '../src/services/bank.service';
import * as accountingRepo from '../src/repositories/accounting.repository';
import * as bankRepo from '../src/repositories/bank.repository';
import * as suppliersRepo from '../src/repositories/suppliers.repository';
import { db } from '../src/utils/firestore';

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 10)}`;
const NEW_POS = '1.2.0';
const admin = { userId: 'admin-user', roleSlug: 'admin' };

const setOwner = (ownerName: string | null) =>
    accountingRepo.saveSettings({ ownerName }, 'admin-user');

const equityFor = async (cashMovementId: string) =>
    (await db().collection('equityMovements').where('cashMovementId', '==', cashMovementId).get())
        .docs.map((doc) => ({ id: doc.id, ...doc.data() }));

const expectedOf = async (sessionId: string) => {
    const { expectedCashAmount, expectedServicesCashAmount } =
        await cashSessionsService.getSessionSummary(sessionId, 'admin-user', 'admin');
    return Math.round((expectedCashAmount + expectedServicesCashAmount) * 100) / 100;
};

const wipe = async (collection: string) => {
    const snapshot = await db().collection(collection).get();
    await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
};

/** Cada caso arranca con la caja vacía: la regularización mira todos los turnos. */
beforeEach(async () => {
    await Promise.all([
        'cashSessions', 'cashMovements', 'equityMovements', 'bankAccounts', 'bankMovements',
        'cashRegularizations', 'supplierPayments', 'invoices', 'accountingSettings',
    ].map(wipe));
});

describe('SPEC 73 · destino del retiro', () => {
    it('un POS nuevo sin destino recibe 400; uno viejo queda como other', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);

        await expect(cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'withdrawal', amount: 50, reason: 'Retiro', appVersion: NEW_POS,
        })).rejects.toMatchObject({ statusCode: 400, message: 'Elige el destino del retiro' });

        const legacy = await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'withdrawal', amount: 50, reason: 'Retiro viejo', appVersion: '1.1.0',
        });
        expect(legacy).toMatchObject({
            destination: 'other',
            destinationDefaulted: true,
            description: 'Retiro viejo',
        });
        expect(await expectedOf(session.id)).toBe(950);
    });

    it('el cajero recibe 403 en un retiro owner', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        await setOwner('Dueño');
        await expect(cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'withdrawal', amount: 50, reason: 'Retiro', destination: 'owner',
            appVersion: NEW_POS,
        })).rejects.toMatchObject({ statusCode: 403 });
    });

    it('owner sin socio configurado responde 400', async () => {
        await expect(cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 50, reason: 'Retiro', destination: 'owner',
        })).rejects.toMatchObject({
            statusCode: 400,
            message: 'Configura el nombre del socio en Contabilidad',
        });
    });

    it('owner crea un solo EquityMovement y el balance resta el efectivo una vez', async () => {
        await setOwner('Dueño');
        const before = await accountingService.getBalanceSheet();
        const movement = await cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 700, reason: 'Retiro del dueño', destination: 'owner',
        });
        const equity = await equityFor(movement.id);
        expect(equity).toHaveLength(1);
        expect(equity[0]).toMatchObject({ type: 'withdrawal', amount: 700, partner: 'Dueño' });
        expect(movement.equityMovementId).toBe(equity[0].id);

        const after = await accountingService.getBalanceSheet();
        expect(Math.round((before.assets.cash - after.assets.cash) * 100) / 100).toBe(700);
        expect(Math.round((after.equity.withdrawals - before.equity.withdrawals) * 100) / 100)
            .toBe(700);
    });

    it('owner en un periodo cerrado se rechaza', async () => {
        await setOwner('Dueño');
        await accountingRepo.saveSettings({ closedThrough: new Date('2026-01-31') }, 'admin-user');
        await expect(cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 10, reason: 'Retiro', destination: 'owner',
            occurredAt: '2026-01-15T12:00:00.000Z',
        })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('cualquier movimiento fechado en un periodo cerrado se rechaza', async () => {
        await accountingRepo.saveSettings({ closedThrough: new Date('2026-01-31') }, 'admin-user');
        await expect(cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 10, reason: 'Retiro', destination: 'other',
            occurredAt: '2026-01-15T12:00:00.000Z',
        })).rejects.toMatchObject({ statusCode: 400 });
        await expect(cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'deposit', amount: 10, reason: 'Depósito',
            occurredAt: '2026-01-15T12:00:00.000Z',
        })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('bank sube el saldo de la cuenta y baja el esperado del cajón', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const account = await bankRepo.createAccount({
            name: 'Mercado Pago', bank: 'Mercado Pago', openingBalance: 100,
            openingDate: new Date(Date.now() - 24 * 60 * 60 * 1000), createdBy: 'admin-user',
        });
        await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'withdrawal', amount: 300, reason: 'Depósito', destination: 'bank',
            bankAccountId: account.id, appVersion: NEW_POS,
        });
        expect(await expectedOf(session.id)).toBe(700);
        const [balance] = await bankService.getAccountsWithBalance();
        expect(balance.balance).toBe(400);

        const x = await cashSessionsService.buildXReport(session.id, cajero, 'cashier');
        expect(x.summary.withdrawalsByDestination).toEqual({ owner: 0, bank: 300, other: 0 });
        expect(x.html).toContain('A banco');
    });

    it('bank a una cuenta desactivada desde la cola: se acepta con review', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const account = await bankRepo.createAccount({
            name: 'Vieja', bank: 'Banco', openingBalance: 0, openingDate: new Date(),
            createdBy: 'admin-user',
        });
        await bankRepo.updateAccount(account.id, { isActive: false }, 'admin-user');
        const movement = await cashSessionsService.addMovement(session.id, cajero, 'cashier', {
            type: 'withdrawal', amount: 20, reason: 'Depósito', destination: 'bank',
            bankAccountId: account.id, appVersion: NEW_POS,
        });
        expect(movement.review).toBe(true);
        const audits = await db().collection('auditLogs')
            .where('entityId', '==', movement.id).get();
        expect(audits.docs.map((doc) => doc.get('action'))).toContain('cash.withdrawal_review');

        // El panel no: una cuenta desactivada es un error que se corrige en el momento.
        await expect(cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 20, reason: 'Depósito', destination: 'bank',
            bankAccountId: account.id,
        })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('deposit owner crea su aportación; other no', async () => {
        await setOwner('Dueño');
        const owner = await cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'deposit', amount: 90, reason: 'Aportación', source: 'owner',
        });
        const other = await cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'deposit', amount: 90, reason: 'Cambio', source: 'other',
        });
        expect(await equityFor(owner.id)).toMatchObject([{ type: 'contribution', amount: 90 }]);
        expect(await equityFor(other.id)).toHaveLength(0);
    });
});

describe('SPEC 73 · cancelación', () => {
    it('cancelar un retiro owner escribe el reverso y la contrapartida de capital', async () => {
        await setOwner('Dueño');
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 1000);
        const movement = await cashSessionsService.addMovement(session.id, 'admin-user', 'admin', {
            type: 'withdrawal', amount: 400, reason: 'Retiro', destination: 'owner',
            appVersion: NEW_POS,
        });
        expect(await expectedOf(session.id)).toBe(600);

        await expect(cancelCashMovement(movement.id, 'Error de captura', {
            userId: cajero, roleSlug: 'cashier',
        })).rejects.toMatchObject({ statusCode: 403 });

        const { reversal } = await cancelCashMovement(movement.id, 'Error de captura', admin);
        expect(reversal).toMatchObject({
            type: 'deposit', amount: 400, cashSessionId: session.id,
            reversesMovementId: movement.id, destination: 'owner',
        });
        expect(await expectedOf(session.id)).toBe(1000);

        const counter = await equityFor(reversal.id);
        expect(counter).toMatchObject([{
            type: 'contribution', amount: 400, reversesEquityMovementId: movement.equityMovementId,
        }]);
        const original = await db().collection('equityMovements')
            .doc(movement.equityMovementId!).get();
        expect(original.get('cancelledAt')).toBeTruthy();

        const x = await cashSessionsService.buildXReport(session.id, cajero, 'cashier');
        expect(x.summary.withdrawalsByDestination?.owner).toBe(0);

        await expect(cancelCashMovement(movement.id, 'Otra vez', admin))
            .rejects.toMatchObject({ statusCode: 409 });
    });

    it('cancelar un retiro bank devuelve el dinero de la cuenta', async () => {
        const account = await bankRepo.createAccount({
            name: 'MP', bank: 'MP', openingBalance: 0,
            openingDate: new Date(Date.now() - 60 * 1000), createdBy: 'admin-user',
        });
        const movement = await cashSessionsService.addCashBoxMovement('admin-user', 'admin', {
            type: 'withdrawal', amount: 250, reason: 'Depósito', destination: 'bank',
            bankAccountId: account.id,
        });
        expect((await bankService.getAccountsWithBalance())[0].balance).toBe(250);
        await cancelCashMovement(movement.id, 'Se devolvió', admin);
        expect((await bankService.getAccountsWithBalance())[0].balance).toBe(0);
    });
});

describe('SPEC 73 · regularización', () => {
    const supplierPaymentSinTurno = async (amount: number) => {
        const supplier = await suppliersRepo.createSupplier({
            name: unique('Prov'), isActive: true,
        });
        const invoice = await invoicesService.createInvoice({
            supplierId: supplier.id, invoiceNumber: unique('FAC'),
            invoiceDate: new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10),
            totalAmount: amount, hasInvoice: false, userId: 'admin-user',
        });
        await invoicesService.registerPayment(invoice.id, {
            amount, paymentMethod: 'cash',
            paidAt: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10),
            userId: 'admin-user', roleSlug: 'admin',
        });
    };

    it('con turno abierto deja el esperado en el conteo y los retiros suman la diferencia',
        async () => {
            await setOwner('Dueño');
            const cajero = unique('cajero');
            const session = await cashSessionsService.openSession(cajero, 40065);
            await supplierPaymentSinTurno(500);
            await accountingService.createExpense('admin-user', 'admin', undefined, {
                amount: 100, reason: 'Luz', category: 'electricity', paymentMethod: 'cash',
                occurredAt: new Date(Date.now() - 86400000).toISOString(),
            });
            const cutoffAt = new Date().toISOString();

            const preview = await previewCashRegularization({ countedCash: 1137.5, cutoffAt });
            expect(preview).toMatchObject({
                expected: 40065, difference: 38927.5, supplierPayments: 500, expenses: 100,
                proposedOwner: 38327.5, cashSessionId: session.id, warnings: [],
            });

            await expect(regularizeCash({
                countedCash: 1137.5, cutoffAt, split: { owner: 1, other: 1 },
            }, admin)).rejects.toMatchObject({ statusCode: 400 });

            const result = await regularizeCash({
                countedCash: 1137.5,
                cutoffAt,
                split: { owner: 38000, other: 327.5 },
                bankAccount: {
                    name: 'Mercado Pago', openingBalance: 2428.81, openingDate: '2026-12-05',
                },
            }, admin);

            const total = result.movements.reduce((sum, m) => sum + Math.round(m.amount * 100), 0);
            expect(total / 100).toBe(38927.5);
            expect(result.movements.map((m) => [m.regularizationPart, m.destination, m.amount]))
                .toEqual([
                    ['supplierPayments', 'other', 500],
                    ['expenses', 'other', 100],
                    ['owner', 'owner', 38000],
                    ['other', 'other', 327.5],
                ]);
            expect(result.movements[0].description)
                .toBe('Pagos a proveedor regularizados (SPEC 72)');
            expect(await expectedOf(session.id)).toBe(1137.5);
            expect(await equityFor(result.movements[2].id)).toHaveLength(1);

            const accounts = await bankService.getAccountsWithBalance();
            expect(accounts).toMatchObject([{ name: 'Mercado Pago', balance: 2428.81 }]);

            const audits = await db().collection('auditLogs')
                .where('action', '==', 'cash.regularized').get();
            expect(audits.docs[0].get('metadata')).toMatchObject({
                expected: 40065, countedCash: 1137.5,
            });

            // Una segunda vez pide confirmar.
            await expect(regularizeCash({
                countedCash: 1137.5, cutoffAt: new Date().toISOString(),
                split: { owner: 0, other: 0 },
            }, admin)).rejects.toMatchObject({ statusCode: 409 });
            // Ya cuadra: repetirla confirmando no crea movimientos ni otra cuenta.
            const again = await regularizeCash({
                countedCash: 1137.5, cutoffAt: new Date().toISOString(),
                split: { owner: 0, other: 0 },
                bankAccount: {
                    name: 'mercado pago', openingBalance: 2428.81, openingDate: '2026-12-05',
                },
                confirmRepeat: true,
            }, admin);
            expect(again.movements).toHaveLength(0);
            expect(again.bankAccount).toBeNull();
        });

    it('sin turno abierto el siguiente turno toma el conteo como fondo', async () => {
        const cajero = unique('cajero');
        const previous = await cashSessionsService.openSession(cajero, 5000);
        await cashSessionsService.closeSession(previous.id, cajero, 'cashier', 5000);

        const preview = await previewCashRegularization({
            countedCash: 800, cutoffAt: new Date().toISOString(),
        });
        expect(preview).toMatchObject({ expected: 5000, cashSessionId: null });
        expect(preview.warnings).toContain(NO_SUPPLIER_PAYMENTS_WARNING);

        const result = await regularizeCash({
            countedCash: 800, cutoffAt: new Date().toISOString(),
            split: { owner: 0, other: 4200 },
        }, admin);
        expect(result.movements).toMatchObject([{ cashSessionId: null, amount: 4200 }]);

        // La caja muestra su cierre local (5000) como heredado; el cajero cuenta 790.
        // Lo heredado pasa a ser el conteo regularizado y su diferencia se conserva.
        const next = await cashSessionsService.openSession(cajero, 5000, {
            openingCounted: 790, inheritedFloat: 5000,
        });
        expect(next).toMatchObject({
            openingAmount: 790, openingCounted: 790, inheritedFloat: 800, openingDifference: -10,
        });
        const openingAudit = await db().collection('auditLogs')
            .where('action', '==', 'cash.opening_difference').get();
        expect(openingAudit.docs[0].get('metadata'))
            .toMatchObject({ openingDifference: -10, previousSessionId: null });
        // La diferencia es posterior a la regularización: el último corte no la carga.
        const closed = await db().collection('cashSessions').doc(previous.id).get();
        expect(closed.get('followingOpeningDifference')).toBeUndefined();
        const regularization = await db().collection('cashRegularizations')
            .doc(result.regularization.id).get();
        expect(regularization.get('pendingForNextSession')).toBe(false);
        expect(regularization.get('nextSessionId')).toBe(next.id);

        // Sus retiros no se cancelan: el reverso inflaría el efectivo del balance.
        await expect(cancelCashMovement(result.movements[0].id, 'Error de captura', admin))
            .rejects.toMatchObject({ statusCode: 400 });
    });

    it('repetir sin turno abierto parte del conteo anterior, no del último corte',
        async () => {
            const cajero = unique('cajero');
            const previous = await cashSessionsService.openSession(cajero, 5000);
            await cashSessionsService.closeSession(previous.id, cajero, 'cashier', 5000);
            await regularizeCash({
                countedCash: 800, cutoffAt: new Date().toISOString(),
                split: { owner: 0, other: 4200 },
            }, admin);

            const preview = await previewCashRegularization({
                countedCash: 800, cutoffAt: new Date().toISOString(),
            });
            expect(preview.expected).toBe(800);
            const again = await regularizeCash({
                countedCash: 800, cutoffAt: new Date().toISOString(),
                split: { owner: 0, other: 0 }, confirmRepeat: true,
            }, admin);
            expect(again.movements).toHaveLength(0);
        });

    it('dos regularizaciones simultáneas: solo una se aplica', async () => {
        const cajero = unique('cajero');
        await cashSessionsService.openSession(cajero, 1000);
        const input = {
            countedCash: 900, cutoffAt: new Date().toISOString(),
            split: { owner: 0, other: 100 }, confirmRepeat: true,
        };
        const results = await Promise.allSettled([
            regularizeCash(input, admin), regularizeCash(input, admin),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect((await db().collection('cashRegularizations').get()).size).toBe(1);
    });

    it('una regularización con corte en un periodo cerrado se rechaza', async () => {
        const cajero = unique('cajero');
        await cashSessionsService.openSession(cajero, 100);
        await accountingRepo.saveSettings({ closedThrough: new Date('2026-01-31') }, 'admin-user');
        await expect(regularizeCash({
            countedCash: 100, cutoffAt: '2026-01-15T12:00:00.000Z',
            split: { owner: 0, other: 0 },
        }, admin)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('una caja sin arqueo también consume la regularización y abre con el conteo',
        async () => {
            const cajero = unique('cajero');
            const previous = await cashSessionsService.openSession(cajero, 5000);
            await cashSessionsService.closeSession(previous.id, cajero, 'cashier', 5000);
            const result = await regularizeCash({
                countedCash: 800, cutoffAt: new Date().toISOString(),
                split: { owner: 0, other: 4200 },
            }, admin);

            const next = await cashSessionsService.openSession(cajero, 5000);
            expect(next.openingAmount).toBe(800);
            const regularization = await db().collection('cashRegularizations')
                .doc(result.regularization.id).get();
            expect(regularization.get('nextSessionId')).toBe(next.id);

            // Consumida: el turno siguiente ya no la toma.
            await cashSessionsService.closeSession(next.id, cajero, 'cashier', 800);
            const after = await cashSessionsService.openSession(cajero, 300);
            expect(after.openingAmount).toBe(300);
        });

    it('un conteo mayor que el esperado se registra como sobrante', async () => {
        const cajero = unique('cajero');
        const session = await cashSessionsService.openSession(cajero, 100);
        const result = await regularizeCash({
            countedCash: 150, cutoffAt: new Date().toISOString(), split: { owner: 0, other: 0 },
        }, admin);
        expect(result.movements).toMatchObject([{
            type: 'deposit', amount: 50, source: 'other',
            description: 'Sobrante en regularización',
        }]);
        expect(await expectedOf(session.id)).toBe(150);
    });

    it('solo admin', async () => {
        await expect(regularizeCash({
            countedCash: 1, cutoffAt: new Date().toISOString(), split: { owner: 0, other: 0 },
        }, { userId: 'm', roleSlug: 'manager' })).rejects.toMatchObject({ statusCode: 403 });
    });
});
