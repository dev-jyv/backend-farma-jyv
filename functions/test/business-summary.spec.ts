/**
 * Resumen semanal/mensual con casos cerrados: periodos locales, comparación
 * "mismos días", cobertura de costo y avisos por reglas.
 */

import {
    BusinessSummary,
    SummarySale,
    buildHighlights,
    compareTotals,
    resolvePeriods,
    scopeSummary,
    summarizePeriod,
} from '../src/services/business-summary.service';

const at = (iso: string) => ({ toMillis: () => new Date(iso).getTime() });

const taxes = (base: number) => ({
    base,
    ivaRate: 0.16,
    ivaAmount: base * 0.16,
    iepsRate: 0,
    iepsAmount: 0,
});

const line = (overrides: Record<string, unknown>) => ({
    kind: 'product',
    productId: 'p1',
    productName: 'Paracetamol',
    quantity: 1,
    unitPrice: 116,
    discountAmount: 0,
    subtotal: 116,
    netAmount: 116,
    taxes: taxes(100),
    costAmount: 40,
    batchAllocations: [],
    ...overrides,
});

const sale = (iso: string, items: unknown[], total = 116, extra: Record<string, unknown> = {}) => ({
    createdAt: at(iso),
    voidedAt: null,
    paymentMethod: 'cash',
    total,
    costTotal: 40,
    items,
    taxSummary: { base: total / 1.16, ivaTotal: total - total / 1.16 },
    ...extra,
}) as unknown as SummarySale;

const win = (startYmd: string, endYmd: string, days: number) => ({ startYmd, endYmd, days });

describe('resolvePeriods', () => {
    it('semana completa: lunes a domingo y la anterior de 7 días', () => {
        // Miércoles 7 oct 2026 pertenece a la semana del lunes 5 al domingo 11.
        const result = resolvePeriods('week', '2026-10-07', '2026-10-20');

        expect(result.isPartial).toBe(false);
        expect(result.current).toMatchObject(win('2026-10-05', '2026-10-11', 7));
        expect(result.previous).toMatchObject(win('2026-09-28', '2026-10-04', 7));
    });

    it('semana en curso: compara contra los mismos días de la anterior', () => {
        // Hoy miércoles 14 oct: lunes a miércoles = 3 días.
        const result = resolvePeriods('week', '2026-10-14', '2026-10-14');

        expect(result.isPartial).toBe(true);
        expect(result.current).toMatchObject(win('2026-10-12', '2026-10-14', 3));
        expect(result.previous).toMatchObject(win('2026-10-05', '2026-10-07', 3));
    });

    it('mes en curso: los primeros N días del mes anterior', () => {
        const result = resolvePeriods('month', '2026-10-10', '2026-10-10');

        expect(result.current).toMatchObject(win('2026-10-01', '2026-10-10', 10));
        expect(result.previous).toMatchObject(win('2026-09-01', '2026-09-10', 10));
    });

    it('mes cerrado cruzando año y sin invadir el periodo actual', () => {
        const result = resolvePeriods('month', '2026-01-15', '2026-03-31');

        expect(result.current).toMatchObject(win('2026-01-01', '2026-01-31', 31));
        expect(result.previous).toMatchObject(win('2025-12-01', '2025-12-31', 31));
    });

    it('mes en curso largo contra un mes anterior corto no invade el actual', () => {
        const result = resolvePeriods('month', '2026-03-31', '2026-03-31');

        expect(result.previous).toMatchObject(win('2026-02-01', '2026-02-28', 28));
    });

    it('quincena cerrada 16–fin contra la 1–15 del mismo mes', () => {
        const result = resolvePeriods('fortnight', '2026-10-20', '2026-11-05');

        expect(result.isPartial).toBe(false);
        expect(result.current).toMatchObject(win('2026-10-16', '2026-10-31', 16));
        expect(result.previous).toMatchObject(win('2026-10-01', '2026-10-15', 15));
    });

    it('quincena 1–15 cruzando año contra la 16–31 de diciembre', () => {
        const result = resolvePeriods('fortnight', '2027-01-15', '2027-02-01');

        expect(result.current).toMatchObject(win('2027-01-01', '2027-01-15', 15));
        expect(result.previous).toMatchObject(win('2026-12-16', '2026-12-30', 15));
    });

    it('quincena en curso: mismos días de la anterior, sin invadir la actual', () => {
        const result = resolvePeriods('fortnight', '2026-03-15', '2026-03-15');

        expect(result.isPartial).toBe(true);
        expect(result.current).toMatchObject(win('2026-03-01', '2026-03-15', 15));
        // 16–28 feb tiene 13 días: el recorte se detiene en el 1 de marzo.
        expect(result.previous).toMatchObject(win('2026-02-16', '2026-02-28', 13));
    });

    it('corrige un ancla futura a hoy', () => {
        const result = resolvePeriods('week', '2027-01-01', '2026-10-14');

        expect(result.current.startYmd).toBe('2026-10-12');
    });

    it('los límites de consulta son hora local de la farmacia (UTC-6)', () => {
        const { current } = resolvePeriods('week', '2026-10-07', '2026-10-20');

        expect(current.from).toBe('2026-10-05T06:00:00.000Z');
        expect(current.to).toBe('2026-10-12T05:59:59.999Z');
    });
});

describe('summarizePeriod', () => {
    it('suma tickets, bruto, devoluciones y neto; ignora anuladas', () => {
        const totals = summarizePeriod(
            [
                sale('2026-10-05T18:00:00.000Z', [line({})], 116),
                sale('2026-10-06T18:00:00.000Z', [line({ quantity: 2, subtotal: 232, netAmount: 232,
                    taxes: taxes(200), costAmount: 80 })], 232),
                sale('2026-10-06T19:00:00.000Z', [line({})], 116, {
                    voidedAt: at('2026-10-06T20:00:00.000Z'),
                }),
            ],
            [{ refundTotal: 116, taxSummary: { base: 100 } }],
        );

        expect(totals).toMatchObject({
            tickets: 2, gross: 348, refunds: 116, net: 232, ticketAverage: 174,
        });
        expect(totals.byDay.map((day) => day.date)).toEqual(['2026-10-05', '2026-10-06']);
    });

    it('calcula utilidad y margen solo sobre lo que tiene costo', () => {
        const totals = summarizePeriod(
            [
                sale('2026-10-05T18:00:00.000Z', [
                    line({ productId: 'a', costAmount: 40 }),
                    line({ productId: 'b', productName: 'Sin costo', costAmount: null }),
                ], 232),
            ],
            [],
        );

        // Base total 200; con costo 100 → utilidad 60 (60 %), cobertura 50 %.
        expect(totals.merchandise).toMatchObject({
            base: 200,
            cost: 40,
            profit: 60,
            marginRate: 60,
            costCoverage: 50,
            ticketsWithoutCost: 1,
            uncostedBase: 100,
        });
        expect(totals.uncostedProducts.map((item) => item.productId)).toEqual(['b']);
    });

    it('sin ninguna partida con costo no inventa un margen', () => {
        const totals = summarizePeriod(
            [sale('2026-10-05T18:00:00.000Z', [line({ costAmount: null })])],
            [],
        );

        expect(totals.merchandise.marginRate).toBeNull();
        expect(totals.merchandise.costCoverage).toBe(0);
    });

    it('ordena los productos por importe y calcula su participación', () => {
        const totals = summarizePeriod(
            [sale('2026-10-05T18:00:00.000Z', [
                line({ productId: 'a', productName: 'A', netAmount: 300, subtotal: 300,
                    taxes: taxes(260) }),
                line({ productId: 'b', productName: 'B', netAmount: 100, subtotal: 100,
                    taxes: taxes(86) }),
            ], 400)],
            [],
        );

        expect(totals.topProducts.map((item) => item.productId)).toEqual(['a', 'b']);
        expect(totals.topProducts[0].share).toBe(75);
    });

    it('un periodo vacío devuelve ceros', () => {
        const totals = summarizePeriod([], []);

        expect(totals).toMatchObject({ tickets: 0, gross: 0, net: 0, ticketAverage: 0 });
        expect(totals.merchandise.costCoverage).toBeNull();
    });
});

describe('compareTotals y buildHighlights', () => {
    const totalsOf = (net: number, tickets: number) => {
        const sales = Array.from({ length: tickets }, (_, i) =>
            sale(`2026-10-0${(i % 9) + 1}T18:00:00.000Z`, [line({})], net / tickets));
        return summarizePeriod(sales, []);
    };

    it('compara con el periodo anterior y deja null sin base', () => {
        const comparison = compareTotals(totalsOf(1200, 10), totalsOf(1000, 8));

        expect(comparison.net).toBe(20);
        expect(comparison.tickets).toBe(25);
        expect(compareTotals(totalsOf(500, 5), summarizePeriod([], [])).net).toBeNull();
    });

    it('avisa de una caída fuerte de ventas y de la baja cobertura de costo', () => {
        const current = summarizePeriod([
            sale('2026-10-05T18:00:00.000Z', [line({ costAmount: null })], 100),
        ], []);
        const previous = totalsOf(1000, 5);
        const codes = buildHighlights(current, compareTotals(current, previous)).map((h) => h.code);

        expect(codes).toContain('salesDown');
        expect(codes).toContain('lowCostCoverage');
    });

    it('un periodo sin ventas solo avisa que no hubo ventas', () => {
        const empty = summarizePeriod([], []);

        expect(buildHighlights(empty, compareTotals(empty, empty)).map((h) => h.code))
            .toEqual(['noSales']);
    });
});

describe('rama de consultorio y alcance', () => {
    const serviceLine = (overrides: Record<string, unknown> = {}) => ({
        kind: 'service',
        serviceId: 's1',
        serviceName: 'Consulta',
        providerId: 'd1',
        providerName: 'Dra. Ana',
        commissionRate: 40,
        commissionAmount: 40,
        quantity: 1,
        unitPrice: 100,
        discountAmount: 0,
        subtotal: 100,
        netAmount: 100,
        ...overrides,
    });
    const mixed = () => summarizePeriod([
        sale('2026-10-05T18:00:00.000Z', [line({}), serviceLine()], 216, {
            pharmacyTotal: 116, servicesTotal: 100,
        }),
        sale('2026-10-06T18:00:00.000Z', [
            serviceLine({ providerId: 'd2', providerName: 'Dr. Luis' }),
        ], 100, { pharmacyTotal: 0, servicesTotal: 100 }),
    ], []);

    it('separa farmacia y consultorio con tickets, comisión y neto', () => {
        const totals = mixed();

        expect(totals.pharmacy).toEqual({ tickets: 1, total: 116 });
        expect(totals.services).toMatchObject({
            tickets: 2, units: 2, total: 200, commission: 80, net: 120, ticketAverage: 100,
        });
        expect(totals.services.byProvider.map((p) => p.providerId)).toEqual(['d1', 'd2']);
        expect(totals.services.topServices[0]).toMatchObject({ serviceId: 's1', share: 100 });
    });

    it('la receta completa suma a la comisión del doctor y baja el neto', () => {
        const totals = summarizePeriod([
            sale('2026-10-05T18:00:00.000Z', [line({}), serviceLine()], 216, {
                pharmacyTotal: 116,
                servicesTotal: 100,
                prescriptionCommission: {
                    providerId: 'd1', providerName: 'Dra. Ana', rate: 5, base: 216, amount: 10.8,
                },
            }),
        ], []);

        expect(totals.services).toMatchObject({
            total: 100, commission: 50.8, prescriptionCommission: 10.8, net: 49.2,
        });
        expect(totals.services.byProvider).toHaveLength(1);
        expect(totals.services.byProvider[0]).toMatchObject({
            providerId: 'd1', units: 1, commission: 50.8, prescriptionCommission: 10.8,
        });
    });

    it('el desglose por día trae el total de cada rama', () => {
        const days = mixed().byDay;

        expect(days[0]).toMatchObject({ date: '2026-10-05', pharmacy: 116, services: 100 });
        expect(days[1]).toMatchObject({ date: '2026-10-06', pharmacy: 0, services: 100 });
    });

    it('compara cada rama por separado', () => {
        const comparison = compareTotals(mixed(), summarizePeriod([
            sale('2026-09-05T18:00:00.000Z', [serviceLine()], 100, {
                pharmacyTotal: 0, servicesTotal: 100,
            }),
        ], []));

        expect(comparison.services).toBe(100);
        expect(comparison.commission).toBe(100);
        expect(comparison.pharmacy).toBeNull();
    });

    it('scopeSummary recorta a la rama pedida', () => {
        const current = mixed();
        const summary = {
            period: 'week',
            isPartial: false,
            generatedAt: 'x',
            current: { window: {}, totals: current },
            previous: { window: {}, totals: current },
            comparison: compareTotals(current, current),
            highlights: [{ code: 'servicesUp', severity: 'success', params: {} }],
        } as unknown as BusinessSummary;

        const services = scopeSummary(summary, 'services') as {
            current: { totals: Record<string, unknown> };
            highlights: unknown[];
        };
        const pharmacy = scopeSummary(summary, 'pharmacy') as {
            current: { totals: Record<string, unknown> };
            highlights: unknown[];
        };

        expect(Object.keys(services.current.totals)).toEqual(['services', 'byDay']);
        expect(services.highlights).toHaveLength(1);
        expect(pharmacy.current.totals).not.toHaveProperty('services');
        expect(pharmacy.current.totals).toHaveProperty('merchandise');
        expect(pharmacy.highlights).toHaveLength(0);
        expect(scopeSummary(summary, 'all')).toMatchObject({ scope: 'all' });
    });
});
