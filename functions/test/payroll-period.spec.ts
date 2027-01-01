import { getCommissionsByProvider } from '../src/services/analytics.service';
import { createPayrollMember } from '../src/services/payroll-members.service';
import * as payroll from '../src/services/payroll.service';
import { payRulesSchema } from '../src/schemas/payroll';
import { db } from '../src/utils/firestore';
import {
    arrancarApi,
    crearDoctorCatalogo,
    horarioEstandar,
    HttpHarness,
    sembrarVenta,
} from './payroll.helpers';

/** SPEC 69: cálculo de la quincena, excepciones por día y ajustes. */

const ACTOR = { userId: 'uid-admin', label: 'admin' };
const DESPUES = { todayYmd: '2026-12-20' };

const crearDoctor = async () => {
    const providerId = await crearDoctorCatalogo();
    const member = await createPayrollMember(
        {
            name: 'Dra. Quincena',
            kind: 'doctor',
            serviceProviderId: providerId,
            payRules: payRulesSchema.parse(horarioEstandar(500, 400)),
            variablePay: [{ type: 'serviceCommissions' }],
        },
        { userId: 'uid-admin' },
    );
    return { memberId: member.id, providerId };
};

let api: HttpHarness;

beforeAll(async () => {
    api = await arrancarApi();
});

afterAll(async () => {
    jest.restoreAllMocks();
    await api.close();
});

describe('base por días', () => {
    it('quincena 2026-12-01…15 sin excepciones: 11 × 500 + 2 × 400 = 6,300', async () => {
        const { memberId } = await crearDoctor();
        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-01',
            ...DESPUES,
        });
        expect(period.window).toEqual({ startYmd: '2026-12-01', endYmd: '2026-12-15', days: 15 });
        expect(period.base.projected).toBe(6300);
        expect(period.base.toDate).toBe(6300);
        expect(period.isPartial).toBe(false);
        expect(period.payment).toBeNull();
    });

    it('16 de noviembre festivo: 6,300 sin trabajarlo; marcado worked (×2), 6,800', async () => {
        const { memberId } = await crearDoctor();
        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-11-20',
            ...DESPUES,
        });
        expect(period.window.startYmd).toBe('2026-11-16');
        expect(period.days[0]).toMatchObject({
            holidayName: expect.any(String),
            worked: false,
            pay: 500,
        });
        expect(period.base.projected).toBe(6300);

        const marcado = await payroll.setDayOverride(
            memberId,
            '2026-11-16',
            '2026-11-16',
            { status: 'worked' },
            ACTOR,
            DESPUES,
        );
        expect(marcado.base.projected).toBe(6800);
    });

    it('anchor = hoy = 2026-12-15: toDate igual a projected; el 16 es otra quincena', async () => {
        const { memberId } = await crearDoctor();
        const hoy = { todayYmd: '2026-12-15' };
        const period = await payroll.getPayrollPeriod(memberId, { anchor: '2026-12-15', ...hoy });
        expect(period.isPartial).toBe(true);
        expect(period.total.toDate).toBe(period.total.projected);

        const siguiente = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-16',
            todayYmd: '2026-12-16',
        });
        expect(siguiente.window.startYmd).toBe('2026-12-16');
        // Un anchor futuro se corrige a hoy.
        const futuro = await payroll.getPayrollPeriod(memberId, { anchor: '2027-01-10', ...hoy });
        expect(futuro.window.startYmd).toBe('2026-12-01');
    });

    it('quincena en curso: los días futuros cuentan en projected, no en toDate', async () => {
        const { memberId } = await crearDoctor();
        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-01',
            todayYmd: '2026-12-01',
        });
        expect(period.base.toDate).toBe(500);
        expect(period.base.projected).toBe(6300);
        expect(period.days[1].isFuture).toBe(true);
    });

    it('domingo 2026-12-06 marcado worked paga la tarifa entre semana: 6,800', async () => {
        const { memberId } = await crearDoctor();
        const period = await payroll.setDayOverride(
            memberId,
            '2026-12-01',
            '2026-12-06',
            { status: 'worked', note: 'Guardia' },
            ACTOR,
            DESPUES,
        );
        expect(period.base.projected).toBe(6800);
        expect(period.days[5]).toMatchObject({
            scheduled: false,
            worked: true,
            pay: 500,
            override: { status: 'worked', note: 'Guardia', byLabel: 'admin' },
        });

        const quitado = await payroll.setDayOverride(
            memberId,
            '2026-12-01',
            '2026-12-06',
            { status: null },
            ACTOR,
            DESPUES,
        );
        expect(quitado.base.projected).toBe(6300);
    });

    it('falta en día laborable resta su pago', async () => {
        const { memberId } = await crearDoctor();
        const period = await payroll.setDayOverride(
            memberId,
            '2026-12-01',
            '2026-12-02',
            { status: 'absent' },
            ACTOR,
            DESPUES,
        );
        expect(period.base.projected).toBe(5800);
    });
});

describe('validaciones de excepciones', () => {
    it('absent sobre un domingo responde 400', async () => {
        const { memberId } = await crearDoctor();
        await expect(
            payroll.setDayOverride(
                memberId,
                '2026-12-01',
                '2026-12-06',
                { status: 'absent' },
                ACTOR,
                DESPUES,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('día fuera de la quincena o inicio inválido responde 400', async () => {
        const { memberId } = await crearDoctor();
        await expect(
            payroll.setDayOverride(
                memberId,
                '2026-12-01',
                '2026-12-16',
                { status: 'absent' },
                ACTOR,
                DESPUES,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
            payroll.setDayOverride(
                memberId,
                '2026-12-02',
                '2026-12-02',
                { status: 'absent' },
                ACTOR,
                DESPUES,
            ),
        ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('quincena pagada: excepción y ajustes responden 409', async () => {
        const { memberId } = await crearDoctor();
        await db()
            .collection('payrollPeriods')
            .doc(`${memberId}_2026-12-01`)
            .set({
                memberId,
                startYmd: '2026-12-01',
                endYmd: '2026-12-15',
                status: 'paid',
                dayOverrides: {},
                adjustments: [{ id: 'a1', kind: 'bonus', concept: 'X', amount: 1 }],
                activePaymentId: 'pago-1',
            });
        await expect(
            payroll.setDayOverride(
                memberId,
                '2026-12-01',
                '2026-12-02',
                { status: 'absent' },
                ACTOR,
                DESPUES,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
        await expect(
            payroll.addAdjustment(
                memberId,
                '2026-12-01',
                { kind: 'bonus', concept: 'Bono', amount: 10 },
                ACTOR,
                DESPUES,
            ),
        ).rejects.toMatchObject({ statusCode: 409 });
        await expect(
            payroll.removeAdjustment(memberId, '2026-12-01', 'a1', DESPUES),
        ).rejects.toMatchObject({ statusCode: 409 });
    });
});

describe('comisiones y ajustes', () => {
    it('la comisión cuadra con /reports/commissions; sin anuladas ni otros doctores', async () => {
        const { memberId, providerId } = await crearDoctor();
        const otro = await crearDoctorCatalogo('Dr. Otro');
        await sembrarVenta({
            ymd: '2026-12-03',
            services: [
                { providerId, net: 500, commissionAmount: 150 },
                {
                    providerId,
                    serviceId: 'srv-proc',
                    serviceName: 'Curación',
                    net: 300,
                    commissionAmount: 60,
                },
                { providerId: otro, net: 500, commissionAmount: 150 },
            ],
        });
        await sembrarVenta({
            ymd: '2026-12-04',
            voided: true,
            services: [{ providerId, net: 500, commissionAmount: 150 }],
        });

        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-01',
            ...DESPUES,
        });
        const window = payroll.resolvePayrollWindow('2026-12-01', DESPUES.todayYmd);
        const reporte = await getCommissionsByProvider({
            providerId,
            from: window.from,
            to: window.to,
        });

        expect(period.variable[0]).toMatchObject({
            type: 'serviceCommissions',
            amount: 210,
            alreadyExpensed: true,
        });
        expect(period.variable[0].amount).toBe(reporte.commissionTotal);
        const detail = period.variable[0].detail as payroll.ServiceCommissionsDetail;
        expect(detail.lines).toHaveLength(2);
        expect(detail.byService).toHaveLength(2);
        expect(detail).toMatchObject({ servicesCount: 2, net: 800, commission: 210 });
        expect(period.days.find((day) => day.date === '2026-12-03')?.hasActivity).toBe(true);
        expect(period.days.find((day) => day.date === '2026-12-04')?.hasActivity).toBe(false);
    });

    it('suma las recetas completas del doctor como renglón "Receta completa"', async () => {
        const { memberId, providerId } = await crearDoctor();
        const otro = await crearDoctorCatalogo('Dr. Otro');
        await sembrarVenta({
            ymd: '2026-12-03',
            pharmacyTotal: 232,
            services: [{ providerId, net: 500, commissionAmount: 150 }],
            prescriptionCommission: { providerId, rate: 5, base: 200, amount: 10 },
        });
        await sembrarVenta({
            ymd: '2026-12-04',
            pharmacyTotal: 116,
            prescriptionCommission: { providerId, rate: 5, base: 100, amount: 5 },
        });
        await sembrarVenta({
            ymd: '2026-12-05',
            voided: true,
            pharmacyTotal: 116,
            prescriptionCommission: { providerId, rate: 5, base: 100, amount: 5 },
        });
        await sembrarVenta({
            ymd: '2026-12-05',
            pharmacyTotal: 116,
            prescriptionCommission: { providerId: otro, rate: 5, base: 100, amount: 5 },
        });

        const period = await payroll.getPayrollPeriod(memberId, {
            anchor: '2026-12-01',
            ...DESPUES,
        });

        expect(period.variable[0]).toMatchObject({ type: 'serviceCommissions', amount: 165 });
        const detail = period.variable[0].detail as payroll.ServiceCommissionsDetail;
        expect(detail).toMatchObject({
            // Los contadores de servicios no mezclan las recetas: su base ya los incluye.
            servicesCount: 1,
            net: 500,
            commission: 165,
            prescriptions: { count: 2, base: 300, commission: 15 },
        });
        const receta = detail.byService.find(
            (entry) => entry.serviceId === payroll.PRESCRIPTION_COMMISSION_SERVICE_ID,
        );
        expect(receta).toMatchObject({
            serviceName: 'Receta completa',
            servicesCount: 2,
            net: 300,
            commission: 15,
        });
        expect(detail.lines.filter((line) => line.kind === 'prescription')).toHaveLength(2);
        expect(period.days.find((day) => day.date === '2026-12-04')?.hasActivity).toBe(true);
    });

    it('bono 300, descuento 100, anticipo 1,000: 6,300 + comisión + 300 − 100 − 1000', async () => {
        const { memberId, providerId } = await crearDoctor();
        await sembrarVenta({
            ymd: '2026-12-05',
            services: [{ providerId, net: 1000, commissionAmount: 250 }],
        });

        await payroll.addAdjustment(
            memberId,
            '2026-12-01',
            { kind: 'bonus', concept: 'Puntualidad', amount: 300 },
            ACTOR,
            DESPUES,
        );
        await payroll.addAdjustment(
            memberId,
            '2026-12-01',
            { kind: 'deduction', concept: 'Uniforme', amount: 100 },
            ACTOR,
            DESPUES,
        );
        const period = await payroll.addAdjustment(
            memberId,
            '2026-12-01',
            { kind: 'advance', concept: 'Anticipo', amount: 1000 },
            ACTOR,
            DESPUES,
        );
        expect(period.adjustments).toMatchObject({ bonuses: 300, deductions: 100, advances: 1000 });
        expect(period.total.projected).toBe(6300 + 250 + 300 - 100 - 1000);

        const sinBono = await payroll.removeAdjustment(
            memberId,
            '2026-12-01',
            period.adjustments.lines[0].id,
            DESPUES,
        );
        expect(sinBono.total.projected).toBe(6300 + 250 - 100 - 1000);
    });
});

describe('acceso por HTTP', () => {
    it('admin 200; gerente 403', async () => {
        const { memberId } = await crearDoctor();
        const admin = await api.pedir('GET', `/payroll/${memberId}`, 'admin');
        expect(admin.status).toBe(200);
        expect(admin.body.data.member.id).toBe(memberId);
        expect((await api.pedir('GET', `/payroll/${memberId}`, 'gerente')).status).toBe(403);
    });

    it('PUT de una excepción con status inválido responde 400', async () => {
        const { memberId } = await crearDoctor();
        const res = await api.pedir(
            'PUT',
            `/payroll/${memberId}/periods/2026-12-01/days/2026-12-02`,
            'admin',
            { status: 'x' },
        );
        expect(res.status).toBe(400);
    });
});
