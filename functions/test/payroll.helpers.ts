import 'reflect-metadata';
import { AddressInfo } from 'net';
import { Server } from 'http';
import * as admin from 'firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { AppModule } from '../src/app.module';
import { createHttpApp } from '../src/common/http-pipeline';
import { SYSTEM_ROLE_DEFINITIONS } from '../src/constants/permissions';
import { createUserProfile } from '../src/repositories/users.repository';
import { RolePermission } from '../src/types';
import { db } from '../src/utils/firestore';

/**
 * App HTTP real (guards, pipes, filtro de errores) contra el emulador, con tokens
 * falsos por perfil. Mismo arnés que `accountant-reports.spec.ts`.
 */
export const PERFILES: Record<string, { slug: string; permissions: RolePermission[] }> = {
    admin: { slug: 'admin', permissions: [] },
    gerente: { slug: 'manager', permissions: SYSTEM_ROLE_DEFINITIONS.manager.permissions },
    nominista: { slug: 'nominista', permissions: [{ area: 'payroll', level: 'read' }] },
    contador: {
        slug: 'accountant',
        permissions: SYSTEM_ROLE_DEFINITIONS.accountant.permissions,
    },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- respuesta JSON libre
type JsonBody = any;

export interface HttpHarness {
    base: string;
    close: () => Promise<void>;
    pedir: (
        metodo: string,
        ruta: string,
        quien?: string,
        body?: unknown,
    ) => Promise<{ status: number; body: JsonBody }>;
}

export const arrancarApi = async (): Promise<HttpHarness> => {
    const sesion = Math.floor(Date.now() / 1000);
    const tokens = new Map<string, Record<string, unknown>>();
    for (const [nombre, perfil] of Object.entries(PERFILES)) {
        const uid = `uid-${nombre}`;
        const roleId = `rol-${nombre}`;
        await createUserProfile(uid, {
            email: `${nombre}@farmajyv.test`,
            displayName: nombre,
            roleId,
            permissionsVersion: 1,
            isActive: true,
        });
        tokens.set(`token-${nombre}`, {
            uid,
            auth_time: sesion,
            roleId,
            roleSlug: perfil.slug,
            roleName: nombre,
            permissions: perfil.permissions,
            permissionsVersion: 1,
        });
    }
    jest.spyOn(admin, 'auth').mockReturnValue({
        verifyIdToken: jest.fn(async (token: string) => {
            const claims = tokens.get(token);
            if (!claims) {
                throw Object.assign(new Error('expired'), { code: 'auth/id-token-expired' });
            }
            return claims;
        }),
    } as unknown as admin.auth.Auth);

    const app = await createHttpApp(AppModule);
    const server: Server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    return {
        base,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
        pedir: async (metodo, ruta, quien = 'admin', body) => {
            const res = await fetch(`${base}${ruta}`, {
                method: metodo,
                headers: {
                    Authorization: `Bearer token-${quien}`,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const text = await res.text();
            return { status: res.status, body: text ? JSON.parse(text) : null };
        },
    };
};

/** Lunes a viernes 11:00–21:00 con 60 min, sábado 13:00–19:30 sin comida. */
export const horarioEstandar = (entreSemana: number, sabado: number) => ({
    schedule: [
        ...[1, 2, 3, 4, 5].map((weekday) => ({
            weekday, start: '11:00', end: '21:00', breakMinutes: 60, dailyPay: entreSemana,
        })),
        { weekday: 6, start: '13:00', end: '19:30', breakMinutes: 0, dailyPay: sabado },
    ],
});

export const crearDoctorCatalogo = async (name = 'Dra. Pruebas'): Promise<string> => {
    const ref = await db().collection('serviceProviders').add({
        name, isActive: true, createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
    });
    return ref.id;
};

/** Mediodía en México (UTC−6) del día dado: cae en ese día de negocio. */
export const mediodia = (ymd: string): Timestamp =>
    Timestamp.fromDate(new Date(`${ymd}T18:00:00Z`));

let folio = 0;

/** Venta mínima directa en Firestore, con lo que leen nómina y comisiones. */
export const sembrarVenta = async (input: {
    ymd: string;
    cashierId?: string;
    pharmacyTotal?: number;
    services?: Array<{
        providerId: string | null;
        serviceId?: string;
        serviceName?: string;
        quantity?: number;
        net: number;
        commissionRate?: number;
        commissionAmount: number;
    }>;
    voided?: boolean;
    /** Comisión por receta completa (`sale.prescriptionCommission`). */
    prescriptionCommission?: { providerId: string; rate: number; base: number; amount: number };
}): Promise<string> => {
    folio += 1;
    const services = (input.services ?? []).map((service) => ({
        kind: 'service',
        serviceId: service.serviceId ?? 'srv-consulta',
        serviceName: service.serviceName ?? 'Consulta',
        providerId: service.providerId,
        providerName: service.providerId ? 'Doctor' : null,
        quantity: service.quantity ?? 1,
        unitPrice: service.net,
        subtotal: service.net,
        discountAmount: 0,
        netAmount: service.net,
        commissionRate: service.commissionRate ?? 30,
        commissionAmount: service.commissionAmount,
    }));
    const servicesTotal = services.reduce((sum, item) => sum + item.netAmount, 0);
    const pharmacyTotal = input.pharmacyTotal ?? 0;
    const at = mediodia(input.ymd);
    const ref = await db().collection('sales').add({
        folio: `V-${String(folio).padStart(6, '0')}`,
        items: services,
        subtotal: pharmacyTotal + servicesTotal,
        discountTotal: 0,
        total: pharmacyTotal + servicesTotal,
        pharmacyTotal,
        servicesTotal,
        commissionTotal: services.reduce((sum, item) => sum + item.commissionAmount, 0),
        paymentMethod: 'cash',
        cashierId: input.cashierId ?? 'uid-cajero',
        cashSessionId: null,
        providerIds: [...new Set([
            ...services.map((item) => item.providerId),
            input.prescriptionCommission?.providerId,
        ].filter(Boolean))],
        prescriptionCommission: input.prescriptionCommission
            ? { providerName: 'Doctor', ...input.prescriptionCommission }
            : null,
        voidedAt: input.voided ? at : null,
        createdAt: at,
        businessAt: at,
    });
    return ref.id;
};
