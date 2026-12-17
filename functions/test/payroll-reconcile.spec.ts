import { Timestamp } from 'firebase-admin/firestore';
import { createUserProfile } from '../src/repositories/users.repository';
import { payRulesSchema } from '../src/schemas/payroll';
import { getIncomeStatement } from '../src/services/accounting.service';
import { createPayrollMember } from '../src/services/payroll-members.service';
import * as payroll from '../src/services/payroll.service';
import * as payments from '../src/services/payroll-payments.service';
import { previewReport } from '../src/services/report-export/export-report';
import { db } from '../src/utils/firestore';
import { crearDoctorCatalogo, sembrarVenta } from './payroll.helpers';

/**
 * Conciliación de nómina: quincenas pseudoaleatorias (semilla fija) contra un
 * cálculo independiente en centavos. El mismo importe debe salir en la quincena,
 * el pago, el retiro de caja, el estado de resultados y el recibo.
 */

const ACTOR = { userId: 'uid-admin', label: 'admin', roleSlug: 'admin' };
const DIA_MS = 24 * 60 * 60 * 1000;

const QUINCENAS: Array<[string, number]> = [
    ['2026-12-01', 15], ['2026-11-16', 15], ['2026-02-01', 15], ['2026-02-16', 13],
    ['2026-10-16', 16], ['2026-03-16', 16], ['2026-05-01', 15], ['2025-12-16', 16],
];
// Escritos a mano y no con `lftHolidays`: el cálculo esperado no depende del código probado.
const FESTIVOS = new Set([
    '2025-12-25', '2026-02-02', '2026-03-16', '2026-05-01', '2026-11-16', '2026-12-25',
]);

let seed = 20261217;
const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
};
const entre = (min: number, max: number): number => min + Math.floor(rnd() * (max - min + 1));
const centavos = (pesos: number): number => Math.round(pesos * 100);
const masDias = (ymd: string, dias: number): string =>
    new Date(Date.parse(`${ymd}T00:00:00Z`) + dias * DIA_MS).toISOString().slice(0, 10);
const diaSemana = (ymd: string): number => new Date(`${ymd}T00:00:00Z`).getUTCDay() || 7;
const ts = (iso: string): Timestamp => Timestamp.fromDate(new Date(iso));

const crearIntegrante = async (
    caso: number,
    esDoctor: boolean,
    pagoPorDia: Map<number, number>,
    workedMultiplier: number,
    rate: number,
) => {
    let serviceProviderId: string | null = null;
    let userId: string | null = null;
    if (esDoctor) {
        serviceProviderId = await crearDoctorCatalogo();
    } else {
        userId = `uid-conciliacion-${caso}`;
        await createUserProfile(userId, {
            email: `conciliacion${caso}@farmajyv.test`,
            displayName: 'Empleado',
            roleId: 'rol-cajero',
            permissionsVersion: 1,
            isActive: true,
        });
    }
    const member = await createPayrollMember(
        {
            name: `Integrante ${caso}`,
            kind: esDoctor ? 'doctor' : 'employee',
            serviceProviderId,
            userId,
            payRules: payRulesSchema.parse({
                holidayPolicy: { workedMultiplier },
                schedule: [...pagoPorDia].map(([weekday, pago]) => ({
                    weekday, start: '11:00', end: '21:00', breakMinutes: 60, dailyPay: pago / 100,
                })),
            }),
            variablePay: esDoctor
                ? [{ type: 'serviceCommissions' }]
                : [{ type: 'salesPercent', rate }],
        },
        { userId: 'uid-admin' },
    );
    return { memberId: member.id, serviceProviderId, userId };
};

/** Siembra excepciones y devuelve la base esperada en centavos. */
const sembrarDias = async (
    memberId: string,
    start: string,
    end: string,
    pagoPorDia: Map<number, number>,
    multiplicador: number,
): Promise<number> => {
    const tarifa = [1, 2, 3, 4, 5]
        .map((dia) => pagoPorDia.get(dia))
        .find((pago) => pago !== undefined);
    let base = 0;
    for (let fecha = start; fecha <= end; fecha = masDias(fecha, 1)) {
        const pago = pagoPorDia.get(diaSemana(fecha));
        const festivo = FESTIVOS.has(fecha);
        const conExcepcion = rnd() < 0.3 && (pago !== undefined || tarifa !== undefined);
        if (conExcepcion) {
            const status = pago !== undefined && !festivo ? 'absent' : 'worked';
            await payroll.setDayOverride(
                memberId, start, fecha, { status }, ACTOR, { todayYmd: end },
            );
        }
        if (pago === undefined) {
            base += conExcepcion ? tarifa! : 0;
        } else if (festivo) {
            base += conExcepcion ? Math.round(pago * multiplicador) : pago;
        } else {
            base += conExcepcion ? 0 : pago;
        }
    }
    return base;
};

/** Siembra ventas y devoluciones; devuelve lo que debe contar, en centavos. */
const sembrarVentas = async (
    start: string,
    end: string,
    serviceProviderId: string | null,
    userId: string | null,
) => {
    const siguiente = masDias(end, 1);
    // Orillas de la quincena en hora de México (UTC−6): [fecha de negocio, recepción, cuenta].
    const orillas: Array<[string, string, boolean]> = [
        [`${start}T06:00:00Z`, `${start}T06:00:00Z`, true],
        [`${siguiente}T05:59:59Z`, `${siguiente}T05:59:59Z`, true],
        // Venta offline del último día que se subió dos días después.
        [`${siguiente}T04:00:00Z`, `${masDias(siguiente, 2)}T18:00:00Z`, true],
        [`${siguiente}T06:00:00Z`, `${siguiente}T06:00:00Z`, false],
        [`${start}T05:59:59Z`, `${start}T05:59:59Z`, false],
    ];
    let ventas = 0;
    let comisiones = 0;
    let devoluciones = 0;
    for (let i = 0; i < 8; i += 1) {
        const voided = rnd() < 0.2;
        const farmacia = entre(0, 300000);
        const comision = entre(1, 50000);
        const receta = serviceProviderId && rnd() < 0.4 ? entre(1, 9000) : 0;
        const saleId = await sembrarVenta({
            ymd: masDias(start, entre(0, 12)),
            voided,
            cashierId: userId ?? 'uid-otro',
            pharmacyTotal: farmacia / 100,
            services: [
                {
                    providerId: serviceProviderId,
                    net: (comision * 4) / 100,
                    commissionAmount: comision / 100,
                },
                { providerId: 'doctor-ajeno', net: 50, commissionAmount: 12.34 },
            ],
            prescriptionCommission: serviceProviderId && receta
                ? {
                    providerId: serviceProviderId,
                    rate: 5,
                    base: (receta * 20) / 100,
                    amount: receta / 100,
                }
                : undefined,
        });
        const orilla = orillas[i];
        if (orilla) {
            await db().collection('sales').doc(saleId).update({
                businessAt: ts(orilla[0]), createdAt: ts(orilla[1]),
            });
        }
        if (!voided && (orilla?.[2] ?? true)) {
            ventas += farmacia;
            comisiones += comision + receta;
        }
        if (userId && farmacia > 0 && rnd() < 0.5) {
            const reembolso = entre(1, farmacia);
            await db().collection('saleReturns').add({
                folio: `D-${i}`,
                saleId,
                saleFolio: 'V-ORIG',
                items: [],
                refundTotal: reembolso / 100,
                refundMethod: 'cash',
                reason: 'prueba',
                cashSessionId: null,
                createdBy: 'uid-otro',
                taxSummary: { base: 0 },
                createdAt: ts(`${masDias(start, 3)}T18:00:00Z`),
            });
            devoluciones += voided ? 0 : reembolso;
        }
    }
    return { comisiones, neto: ventas - devoluciones };
};

const sembrarAjustes = async (memberId: string, start: string, end: string) => {
    const suma = { bonus: 0, deduction: 0, advance: 0 };
    for (let i = 0; i < 4; i += 1) {
        const kind = (['bonus', 'deduction', 'advance'] as const)[entre(0, 2)];
        const importe = entre(1, 30000);
        await payroll.addAdjustment(
            memberId,
            start,
            { kind, concept: 'Ajuste', amount: importe / 100 },
            ACTOR,
            { todayYmd: end },
        );
        suma[kind] += importe;
    }
    return suma;
};

const sueldos = async (start: string, end: string): Promise<number> => {
    const statement = await getIncomeStatement({
        from: `${start}T06:00:00.000Z`,
        to: `${masDias(end, 1)}T05:59:59.999Z`,
    });
    const linea = statement.operatingExpenses.byCategory.find((l) => l.category === 'salary');
    return centavos(linea?.total ?? 0);
};

const CASOS = Array.from({ length: 16 }, (_, caso) => ({
    caso,
    tipo: caso < 8 ? 'doctor' : 'empleado',
    start: QUINCENAS[caso % 8][0],
    dias: QUINCENAS[caso % 8][1],
}));

describe('conciliación de la quincena', () => {
    it.each(CASOS)('$tipo, $start ($dias días)', async ({ caso, tipo, start, dias }) => {
        const esDoctor = tipo === 'doctor';
        const end = masDias(start, dias - 1);
        const pagoPorDia = new Map<number, number>();
        for (let dia = 1; dia <= 7; dia += 1) {
            if (rnd() < (dia <= 5 ? 0.9 : 0.5)) pagoPorDia.set(dia, entre(10000, 90000));
        }
        const multiplicador = [1, 1.5, 2, 3][entre(0, 3)];
        const centesimas = entre(0, 1000);
        const { memberId, serviceProviderId, userId } = await crearIntegrante(
            caso, esDoctor, pagoPorDia, multiplicador, centesimas / 100,
        );

        const base = await sembrarDias(memberId, start, end, pagoPorDia, multiplicador);
        const { comisiones, neto } = await sembrarVentas(start, end, serviceProviderId, userId);
        const ajustes = await sembrarAjustes(memberId, start, end);
        // Entero puro, mitad hacia arriba.
        const bono = neto > 0 ? Math.floor((neto * centesimas + 5000) / 10000) : 0;
        const variable = esDoctor ? comisiones : bono;
        const bruto = base + variable + ajustes.bonus - ajustes.deduction;
        const efectivo = bruto - ajustes.advance;
        const gasto = Math.max(bruto - (esDoctor ? variable : 0), 0);
        // La semilla es fija: si un cambio deja un caso impagable, no debe pasar en silencio.
        expect(efectivo).toBeGreaterThan(0);

        const consulta = { anchor: start, todayYmd: end };
        const quincena = await payroll.getPayrollPeriod(memberId, consulta);
        expect(quincena.window).toMatchObject({ startYmd: start, endYmd: end, days: dias });
        expect(centavos(quincena.base.projected)).toBe(base);
        expect(quincena.days.reduce((sum, dia) => sum + centavos(dia.pay), 0)).toBe(base);
        expect(centavos(quincena.variable[0].amount)).toBe(variable);
        expect(centavos(quincena.total.projected)).toBe(efectivo);
        expect(centavos(quincena.total.toDate)).toBe(efectivo);

        const antes = await sueldos(start, end);
        const pago = await payments.payPayrollPeriod(
            memberId,
            start,
            { expectedCashToPay: efectivo / 100, cashSessionId: null },
            ACTOR,
            { todayYmd: end },
        );
        expect(centavos(pago.gross)).toBe(bruto);
        expect(centavos(pago.cashToPay)).toBe(efectivo);
        expect(centavos(pago.expenseAmount)).toBe(gasto);
        expect((await sueldos(start, end)) - antes).toBe(gasto);

        const retiro = (
            await db().collection('cashMovements').doc(pago.cashMovementId).get()
        ).data()!;
        expect(centavos(retiro.amount)).toBe(efectivo);
        expect(retiro.branch).toBe(esDoctor ? 'services' : 'pharmacy');

        const recibo = await previewReport({
            report: 'recibo-nomina', query: { paymentId: pago.id }, roleSlug: 'admin',
        });
        const importes = recibo.rows.map((row) => centavos(row.amount as number));
        expect(importes.slice(0, -2).reduce((sum, importe) => sum + importe, 0)).toBe(efectivo);
        expect(importes.slice(-2)).toEqual([bruto, efectivo]);

        const pagada = await payroll.getPayrollPeriod(memberId, consulta);
        expect(pagada.driftSincePayment).toBe(0);
        await payments.voidPayrollPayment(pago.id, 'Prueba de anulación', ACTOR);
        expect(await sueldos(start, end)).toBe(antes);
    });
});
