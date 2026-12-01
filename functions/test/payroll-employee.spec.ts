import * as fs from 'fs';
import * as path from 'path';
import * as salesRepo from '../src/repositories/sales.repository';
import { createUserProfile } from '../src/repositories/users.repository';
import { payRulesSchema } from '../src/schemas/payroll';
import { createPayrollMember } from '../src/services/payroll-members.service';
import * as payroll from '../src/services/payroll.service';
import * as payments from '../src/services/payroll-payments.service';
import { previewReport } from '../src/services/report-export/export-report';
import { db } from '../src/utils/firestore';
import {
    arrancarApi,
    crearDoctorCatalogo,
    horarioEstandar,
    HttpHarness,
    mediodia,
    sembrarVenta,
} from './payroll.helpers';

/** SPEC 71: empleado de farmacia con pago por día y % de sus ventas de la quincena. */

const ACTOR = { userId: 'uid-admin', label: 'admin', roleSlug: 'admin' };
const DIA_15 = { todayYmd: '2026-12-15' };
const DESPUES = { todayYmd: '2026-12-20' };
const START = '2026-12-01';

let usuarios = 0;
const crearUsuario = async (isActive = true): Promise<string> => {
    usuarios += 1;
    const uid = `uid-empleado-${usuarios}`;
    await createUserProfile(uid, {
        email: `empleado${usuarios}@farmajyv.test`,
        displayName: `Empleado ${usuarios}`,
        roleId: 'rol-cajero',
        permissionsVersion: 1,
        isActive,
    });
    return uid;
};

const crearEmpleado = async (rate = 5) => {
    const userId = await crearUsuario();
    const member = await createPayrollMember(
        {
            name: 'Empleado Farmacia',
            kind: 'employee',
            serviceProviderId: null,
            userId,
            payRules: payRulesSchema.parse(horarioEstandar(100, 100)),
            variablePay: [{ type: 'salesPercent', rate }],
        },
        { userId: 'uid-admin' },
    );
    return { memberId: member.id, userId };
};

let folioDevolucion = 0;
const sembrarDevolucion = async (
    saleId: string,
    ymd: string,
    refundTotal: number,
    createdBy = 'x',
) => {
    folioDevolucion += 1;
    const ref = await db()
        .collection('saleReturns')
        .add({
            folio: `D-${String(folioDevolucion).padStart(6, '0')}`,
            saleId,
            saleFolio: 'V-ORIG',
            items: [],
            refundTotal,
            refundMethod: 'cash',
            reason: 'prueba',
            cashSessionId: null,
            createdBy,
            createdAt: mediodia(ymd),
        });
    return ref.id;
};

/** El caso del spec: 20,000 propias, 1,000 anulada, 500 servicio, 3,000 ajena, devolución 400. */
const sembrarCaso980 = async (userId: string) => {
    const propia = await sembrarVenta({
        ymd: '2026-12-02',
        cashierId: userId,
        pharmacyTotal: 12000,
    });
    await sembrarVenta({ ymd: '2026-12-09', cashierId: userId, pharmacyTotal: 8000 });
    await sembrarVenta({ ymd: '2026-12-03', cashierId: userId, pharmacyTotal: 1000, voided: true });
    await sembrarVenta({
        ymd: '2026-12-04',
        cashierId: userId,
        services: [{ providerId: null, net: 500, commissionAmount: 0 }],
    });
    await sembrarVenta({ ymd: '2026-12-02', cashierId: 'uid-otro-cajero', pharmacyTotal: 3000 });
    await sembrarDevolucion(propia, '2026-12-05', 400);
};

const bono = (period: payroll.PayrollPeriod) =>
    period.variable.find((component) => component.type === 'salesPercent')!;

let api: HttpHarness;

beforeAll(async () => {
    api = await arrancarApi();
});

afterAll(async () => {
    jest.restoreAllMocks();
    await api.close();
});

describe('alta del empleado', () => {
    const empleado = (overrides: Record<string, unknown>) => ({
        name: 'Empleado',
        kind: 'employee',
        serviceProviderId: null,
        payRules: null,
        variablePay: [{ type: 'salesPercent', rate: 5 }],
        ...overrides,
    });

    it('sin userId, con doctor o con serviceCommissions: 400; bien formado: 201', async () => {
        const userId = await crearUsuario();
        const providerId = await crearDoctorCatalogo();
        expect((await api.pedir('POST', '/payroll-members', 'admin', empleado({}))).status).toBe(
            400,
        );
        expect(
            (
                await api.pedir(
                    'POST',
                    '/payroll-members',
                    'admin',
                    empleado({ userId, serviceProviderId: providerId }),
                )
            ).status,
        ).toBe(400);
        expect(
            (
                await api.pedir(
                    'POST',
                    '/payroll-members',
                    'admin',
                    empleado({ userId, variablePay: [{ type: 'serviceCommissions' }] }),
                )
            ).status,
        ).toBe(400);
        const ok = await api.pedir('POST', '/payroll-members', 'admin', empleado({ userId }));
        expect(ok.status).toBe(201);
        expect(ok.body.data).toMatchObject({ kind: 'employee', userId, serviceProviderId: null });
    });

    it('usuario inexistente o inactivo: 400', async () => {
        const inactivo = await crearUsuario(false);
        expect(
            (
                await api.pedir(
                    'POST',
                    '/payroll-members',
                    'admin',
                    empleado({ userId: 'no-existe' }),
                )
            ).status,
        ).toBe(400);
        expect(
            (await api.pedir('POST', '/payroll-members', 'admin', empleado({ userId: inactivo })))
                .status,
        ).toBe(400);
    });

    it('salesPercent en un doctor o dos salesPercent: 400', async () => {
        const providerId = await crearDoctorCatalogo();
        const userId = await crearUsuario();
        const enDoctor = await api.pedir('POST', '/payroll-members', 'admin', {
            name: 'Dr',
            kind: 'doctor',
            serviceProviderId: providerId,
            payRules: null,
            variablePay: [{ type: 'salesPercent', rate: 5 }],
        });
        expect(enDoctor.status).toBe(400);
        const dos = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            empleado({
                userId,
                variablePay: [
                    { type: 'salesPercent', rate: 5 },
                    { type: 'salesPercent', rate: 2 },
                ],
            }),
        );
        expect(dos.status).toBe(400);
    });

    it('segundo integrante activo con el mismo userId: 409', async () => {
        const userId = await crearUsuario();
        expect(
            (await api.pedir('POST', '/payroll-members', 'admin', empleado({ userId }))).status,
        ).toBe(201);
        expect(
            (await api.pedir('POST', '/payroll-members', 'admin', empleado({ userId }))).status,
        ).toBe(409);
    });
});

describe('base por días del empleado', () => {
    it('lunes a sábado a 100 en 2026-12-01…15: 13 × 100 = 1,300', async () => {
        const { memberId } = await crearEmpleado();
        const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DESPUES });
        expect(period.base.projected).toBe(1300);
    });

    it('16 de noviembre festivo: 1,300; marcado worked, 1,400', async () => {
        const { memberId } = await crearEmpleado();
        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-11-16',
            ...DESPUES,
        });
        expect(period.base.projected).toBe(1300);
        const marcado = await payroll.setDayOverride(
            memberId,
            '2026-11-16',
            '2026-11-16',
            { status: 'worked' },
            ACTOR,
            DESPUES,
        );
        expect(marcado.base.projected).toBe(1400);
    });

    it('un domingo marcado trabajado suma 100', async () => {
        const { memberId } = await crearEmpleado();
        const period = await payroll.setDayOverride(
            memberId,
            START,
            '2026-12-06',
            { status: 'worked' },
            ACTOR,
            DESPUES,
        );
        expect(period.base.projected).toBe(1400);
    });
});

describe('bono por ventas', () => {
    it('20,000 − devolución 400 al 5 %: $980 (sin anuladas, servicios ni ajenas)', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarCaso980(userId);
        const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DESPUES });
        const componente = bono(period);
        expect(componente).toMatchObject({ amount: 980, alreadyExpensed: false });
        expect(componente.detail).toMatchObject({
            rate: 5,
            salesCount: 2,
            sales: 20000,
            refunds: 400,
            baseAmount: 19600,
            negativeBase: false,
            unmatchedReturns: 0,
        });
        expect((componente.detail as payroll.SalesPercentDetail).returns).toHaveLength(1);
        // Venta solo de servicios: cuenta como presencia, no como venta de farmacia.
        expect(period.days.find((day) => day.date === '2026-12-04')?.hasActivity).toBe(true);
    });

    it('devolución que procesó el empleado sobre venta de otro cajero: no resta', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarVenta({ ymd: '2026-12-02', cashierId: userId, pharmacyTotal: 1000 });
        const ajena = await sembrarVenta({
            ymd: '2026-12-02',
            cashierId: 'uid-otro',
            pharmacyTotal: 500,
        });
        await sembrarDevolucion(ajena, '2026-12-03', 200, userId);
        const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DESPUES });
        expect(bono(period)).toMatchObject({ amount: 50, detail: { refunds: 0 } });
    });

    it('devolución de una venta suya anterior: resta, con un solo getAll', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarVenta({ ymd: '2026-12-02', cashierId: userId, pharmacyTotal: 1000 });
        const anterior = await sembrarVenta({
            ymd: '2026-11-20',
            cashierId: userId,
            pharmacyTotal: 600,
        });
        await sembrarDevolucion(anterior, '2026-12-03', 200);
        const spy = jest.spyOn(salesRepo, 'getSalesByIds');
        try {
            const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DESPUES });
            expect(bono(period)).toMatchObject({
                amount: 40,
                detail: { refunds: 200, baseAmount: 800 },
            });
            expect(spy).toHaveBeenCalledTimes(1);
            expect(spy.mock.calls[0][0]).toContain(anterior);
        } finally {
            spy.mockRestore();
        }
    });

    it('listSalesByCashier no lee ventas de otros cajeros', async () => {
        const userId = await crearUsuario();
        await sembrarVenta({ ymd: '2026-12-02', cashierId: userId, pharmacyTotal: 10 });
        await sembrarVenta({ ymd: '2026-12-02', cashierId: 'uid-tercero', pharmacyTotal: 20 });
        const window = payroll.resolvePayrollWindow(START, DESPUES.todayYmd);
        const ventas = await salesRepo.listSalesByCashier({
            cashierId: userId,
            from: window.from,
            to: window.to,
        });
        expect(ventas).toHaveLength(1);
        expect(ventas.every((sale) => sale.cashierId === userId)).toBe(true);
    });

    it('el índice sales [cashierId ASC, createdAt ASC] está declarado', () => {
        const { indexes } = JSON.parse(
            fs.readFileSync(path.join(__dirname, '..', '..', 'firestore.indexes.json'), 'utf8'),
        ) as {
            indexes: Array<{
                collectionGroup: string;
                fields: Array<{ fieldPath: string; order?: string }>;
            }>;
        };
        expect(
            indexes.some(
                (index) =>
                    index.collectionGroup === 'sales' &&
                    index.fields.length === 2 &&
                    index.fields[0].fieldPath === 'cashierId' &&
                    index.fields[0].order === 'ASCENDING' &&
                    index.fields[1].fieldPath === 'createdAt' &&
                    index.fields[1].order === 'ASCENDING',
            ),
        ).toBe(true);
    });
});

describe('total, pago y recibo del empleado', () => {
    it('1300 + 980 + 200 − 100 − 500 = 1880; paga 1880 de farmacia, gasta 2380', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarCaso980(userId);
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'bonus', concept: 'Bono', amount: 200 },
            ACTOR,
            DIA_15,
        );
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'deduction', concept: 'Desc', amount: 100 },
            ACTOR,
            DIA_15,
        );
        const period = await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'advance', concept: 'Anticipo', amount: 500 },
            ACTOR,
            DIA_15,
        );
        expect(period.total.projected).toBe(1880);

        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 1880, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        expect(pago).toMatchObject({
            gross: 2380,
            cashToPay: 1880,
            expenseAmount: 2380,
            branch: 'pharmacy',
            userId,
        });
        const retiro = (
            await db().collection('cashMovements').doc(pago.cashMovementId).get()
        ).data();
        expect(retiro).toMatchObject({ type: 'withdrawal', amount: 1880, branch: 'pharmacy' });
        const gasto = (
            await db().collection('accruedExpenses').doc(pago.accruedExpenseId!).get()
        ).data();
        expect(gasto).toMatchObject({
            category: 'salary',
            amount: 2380,
            paidTotal: 2380,
            outstanding: false,
        });

        const preview = await previewReport({
            report: 'recibo-nomina',
            query: { paymentId: pago.id },
            roleSlug: 'admin',
        });
        const conceptos = preview.rows.map((row) => String(row.concept));
        expect(conceptos).toContain('Bono: 5 % de sus ventas de farmacia');
        expect(preview.rows.find((row) => String(row.concept).startsWith('Bono: 5'))?.amount).toBe(
            980,
        );
        expect(conceptos.some((concept) => concept.startsWith('Comisión'))).toBe(false);
        const texto = JSON.stringify(preview).toLowerCase();
        expect(texto).not.toMatch(/rfc|cédula|curp/);
    });

    it('venta tras el pago: drift = 5 % de pharmacyTotal; siguiente quincena igual', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarVenta({ ymd: '2026-12-02', cashierId: userId, pharmacyTotal: 1000 });
        const pago = await payments.payPayrollPeriod(
            memberId,
            START,
            { expectedCashToPay: 1350, cashSessionId: null },
            ACTOR,
            DIA_15,
        );
        const siguienteAntes = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-16',
            todayYmd: '2026-12-31',
        });
        await sembrarVenta({ ymd: '2026-12-15', cashierId: userId, pharmacyTotal: 300 });

        const period = await payroll.getPayrollPeriod(memberId, { anchor: START, ...DIA_15 });
        expect(period.driftSincePayment).toBe(15);
        expect(
            (await db().collection('payrollPayments').doc(pago.id).get()).data()?.cashToPay,
        ).toBe(1350);
        const siguiente = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-16',
            todayYmd: '2026-12-31',
        });
        expect(siguiente.total.projected).toBe(siguienteAntes.total.projected);
    });

    it('anticipo de 3,000 contra 2,380: total −620 y pagar responde 409', async () => {
        const { memberId, userId } = await crearEmpleado();
        await sembrarCaso980(userId);
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'bonus', concept: 'Bono', amount: 200 },
            ACTOR,
            DIA_15,
        );
        await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'deduction', concept: 'Desc', amount: 100 },
            ACTOR,
            DIA_15,
        );
        const period = await payroll.addAdjustment(
            memberId,
            START,
            { kind: 'advance', concept: 'Anticipo', amount: 3000 },
            ACTOR,
            DIA_15,
        );
        expect(period.total.projected).toBe(-620);
        await expect(
            payments.payPayrollPeriod(
                memberId,
                START,
                { expectedCashToPay: -620, cashSessionId: null },
                ACTOR,
                DIA_15,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
    });

    it('un gerente recibe 403 en GET /payroll/:memberId de un empleado', async () => {
        const { memberId } = await crearEmpleado();
        expect((await api.pedir('GET', `/payroll/${memberId}`, 'gerente')).status).toBe(403);
    });
});
