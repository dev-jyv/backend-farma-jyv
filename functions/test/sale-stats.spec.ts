import { emptyDay } from '../src/repositories/daily-stats.repository';
import { summarizePaymentTotals } from '../src/services/payment-totals.service';
import { saleStatsBreakdown } from '../src/utils/sale-stats';

/**
 * Desglose de una venta para `dailyStats` (rama × forma de pago, unidades) y la
 * suma de la pestaña "Totales de venta". Puro: no toca el emulador.
 */

const product = (quantity: number) => ({ kind: 'product' as const, quantity });
const service = (quantity: number) => ({ kind: 'service' as const, quantity });

describe('saleStatsBreakdown', () => {
    it('efectivo solo farmacia: todo a farmacia en efectivo', () => {
        expect(saleStatsBreakdown({
            total: 116,
            paymentMethod: 'cash',
            cashAmount: 116,
            cardAmount: null,
            pharmacyTotal: 116,
            servicesTotal: 0,
            pharmacyCashAmount: 116,
            servicesCashAmount: 0,
            items: [product(2)],
        })).toEqual({
            pharmacyCents: 11600,
            servicesCents: 0,
            pharmacyCashCents: 11600,
            servicesCashCents: 0,
            pharmacyCardCents: 0,
            servicesCardCents: 0,
            productUnits: 2,
            serviceUnits: 0,
        });
    });

    it('tarjeta con servicio: la tarjeta se reparte por rama', () => {
        expect(saleStatsBreakdown({
            total: 366,
            paymentMethod: 'card',
            cashAmount: null,
            cardAmount: 366,
            pharmacyTotal: 116,
            servicesTotal: 250,
            pharmacyCashAmount: 0,
            servicesCashAmount: 0,
            items: [product(1), service(1)],
        })).toMatchObject({
            pharmacyCardCents: 11600,
            servicesCardCents: 25000,
            pharmacyCashCents: 0,
            servicesCashCents: 0,
            productUnits: 1,
            serviceUnits: 1,
        });
    });

    it('mixto: el efectivo cubre primero los servicios y la tarjeta el resto', () => {
        // 250 de servicio + 150 de farmacia; 300 en efectivo y 100 con tarjeta.
        expect(saleStatsBreakdown({
            total: 400,
            paymentMethod: 'mixed',
            cashAmount: 300,
            cardAmount: 100,
            pharmacyTotal: 150,
            servicesTotal: 250,
            pharmacyCashAmount: 50,
            servicesCashAmount: 250,
            items: [product(3), service(1)],
        })).toMatchObject({
            servicesCashCents: 25000,
            pharmacyCashCents: 5000,
            servicesCardCents: 0,
            pharmacyCardCents: 10000,
        });
    });

    it('mixto con poco efectivo: la tarjeta completa el servicio', () => {
        expect(saleStatsBreakdown({
            total: 400,
            paymentMethod: 'mixed',
            cashAmount: 100,
            cardAmount: 300,
            pharmacyTotal: 150,
            servicesTotal: 250,
            pharmacyCashAmount: 0,
            servicesCashAmount: 100,
        })).toMatchObject({
            servicesCashCents: 10000,
            pharmacyCashCents: 0,
            servicesCardCents: 15000,
            pharmacyCardCents: 15000,
        });
    });

    it('venta histórica sin campos denormalizados: 100 % farmacia por su forma de pago', () => {
        expect(saleStatsBreakdown({
            total: 80,
            paymentMethod: 'card',
            items: [{ quantity: 4 }],
        })).toMatchObject({
            pharmacyCents: 8000,
            servicesCents: 0,
            pharmacyCardCents: 8000,
            pharmacyCashCents: 0,
            productUnits: 4,
        });
        expect(saleStatsBreakdown({ total: 80, paymentMethod: 'cash' })).toMatchObject({
            pharmacyCashCents: 8000,
            pharmacyCardCents: 0,
        });
    });

    it('transferencia: no suma a efectivo ni a tarjeta', () => {
        expect(saleStatsBreakdown({
            total: 80,
            paymentMethod: 'transfer',
            cashAmount: null,
            cardAmount: null,
            pharmacyTotal: 80,
            servicesTotal: 0,
            pharmacyCashAmount: 0,
            servicesCashAmount: 0,
        })).toMatchObject({
            pharmacyCents: 8000,
            pharmacyCashCents: 0,
            pharmacyCardCents: 0,
        });
    });
});

describe('summarizePaymentTotals', () => {
    it('suma los días por rama, totaliza y deja la transferencia como diferencia', () => {
        const a = {
            ...emptyDay('2031-05-02'),
            salesTotalCents: 50000,
            salesCount: 3,
            pharmacyCents: 30000,
            servicesCents: 20000,
            pharmacyCashCents: 10000,
            servicesCashCents: 20000,
            pharmacyCardCents: 15000,
            productUnits: 7,
            serviceUnits: 2,
        };
        const b = {
            ...emptyDay('2031-05-01'),
            salesTotalCents: 1000,
            salesCount: 1,
            pharmacyCents: 1000,
            pharmacyCardCents: 1000,
            productUnits: 1,
        };
        const empty = { ...emptyDay('2031-04-30') };

        const report = summarizePaymentTotals([a, b, empty], { from: null, to: '2031-05-31' });

        expect(report).toEqual({
            from: null,
            to: '2031-05-31',
            firstSaleDay: '2031-05-01',
            salesCount: 4,
            pharmacy: { total: 310, cash: 100, card: 160, other: 50, units: 8 },
            services: { total: 200, cash: 200, card: 0, other: 0, units: 2 },
            totals: { total: 510, cash: 300, card: 160, other: 50 },
        });
    });

    it('sin días con ventas: todo en cero y sin primer día', () => {
        const report = summarizePaymentTotals([], { from: '2031-01-01', to: '2031-01-31' });
        expect(report.firstSaleDay).toBeNull();
        expect(report.totals).toEqual({ total: 0, cash: 0, card: 0, other: 0 });
    });
});
