import { Timestamp } from 'firebase-admin/firestore';

import { CardFeeRate, PaymentMethod, PointPaymentSnapshot } from '../src/types';
import { cardFeeWarnings, rateForDay, saleCardFee, tallyCardFees } from '../src/utils/card-fees';

/**
 * Cálculo puro de la comisión de tarjeta (SPEC 74): tasa + IVA, cargo fijo, venta
 * mixta, anuladas, historial por `effectiveFrom`, sin tasa y comisión real de Point.
 */

const MP: CardFeeRate = { rate: 3.5, fixedFee: 0, ivaOnFee: true, effectiveFrom: '2026-09-18' };

/** Instante a las 19:00 de Ciudad de México (01:00 UTC del día siguiente). */
const at = (ymd: string): Timestamp => Timestamp.fromDate(new Date(`${ymd}T19:00:00-06:00`));

const sale = (overrides: {
    paymentMethod?: PaymentMethod;
    total?: number;
    cardAmount?: number | null;
    day?: string;
    voided?: boolean;
    pointPayment?: Partial<PointPaymentSnapshot> | null;
} = {}) => ({
    paymentMethod: overrides.paymentMethod ?? 'card',
    total: overrides.total ?? 100,
    cardAmount: overrides.cardAmount ?? null,
    createdAt: at(overrides.day ?? '2026-11-15'),
    businessAt: at(overrides.day ?? '2026-11-15'),
    voidedAt: overrides.voided ? at('2026-11-16') : null,
    pointPayment: (overrides.pointPayment ?? null) as PointPaymentSnapshot | null,
});

describe('comisión de tarjeta (cálculo puro)', () => {
    it('3.5 % sin IVA sobre $100 son $3.50 de comisión y $0.56 de IVA', () => {
        const fee = saleCardFee(sale(), [MP]);
        expect(fee).toEqual({ baseCents: 350, ivaCents: 56, source: 'estimated' });
    });

    it('el cargo fijo se suma tal cual, sin tope', () => {
        const fee = saleCardFee(sale({ total: 10 }), [{ ...MP, rate: 0, fixedFee: 3 }]);
        expect(fee.baseCents).toBe(300);
        expect(fee.ivaCents).toBe(48);
    });

    it('sin IVA en la comisión no se agrega IVA', () => {
        expect(saleCardFee(sale(), [{ ...MP, ivaOnFee: false }]).ivaCents).toBe(0);
    });

    it('una venta mixta cobra comisión solo sobre `cardAmount`', () => {
        const fee = saleCardFee(
            sale({ paymentMethod: 'mixed', total: 100, cardAmount: 40 }),
            [MP],
        );
        expect(fee.baseCents).toBe(140);
    });

    it('efectivo y anuladas no generan comisión', () => {
        const tally = tallyCardFees([
            sale({ paymentMethod: 'cash' }),
            sale({ voided: true }),
            sale(),
        ], [MP]);
        expect(tally.summary).toEqual({ base: 3.5, iva: 0.56, estimated: 3.5, actual: 0 });
        expect(tally.estimatedSales).toBe(1);
    });

    it('una tasa nueva desde el 2026-12-01 no cambia la comisión de noviembre', () => {
        const history = [MP, { ...MP, rate: 4, effectiveFrom: '2026-12-01' }];
        expect(saleCardFee(sale({ day: '2026-11-30' }), history).baseCents).toBe(350);
        expect(saleCardFee(sale({ day: '2026-12-01' }), history).baseCents).toBe(400);
    });

    it('el día se toma en Ciudad de México, no en UTC', () => {
        // 30 nov 19:00 local es 1 dic en UTC: sigue siendo noviembre.
        const history = [MP, { ...MP, rate: 4, effectiveFrom: '2026-12-01' }];
        expect(saleCardFee(sale({ day: '2026-11-30' }), history).baseCents).toBe(350);
    });

    it('a igual fecha manda la corrección guardada después', () => {
        const history = [MP, { ...MP, rate: 3 }];
        expect(rateForDay(history, '2026-11-15')?.rate).toBe(3);
    });

    it('una venta anterior a la primera tasa se estima con la primera', () => {
        const fee = saleCardFee(sale({ day: '2026-08-01' }), [MP]);
        expect(fee).toEqual({ baseCents: 350, ivaCents: 56, source: 'estimated' });
    });

    it('la primera tasa no se estima hacia atrás en días ya cerrados al guardarla', () => {
        const first = { ...MP, effectiveFrom: '2026-10-01', closedThroughAtSave: '2026-09-30' };
        expect(rateForDay([first], '2026-09-30')).toBeNull();
        expect(saleCardFee(sale({ day: '2026-09-15' }), [first]).source).toBe('none');
        // Entre el cierre y la tasa sigue la estimación con la primera.
        const late = { ...first, effectiveFrom: '2026-10-10' };
        expect(rateForDay([late], '2026-10-05')?.rate).toBe(3.5);
    });

    it('una tasa guardada después del cierre no le quita la comisión a lo cerrado', () => {
        const r1 = { ...MP, rate: 4, effectiveFrom: '2026-12-10' };
        const r0 = { ...MP, effectiveFrom: '2026-12-01', closedThroughAtSave: '2026-11-30' };
        expect(rateForDay([r1, r0], '2026-11-15')?.rate).toBe(4);
        expect(rateForDay([r1, r0], '2026-12-05')?.rate).toBe(3.5);
    });

    it('sin tasa configurada la comisión es 0 y hay aviso', () => {
        const tally = tallyCardFees([sale()], []);
        expect(tally.summary.base).toBe(0);
        expect(tally.unconfiguredSales).toBe(1);
        expect(cardFeeWarnings(tally)[0]).toMatch(/^Configura la comisión de tu terminal/);
    });

    it('con comisión estimada avisa que es estimada', () => {
        const warnings = cardFeeWarnings(tallyCardFees([sale()], [MP]));
        expect(warnings[0]).toMatch(/^Comisión estimada con tasa configurada/);
    });

    it('el `fee` real de Point manda sobre la tasa y se separa su IVA', () => {
        const tally = tallyCardFees([sale({ pointPayment: { fee: 4.06 } })], [MP]);
        expect(tally.summary).toEqual({ base: 3.5, iva: 0.56, estimated: 0, actual: 3.5 });
        expect(cardFeeWarnings(tally)).toEqual([]);
    });

    it('un `fee` nulo de Point usa la tasa configurada', () => {
        const fee = saleCardFee(sale({ pointPayment: { fee: null } }), [MP]);
        expect(fee.source).toBe('estimated');
    });
});
