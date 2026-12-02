import { SYSTEM_ROLE_DEFINITIONS } from '../src/constants/permissions';
import * as cashSessionsRepo from '../src/repositories/cash-sessions.repository';
import { payRulesSchema } from '../src/schemas/payroll';
import { getIncomeStatement } from '../src/services/accounting.service';
import * as cashSessions from '../src/services/cash-sessions.service';
import { createPayrollMember } from '../src/services/payroll-members.service';
import * as payroll from '../src/services/payroll.service';
import * as payments from '../src/services/payroll-payments.service';
import { previewReport } from '../src/services/report-export/export-report';
import { db } from '../src/utils/firestore';
import { amountInWords } from '../src/utils/money-words';
import {
    arrancarApi,
    crearDoctorCatalogo,
    horarioEstandar,
    HttpHarness,
    sembrarVenta,
} from './payroll.helpers';

/** SPEC 70: pago de la quincena, retiro con rama, gasto de sueldos, anulación y recibo. */

const ACTOR = { userId: 'uid-admin', label: 'admin', roleSlug: 'admin' };
const DIA_15 = { todayYmd: '2026-12-15' };
const START = '2026-12-01';

const crearDoctor = async (comision = 2000) => {
    const providerId = await crearDoctorCatalogo();
    const member = await createPayrollMember(
        {
            name: 'Dra. Pago',
            kind: 'doctor',
            serviceProviderId: providerId,
            payRules: payRulesSchema.parse(horarioEstandar(500, 400)),
            variablePay: [{ type: 'serviceCommissions' }],
        },
        { userId: 'uid-admin' },
    );
    if (comision) {
        await sembrarVenta({
            ymd: '2026-12-03',
            services: [{ providerId, net: comision * 4, commissionAmount: comision }],
        });
    }
    return { memberId: member.id, providerId };
};

const abrirTurno = () =>
    cashSessionsRepo.createCashSession({
        openedBy: 'uid-cajero',
        openingAmount: 0,
        expectedCashAmount: null,
        countedCashAmount: null,
        cashDifference: null,
        closedBy: null,
        closedAt: null,
    });

const contar = async (coleccion: string, campo: string, valor: string) =>
    (await db().collection(coleccion).where(campo, '==', valor).get()).size;

const salarios = async () => {
    const statement = await getIncomeStatement({
        from: '2026-12-01T06:00:00.000Z',
        to: '2027-01-01T05:59:59.999Z',
    });
    const salary = statement.operatingExpenses.byCategory.find(
        (line) => line.category === 'salary',
    );
    return { salary: salary?.total ?? 0, commissions: statement.operatingExpenses.commissions };
};

let api: HttpHarness;

beforeAll(async () => {
    api = await arrancarApi();
});

afterAll(async () => {
    jest.restoreAllMocks();
    await api.close();
});

describe('pagar la quincena', () => {
    it('se paga desde el último día: el 15 sí, el 14 responde 409', async () => {
        const { memberId } = await crearDoctor(0);
        await expect(
            payments.payPayrollPeriod(
                memberId,
                START,
                { expectedCashToPay: 6300, cashSessionId: null },
                ACTOR,
                { todayYmd: '2026-12-14' },
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 6300, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        expect(pago).toMatchObject({ status: 'paid', cashToPay: 6300, branch: 'services' });
    });

    it('6,300 + comisión 2,000 + bono 300 − anticipo 1,000: retiro 7600, gasto 6600', async () => {
        const { memberId } = await crearDoctor(2000);
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'bonus', concept: 'Bono', amount: 300 },
            ACTOR,
            DIA_15,
        );
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'advance', concept: 'Anticipo', amount: 1000 },
            ACTOR,
            DIA_15,
        );
        const antes = await salarios();

        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 7600, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        expect(pago).toMatchObject({ gross: 8600, cashToPay: 7600, expenseAmount: 6600 });

        const retiro = (
            await db().collection('cashMovements').doc(pago.cashMovementId).get()
        ).data();
        expect(retiro).toMatchObject({
            type: 'withdrawal',
            amount: 7600,
            branch: 'services',
            cashSessionId: null,
            paymentMethod: 'cash',
            payrollPaymentId: pago.id,
        });
        expect(retiro?.accruedExpenseId).toBeUndefined();
        const gasto = (
            await db().collection('accruedExpenses').doc(pago.accruedExpenseId!).get()
        ).data();
        expect(gasto).toMatchObject({
            category: 'salary',
            amount: 6600,
            paidTotal: 6600,
            outstanding: false,
            payrollPaymentId: pago.id,
        });

        const despues = await salarios();
        expect(despues.salary - antes.salary).toBe(6600);
        expect(despues.commissions).toBe(antes.commissions);
    });

    it('pagar dos veces responde 409 y deja un solo pago, retiro y gasto', async () => {
        const { memberId } = await crearDoctor(0);
        const body = { expectedCashToPay: 6300, cashSessionId: null };
        const pago = await payments.payPayrollPeriod(memberId, START, body, ACTOR, DIA_15);
        await expect(
            payments.payPayrollPeriod(memberId, START, body, ACTOR, DIA_15),
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(await contar('payrollPayments', 'memberId', memberId)).toBe(1);
        expect(await contar('cashMovements', 'payrollPaymentId', pago.id)).toBe(1);
        expect(await contar('accruedExpenses', 'payrollPaymentId', pago.id)).toBe(1);
    });

    it('expectedCashToPay distinto responde 409 con el importe y no escribe', async () => {
        const { memberId } = await crearDoctor(0);
        await expect(
            payments.payPayrollPeriod(
                memberId,
                START,
                { expectedCashToPay: 6000, cashSessionId: null },
                ACTOR,
                DIA_15,
            ),
        ).rejects.toMatchObject({ statusCode: 409, details: { cashToPay: 6300 } });
        expect(await contar('payrollPayments', 'memberId', memberId)).toBe(0);
    });

    it('anticipo mayor que lo ganado: nada que pagar (409)', async () => {
        const { memberId } = await crearDoctor(0);
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'advance', concept: 'A', amount: 7000 },
            ACTOR,
            DIA_15,
        );
        await expect(
            payments.payPayrollPeriod(
                memberId,
                START,
                { expectedCashToPay: -700, cashSessionId: null },
                ACTOR,
                DIA_15,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
    });

    it('turno cerrado responde 400; sin turno no toca el corte del turno abierto', async () => {
        const { memberId } = await crearDoctor(0);
        const cerrado = await abrirTurno();
        await db().collection('cashSessions').doc(cerrado.id).update({ closedAt: new Date() });
        await expect(
            payments.payPayrollPeriod(
                memberId,
                START,
                { expectedCashToPay: 6300, cashSessionId: cerrado.id },
                ACTOR,
                DIA_15,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });

        const abierto = await abrirTurno();
        const antes = await cashSessions.getSessionSummary(abierto.id, 'uid-admin', 'admin');
        await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 6300, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        const despues = await cashSessions.getSessionSummary(abierto.id, 'uid-admin', 'admin');
        expect(despues.expectedCashAmount).toBe(antes.expectedCashAmount);
        expect(despues.expectedServicesCashAmount).toBe(antes.expectedServicesCashAmount);
    });

    it('periodo contable cerrado responde 409', async () => {
        const { memberId } = await crearDoctor(0);
        const ajustes = db().collection('accountingSettings').doc('default');
        await ajustes.set({ closedThrough: new Date('2026-12-31T23:00:00Z') });
        try {
            await expect(
                payments.payPayrollPeriod(
                    memberId,
                    START,
                    { expectedCashToPay: 6300, cashSessionId: null },
                    ACTOR,
                    DIA_15,
                ),
            ).rejects.toMatchObject({ statusCode: 409 });
        } finally {
            await ajustes.delete();
        }
    });
});

describe('rama del movimiento en el corte', () => {
    it('un retiro de servicios baja el esperado de servicios y no el de farmacia', async () => {
        const conRama = await abrirTurno();
        const sinRama = await abrirTurno();
        await cashSessions.addCashBoxMovement('uid-admin', 'admin', {
            type: 'withdrawal',
            amount: 150,
            reason: 'Anticipo doctor',
            cashSessionId: conRama.id,
            branch: 'services',
        });
        await cashSessions.addCashBoxMovement('uid-admin', 'admin', {
            type: 'withdrawal',
            amount: 150,
            reason: 'Retiro',
            cashSessionId: sinRama.id,
        });
        const a = await cashSessions.getSessionSummary(conRama.id, 'uid-admin', 'admin');
        const b = await cashSessions.getSessionSummary(sinRama.id, 'uid-admin', 'admin');

        expect(a.expectedServicesCashAmount).toBe(-150);
        expect(a.expectedCashAmount).toBe(0);
        // Sin rama: resta de farmacia, como siempre.
        expect(b.expectedCashAmount).toBe(-150);
        expect(b.expectedServicesCashAmount).toBe(0);
        expect(a.expectedCashAmount + a.expectedServicesCashAmount).toBe(
            b.expectedCashAmount + b.expectedServicesCashAmount,
        );
    });

    it('GET /cash-sessions?open=true lista solo los abiertos', async () => {
        const abierto = await abrirTurno();
        const cerrado = await abrirTurno();
        await db().collection('cashSessions').doc(cerrado.id).update({ closedAt: new Date() });
        const res = await api.pedir('GET', '/cash-sessions?open=true', 'admin');
        expect(res.status).toBe(200);
        const ids = res.body.data.map((session: { id: string }) => session.id);
        expect(ids).toContain(abierto.id);
        expect(ids).not.toContain(cerrado.id);
    });
});

describe('después del pago', () => {
    it('una venta nueva produce driftSincePayment = su comisión; el pago no cambia', async () => {
        const { memberId, providerId } = await crearDoctor(2000);
        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 8300, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        await sembrarVenta({
            ymd: '2026-12-15',
            services: [{ providerId, net: 400, commissionAmount: 120 }],
        });

        const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DIA_15 });
        expect(period.payment?.id).toBe(pago.id);
        expect(period.driftSincePayment).toBe(120);
        const guardado = (await db().collection('payrollPayments').doc(pago.id).get()).data();
        expect(guardado?.cashToPay).toBe(8300);

        // Excepciones y ajustes bloqueados con pago activo.
        await expect(
            payroll.addAdjustment(
                memberId,
                START,
                { kind: 'bonus', concept: 'X', amount: 1 },
                ACTOR,
                DIA_15,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
    });

    it('anular revierte efectivo y gasto', async () => {
        const { memberId } = await crearDoctor(0);
        const turno = await abrirTurno();
        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 6300, cashSessionId: turno.id },
            ACTOR,
            DIA_15,
        );
        // Anular no crea un recurso: 200, no el 201 por defecto de un POST.
        const res = await api.pedir('POST', `/payroll/payments/${pago.id}/void`, 'admin', {
            reason: 'Pago equivocado',
        });
        expect(res.status).toBe(200);
        const anulado = res.body.data as Awaited<ReturnType<typeof payments.voidPayrollPayment>>;
        expect(anulado).toMatchObject({ status: 'voided', voidReason: 'Pago equivocado' });

        const reversa = (
            await db().collection('cashMovements').doc(anulado.reversalMovementId!).get()
        ).data();
        expect(reversa).toMatchObject({
            type: 'deposit',
            amount: 6300,
            branch: 'services',
            cashSessionId: turno.id,
            payrollPaymentId: pago.id,
        });
        expect(
            (await db().collection('accruedExpenses').doc(pago.accruedExpenseId!).get()).exists,
        ).toBe(false);
        expect((await db().collection('cashMovements').doc(pago.cashMovementId).get()).exists).toBe(
            true,
        );

        await expect(payments.voidPayrollPayment(pago.id, 'Otra vez', ACTOR)).rejects.toMatchObject(
            { statusCode: 409 },
        );
        const nuevo = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 6300, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        expect(nuevo.id).not.toBe(pago.id);
        const historial = await payments.listPayrollPayments(memberId, 2026);
        expect(historial.map((p) => p.status).sort()).toEqual(['paid', 'voided']);
    });
});

describe('recibo-nomina', () => {
    it('en JSON reproduce la foto con ajustes, sin leer ventas', async () => {
        const { memberId } = await crearDoctor(2000);
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'advance', concept: 'Anticipo', amount: 1000 },
            ACTOR,
            DIA_15,
        );
        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 7300, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        // Ventas borradas: el recibo no las necesita.
        const ventas = await db().collection('sales').get();
        await Promise.all(ventas.docs.map((doc) => doc.ref.delete()));

        const preview = await previewReport({
            report: 'recibo-nomina',
            query: { paymentId: pago.id },
            roleSlug: 'admin',
        });
        const conceptos = preview.rows.map((row) => row.concept);
        expect(conceptos).toContain('Comisión: Consulta');
        expect(conceptos).toContain('Anticipo: Anticipo');
        expect(preview.rows.find((row) => row.concept === 'Anticipo: Anticipo')?.amount).toBe(
            -1000,
        );
        expect(preview.rows.at(-1)).toMatchObject({ concept: 'Efectivo entregado', amount: 7300 });
        // Las filas ya traen sus totales: sumar la columna contaría el bruto dos veces.
        expect(preview.totals).toEqual({});
        expect(preview.rows.filter((row) => /^2026-12-/.test(String(row.concept)))).toHaveLength(
            13,
        );
    });

    it('solo reportDownloads responde 403', async () => {
        await expect(
            previewReport({
                report: 'recibo-nomina',
                query: { paymentId: 'x' },
                roleSlug: 'accountant',
                permissions: SYSTEM_ROLE_DEFINITIONS.accountant.permissions,
            }),
        ).rejects.toMatchObject({ statusCode: 403 });
        const res = await api.pedir(
            'GET',
            '/reports/exports/recibo-nomina?format=json&paymentId=x',
            'contador',
        );
        expect(res.status).toBe(403);
    });

    it('importe en letra', () => {
        expect(amountInWords(7600)).toBe('SIETE MIL SEISCIENTOS PESOS 00/100 M.N.');
        expect(amountInWords(1880.5)).toBe('MIL OCHOCIENTOS OCHENTA PESOS 50/100 M.N.');
        expect(amountInWords(21)).toBe('VEINTIÚN PESOS 00/100 M.N.');
        expect(amountInWords(101000)).toBe('CIENTO UN MIL PESOS 00/100 M.N.');
    });
});
