import * as accountingCore from '../src/services/accounting-core.service';
import * as accountingService from '../src/services/accounting.service';
import * as analyticsService from '../src/services/analytics.service';
import * as batchesRepo from '../src/repositories/batches.repository';
import * as cashSessionsRepo from '../src/repositories/cash-sessions.repository';
import * as categoriesRepo from '../src/repositories/categories.repository';
import * as mercadoPagoService from '../src/services/mercado-pago.service';
import * as productsRepo from '../src/repositories/products.repository';
import * as returnsService from '../src/services/sale-returns.service';
import * as salesRepo from '../src/repositories/sales.repository';
import * as salesReports from '../src/services/sales-reports.service';
import * as salesService from '../src/services/sales.service';
import { utilidad } from '../src/services/report-export/definitions/financial';
import { sumColumn } from '../src/services/report-export/report-definition';
import { toTimestamp } from '../src/utils/firestore';
import { APP_TIME_ZONE, getZonedYmd } from '../src/utils/timezone';

/**
 * SPEC 74 de punta a punta: la comisión de tarjeta en el estado de resultados, el
 * reporte de utilidad y el correo diario, y la comisión real de un cobro Point.
 */

jest.mock('../src/services/mercado-pago.service', () => ({
    getOrder: jest.fn(),
    getPaymentFees: jest.fn(),
    refundOrder: jest.fn(),
}));

const getOrderMock = mercadoPagoService.getOrder as jest.MockedFunction<
    typeof mercadoPagoService.getOrder
>;
const getPaymentFeesMock = mercadoPagoService.getPaymentFees as jest.MockedFunction<
    typeof mercadoPagoService.getPaymentFees
>;
const refundOrderMock = mercadoPagoService.refundOrder as jest.MockedFunction<
    typeof mercadoPagoService.refundOrder
>;

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 10)}`;

const createStockedProduct = async (salePrice: number, quantity = 20) => {
    const category = await categoriesRepo.createCategory({ name: unique('Cat'), isActive: true });
    const product = await productsRepo.createProduct({
        name: unique('Producto'),
        sku: unique('SKU'),
        categoryId: category.id,
        unit: 'unidad',
        salePrice,
        minStock: 0,
        totalStock: 0,
        hasIva: false,
        hasIvaZero: true,
        hasIeps: false,
        isActive: true,
        requiresPrescription: false,
        suppliers: [],
    });
    await batchesRepo.createBatch({
        productId: product.id,
        lotNumber: unique('LOTE'),
        expiryDate: toTimestamp('2027-06-01'),
        quantity,
        costPrice: 10,
    });
    await productsRepo.updateProduct(product.id, { totalStock: quantity });
    return product;
};

const openSession = () =>
    cashSessionsRepo.createCashSession({
        openedBy: 'test-cashier',
        openingAmount: 0,
        expectedCashAmount: null,
        countedCashAmount: null,
        cashDifference: null,
        closedBy: null,
        closedAt: null,
    });

const sell = (input: {
    productId: string;
    sessionId: string;
    quantity?: number;
    paymentMethod: 'card' | 'cash' | 'mixed';
    cardAmount?: number;
    amountReceived?: number;
    cardPaymentReference?: string;
}) => salesService.createSale({
    items: [{ productId: input.productId, quantity: input.quantity ?? 1 }],
    paymentMethod: input.paymentMethod,
    cashSessionId: input.sessionId,
    cashierId: 'test-cashier',
    ...(input.cardAmount !== undefined ? { cardAmount: input.cardAmount } : {}),
    ...(input.amountReceived !== undefined ? { amountReceived: input.amountReceived } : {}),
    ...(input.cardPaymentReference ? { cardPaymentReference: input.cardPaymentReference } : {}),
});

const today = () => getZonedYmd(Date.now(), APP_TIME_ZONE);
/** Ventana desde el inicio de la prueba: las ventas de otras pruebas del archivo no entran. */
let since = new Date();
beforeEach(() => {
    since = new Date();
});
const window = () => ({
    from: since.toISOString(),
    to: new Date(Date.now() + 60 * 1000).toISOString(),
});

describe('SPEC 74 - comisión de tarjeta en los reportes', () => {
    it('sin tasa configurada la comisión es 0 y el estado de resultados avisa', async () => {
        const product = await createStockedProduct(100);
        const session = await openSession();
        const sale = await sell({
            productId: product.id, sessionId: session.id, paymentMethod: 'card',
        });

        const statement = await accountingService.getIncomeStatement(window());

        expect(statement.operatingExpenses.cardFees).toEqual({
            base: 0, iva: 0, estimated: 0, actual: 0,
        });
        expect(statement.reliability.warnings[0])
            .toMatch(/^Configura la comisión de tu terminal/);
        // Anulada para que no cuente en el correo del día de la prueba siguiente.
        await salesService.voidSale(sale.id, 'admin-user', 'admin');
    });

    it('con 3.5 % + IVA: tarjeta, mixta, anulada y devolución, igual en los tres reportes',
        async () => {
            const settings = await accountingCore.updateSettings({
                cardFees: { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-09-18' },
            }, 'admin-user', 'admin');
            expect(settings.cardFees?.history).toHaveLength(1);

            const product = await createStockedProduct(100);
            const session = await openSession();
            const card = await sell({
                productId: product.id, sessionId: session.id, paymentMethod: 'card',
            });
            // Mixta de $100 con $40 en tarjeta: comisión sobre $40.
            await sell({
                productId: product.id,
                sessionId: session.id,
                paymentMethod: 'mixed',
                cardAmount: 40,
                amountReceived: 60,
            });
            const voided = await sell({
                productId: product.id, sessionId: session.id, paymentMethod: 'card',
            });
            await salesService.voidSale(voided.id, 'admin-user', 'admin');
            // La devolución con tarjeta no devuelve la comisión.
            await returnsService.createSaleReturn({
                saleId: card.id,
                items: [{ productId: product.id, quantity: 1 }],
                reason: 'Cliente cambió de opinión',
                cashSessionId: session.id,
                userId: 'admin-user',
                roleSlug: 'admin',
            });

            // 3.50 + 1.40 = 4.90 de comisión; IVA 0.56 + 0.22 = 0.78.
            const expected = { base: 4.9, iva: 0.78, estimated: 4.9, actual: 0 };

            const statement = await accountingService.getIncomeStatement(window());
            expect(statement.operatingExpenses.cardFees).toEqual(expected);
            const { commissions, depreciation, expensesTotal, total } =
                statement.operatingExpenses;
            expect(total).toBeCloseTo(commissions + depreciation + expensesTotal + 4.9, 2);
            expect(statement.reliability.warnings[0])
                .toMatch(/^Comisión estimada con tasa configurada/);

            const profit = await analyticsService.getProfitReport({ ...window(), limit: 100 });
            expect(profit.cardFees).toEqual(expected);

            const report = await utilidad.load({
                query: window(),
                now: new Date(),
                roleSlug: 'admin',
            });
            expect(sumColumn(report.rows, 'cardFee')).toBeCloseTo(4.9, 2);

            const daily = await salesReports.buildDailyReport(today());
            expect(daily.cardFees).toMatchObject({ base: 4.9, iva: 0.78, total: 5.68 });
            // 100 + 100 vendidos − 100 devueltos − 5.68 de comisión con IVA.
            expect(daily.netResult).toBeCloseTo(
                daily.totals.totalAmount - daily.refundTotal - daily.expenses.total - 5.68,
                2,
            );
        });

    it('una tasa nueva guarda historial y no reescribe la anterior', async () => {
        await accountingCore.updateSettings({
            cardFees: { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-09-18' },
        }, 'admin-user', 'admin');
        const settings = await accountingCore.updateSettings({
            cardFees: { rate: 4, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2099-01-01' },
        }, 'admin-user', 'admin');

        expect(settings.cardFees?.rate).toBe(4);
        expect(settings.cardFees?.history.map((entry) => entry.rate).slice(-2)).toEqual([3.5, 4]);

        const product = await createStockedProduct(100);
        const session = await openSession();
        await sell({ productId: product.id, sessionId: session.id, paymentMethod: 'card' });
        const statement = await accountingService.getIncomeStatement(window());
        // La venta de hoy sigue con 3.5 %: la de 4 % aplica hasta 2099.
        expect(statement.operatingExpenses.cardFees.base).toBe(3.5);
    });

    it('una tasa no puede empezar dentro de un periodo cerrado', async () => {
        await accountingCore.closePeriod('2026-10-31', 'admin-user', 'admin');
        try {
            await expect(accountingCore.updateSettings({
                cardFees: { rate: 4, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-10-31' },
            }, 'admin-user', 'admin')).rejects.toMatchObject({ statusCode: 400 });
            const settings = await accountingCore.updateSettings({
                // 3.5 %, la misma tasa de los demás casos: el historial se acumula.
                cardFees: { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-11-01' },
            }, 'admin-user', 'admin');
            expect(settings.cardFees?.history.slice(-1)[0].closedThroughAtSave)
                .toBe('2026-10-31');
        } finally {
            await accountingCore.closePeriod(null, 'admin-user', 'admin');
        }
    });

    it('un cobro Point guarda `fee` y `netReceived` y su comisión no sale de la tasa',
        async () => {
            await accountingCore.updateSettings({
                cardFees: { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-09-18' },
            }, 'admin-user', 'admin');
            const product = await createStockedProduct(100);
            const session = await openSession();
            const order = {
                id: unique('ORD'),
                status: 'processed' as const,
                statusDetail: null,
                terminalId: 'TERM-1',
                amount: '100.00',
                externalReference: 'ref-1',
                paymentId: 'PAY01-1',
                paymentReferenceId: '123456789',
            };
            getOrderMock.mockResolvedValue(order);
            getPaymentFeesMock.mockResolvedValue({ fee: 2.32, netReceived: 97.68 });

            const sale = await sell({
                productId: product.id,
                sessionId: session.id,
                paymentMethod: 'card',
                cardPaymentReference: order.id,
            });

            expect(getPaymentFeesMock).toHaveBeenCalledWith('123456789');
            const stored = await salesRepo.getSaleById(sale.id);
            expect(stored?.pointPayment).toMatchObject({ fee: 2.32, netReceived: 97.68 });

            const statement = await accountingService.getIncomeStatement(window());
            // 2.32 con IVA = 2.00 de comisión + 0.32 de IVA.
            expect(statement.operatingExpenses.cardFees).toEqual({
                base: 2, iva: 0.32, estimated: 0, actual: 2,
            });
            expect(statement.reliability.warnings.join(' ')).not.toMatch(/Comisión estimada/);
        });

    it('si Mercado Pago no responde, la venta se registra y usa la tasa', async () => {
        await accountingCore.updateSettings({
            cardFees: { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-09-18' },
        }, 'admin-user', 'admin');
        const product = await createStockedProduct(100);
        const session = await openSession();
        const order = {
            id: unique('ORD'),
            status: 'processed' as const,
            statusDetail: null,
            terminalId: 'TERM-1',
            amount: '100.00',
            externalReference: 'ref-2',
            paymentId: 'PAY01-2',
        };
        getOrderMock.mockResolvedValue(order);
        getPaymentFeesMock.mockRejectedValue(new Error('caída'));
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);

        const sale = await sell({
            productId: product.id,
            sessionId: session.id,
            paymentMethod: 'card',
            cardPaymentReference: order.id,
        });

        expect(sale.pointPayment).toMatchObject({ fee: null, netReceived: null });
        const statement = await accountingService.getIncomeStatement(window());
        expect(statement.operatingExpenses.cardFees.estimated).toBe(3.5);
    });
});

afterAll(() => {
    refundOrderMock.mockReset();
});
