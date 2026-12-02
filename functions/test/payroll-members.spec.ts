import { SYSTEM_ROLE_DEFINITIONS } from '../src/constants/permissions';
import * as rolesRepo from '../src/repositories/roles.repository';
import { payrollMemberSchema } from '../src/schemas/payroll';
import { seedSystemRoles } from '../src/services/roles.service';
import { db } from '../src/utils/firestore';
import { lftHolidays } from '../src/utils/holidays';
import { arrancarApi, crearDoctorCatalogo, horarioEstandar, HttpHarness } from './payroll.helpers';

/**
 * SPEC 68: integrantes de nómina, reglas de pago por día, festivos y el área
 * `payroll` (solo admin).
 */

const dia = (overrides: Record<string, unknown> = {}) => ({
    weekday: 1,
    start: '11:00',
    end: '21:00',
    breakMinutes: 60,
    dailyPay: 500,
    ...overrides,
});

const doctor = (overrides: Record<string, unknown> = {}) => ({
    name: 'Dra. Ana',
    kind: 'doctor',
    serviceProviderId: 'prov-1',
    payRules: { schedule: [dia()] },
    variablePay: [{ type: 'serviceCommissions' }],
    ...overrides,
});

let api: HttpHarness;

beforeAll(async () => {
    api = await arrancarApi();
});

afterAll(async () => {
    jest.restoreAllMocks();
    await api.close();
});

describe('payrollMemberSchema', () => {
    it.each([
        ['end <= start', { schedule: [dia({ start: '12:00', end: '12:00' })] }],
        ['turno que cruza la medianoche', { schedule: [dia({ start: '22:00', end: '02:00' })] }],
        [
            'breakMinutes >= turno',
            { schedule: [dia({ start: '11:00', end: '12:00', breakMinutes: 60 })] },
        ],
        ['weekday repetido', { schedule: [dia(), dia({ dailyPay: 400 })] }],
        ['dailyPay con tres decimales', { schedule: [dia({ dailyPay: 1.234 })] }],
        [
            'workedMultiplier fuera de 1..3',
            { schedule: [dia()], holidayPolicy: { workedMultiplier: 4 } },
        ],
    ])('rechaza %s', (_caso, payRules) => {
        expect(payrollMemberSchema.safeParse(doctor({ payRules })).success).toBe(false);
    });

    it('rechaza un doctor sin serviceProviderId', () => {
        expect(payrollMemberSchema.safeParse(doctor({ serviceProviderId: null })).success).toBe(
            false,
        );
    });

    it('rechaza un type de pago variable desconocido', () => {
        const result = payrollMemberSchema.safeParse(
            doctor({ variablePay: [{ type: 'propinas' }] }),
        );
        expect(result.success).toBe(false);
    });

    it('sin holidayPolicy pone workedMultiplier 2 y acepta dailyPay 0', () => {
        const result = payrollMemberSchema.parse(
            doctor({ payRules: { schedule: [dia({ dailyPay: 0 })] } }),
        );
        expect(result.payRules?.holidayPolicy).toEqual({ workedMultiplier: 2 });
    });
});

describe('días LFT', () => {
    it('2026 incluye los lunes de febrero, marzo y noviembre', () => {
        const fechas = lftHolidays(2026).map((day) => day.date);
        expect(fechas).toEqual(expect.arrayContaining(['2026-02-02', '2026-03-16', '2026-11-16']));
        expect(fechas).not.toContain('2026-10-01');
        expect(fechas).toHaveLength(7);
    });

    it('2030 incluye la transmisión del Ejecutivo (1 de octubre)', () => {
        expect(lftHolidays(2030).map((day) => day.date)).toContain('2030-10-01');
    });
});

describe('API de integrantes', () => {
    it('crea un doctor y guarda workedMultiplier 2 si no viene', async () => {
        const providerId = await crearDoctorCatalogo();
        const res = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({
                serviceProviderId: providerId,
                payRules: horarioEstandar(500, 400),
            }),
        );
        expect(res.status).toBe(201);
        expect(res.body.data.payRules.holidayPolicy).toEqual({ workedMultiplier: 2 });
        expect(res.body.data.isActive).toBe(true);

        const doc = await db().collection('payrollMembers').doc(res.body.data.id).get();
        expect(doc.data()?.payRules.holidayPolicy.workedMultiplier).toBe(2);
    });

    it('workedMultiplier fuera de 1..3 responde 400', async () => {
        const providerId = await crearDoctorCatalogo();
        const res = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({
                serviceProviderId: providerId,
                payRules: { schedule: [dia()], holidayPolicy: { workedMultiplier: 0.5 } },
            }),
        );
        expect(res.status).toBe(400);
    });

    it('variablePay desconocido o serviceCommissions fuera de doctor responden 400', async () => {
        const desconocido = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({
                variablePay: [{ type: 'propinas' }],
            }),
        );
        expect(desconocido.status).toBe(400);

        const noDoctor = await api.pedir('POST', '/payroll-members', 'admin', {
            name: 'Empleado',
            kind: 'employee',
            serviceProviderId: null,
            payRules: null,
            variablePay: [{ type: 'serviceCommissions' }],
        });
        expect(noDoctor.status).toBe(400);
    });

    it('un segundo integrante activo del mismo doctor responde 409; inactivo libera', async () => {
        const providerId = await crearDoctorCatalogo();
        const primero = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({ serviceProviderId: providerId }),
        );
        expect(primero.status).toBe(201);
        const segundo = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({ serviceProviderId: providerId }),
        );
        expect(segundo.status).toBe(409);

        const baja = await api.pedir('PATCH', `/payroll-members/${primero.body.data.id}`, 'admin', {
            isActive: false,
        });
        expect(baja.status).toBe(200);
        const tercero = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({ serviceProviderId: providerId }),
        );
        expect(tercero.status).toBe(201);
    });

    it('un doctor del catálogo inexistente responde 400', async () => {
        const res = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({ serviceProviderId: 'no-existe' }),
        );
        expect(res.status).toBe(400);
    });

    it('PATCH audita el valor anterior y el nuevo', async () => {
        const providerId = await crearDoctorCatalogo();
        const alta = await api.pedir(
            'POST',
            '/payroll-members',
            'admin',
            doctor({ serviceProviderId: providerId }),
        );
        const id = alta.body.data.id;
        const res = await api.pedir('PATCH', `/payroll-members/${id}`, 'admin', {
            name: 'Dra. Ana María',
        });
        expect(res.status).toBe(200);
        expect(res.body.data.name).toBe('Dra. Ana María');

        const logs = await db()
            .collection('auditLogs')
            .where('entityId', '==', id)
            .where('action', '==', 'payrollMember.updated')
            .get();
        expect(logs.docs[0].data().changes.name).toEqual({
            before: 'Dra. Ana',
            after: 'Dra. Ana María',
        });
    });

    it('GET lista completa para admin; gerente 403; rol con payroll:read 200', async () => {
        expect((await api.pedir('GET', '/payroll-members', 'admin')).status).toBe(200);
        expect((await api.pedir('GET', '/payroll-members', 'gerente')).status).toBe(403);
        expect((await api.pedir('GET', '/payroll-members', 'nominista')).status).toBe(200);
        // Solo lectura: no escribe.
        expect((await api.pedir('POST', '/payroll-members', 'nominista', doctor())).status).toBe(
            403,
        );
    });
});

describe('calendario de festivos', () => {
    it('GET de un año sin documento devuelve LFT con persisted false y no escribe', async () => {
        const res = await api.pedir('GET', '/holiday-calendars/2027', 'admin');
        expect(res.status).toBe(200);
        expect(res.body.data.persisted).toBe(false);
        expect(res.body.data.days).toEqual(lftHolidays(2027));
        expect((await db().collection('holidayCalendars').doc('2027').get()).exists).toBe(false);
    });

    it('PUT persiste la lista completa; día repetido o de otro año 400', async () => {
        const days = [
            { date: '2028-01-01', name: 'Año Nuevo', source: 'lft' },
            { date: '2028-06-04', name: 'Elecciones', source: 'manual' },
        ];
        const ok = await api.pedir('PUT', '/holiday-calendars/2028', 'admin', { days });
        expect(ok.status).toBe(200);
        const leido = await api.pedir('GET', '/holiday-calendars/2028', 'admin');
        expect(leido.body.data).toEqual({ year: 2028, days, persisted: true });

        const repetido = await api.pedir('PUT', '/holiday-calendars/2028', 'admin', {
            days: [days[0], days[0]],
        });
        expect(repetido.status).toBe(400);
        const otroAnio = await api.pedir('PUT', '/holiday-calendars/2028', 'admin', {
            days: [{ date: '2029-01-01', name: 'X' }],
        });
        expect(otroAnio.status).toBe(400);
    });
});

describe('área payroll en roles', () => {
    it('seedSystemRoles le da payroll:write al admin', async () => {
        await seedSystemRoles();
        const adminRole = await rolesRepo.getRoleBySlug('admin');
        expect(adminRole?.permissions).toContainEqual({ area: 'payroll', level: 'write' });
    });

    it('gerente, cajero, doctor y contador no la tienen', () => {
        for (const slug of ['manager', 'cashier', 'doctor', 'accountant'] as const) {
            expect(
                SYSTEM_ROLE_DEFINITIONS[slug].permissions.some((p) => p.area === 'payroll'),
            ).toBe(false);
        }
    });
});
