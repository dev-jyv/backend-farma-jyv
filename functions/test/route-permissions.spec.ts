import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { IS_PUBLIC_KEY } from '../src/modules/identity/decorators/public.decorator';
import {
    ANY_AUTHENTICATED,
    PERMISSION_KEY,
    RequireAnyPermission,
    isAnyOfPermissions,
} from '../src/modules/identity/decorators/require-permission.decorator';
import { PermissionsGuard } from '../src/modules/identity/guards/permissions.guard';
import { AppError } from '../src/utils/errors';
import { AuthUser, RolePermission } from '../src/types';

/**
 * `PermissionsGuard` deniega por defecto: un handler sin `@RequirePermission`,
 * `@AnyAuthenticated` ni `@Public` devuelve 403.
 *
 * Estas pruebas son el trinquete de esa decisión. La primera mitad comprueba el
 * guard en sí; la segunda recorre TODAS las rutas registradas en el grafo de
 * módulos y falla si alguna no declara nada — que era el hueco original: la
 * autorización era opt-in, así que un endpoint nuevo al que se le olvidara el
 * decorador quedaba abierto a cualquier usuario con sesión, con el rol que fuera.
 */

type Handler = (...args: unknown[]) => unknown;

/**
 * Clase de módulo o de controller, que es lo que Nest guarda en sus metadatos.
 * Concreta y no `Function`: el tipo global no dice nada de lo que se construye
 * y deja pasar cualquier cosa invocable.
 */
type ClaseNest = (new (...args: never[]) => object) & { prototype: object };

/** Contexto mínimo: al guard solo le importan handler, clase y `req.authUser`. */
function contextoDe(handler: Handler, clase: object, authUser?: AuthUser): ExecutionContext {
    return {
        getHandler: () => handler,
        getClass: () => clase,
        switchToHttp: () => ({ getRequest: () => ({ authUser }) }),
    } as unknown as ExecutionContext;
}

function usuario(slug: string, permissions: RolePermission[] = []): AuthUser {
    return {
        uid: 'u1',
        email: 'x@y.z',
        role: { id: 'r1', slug, name: slug },
        permissions,
    } as unknown as AuthUser;
}

/** Handler decorado a mano, sin arrancar Nest. */
function conMetadato(valor: unknown, clave = PERMISSION_KEY): Handler {
    const handler: Handler = () => undefined;
    Reflect.defineMetadata(clave, valor, handler);
    return handler;
}

describe('PermissionsGuard', () => {
    const guard = new PermissionsGuard(new Reflector());
    class Cualquiera {}

    it('deniega un handler que no declara nada — el olvido no abre el endpoint', () => {
        const handler: Handler = () => undefined;
        expect(() => guard.canActivate(contextoDe(handler, Cualquiera, usuario('admin')))).toThrow(
            AppError,
        );
        try {
            guard.canActivate(contextoDe(handler, Cualquiera, usuario('admin')));
        } catch (error) {
            expect((error as AppError).statusCode).toBe(403);
        }
    });

    it('deja pasar @Public sin mirar el usuario', () => {
        const handler = conMetadato(true, IS_PUBLIC_KEY);
        expect(guard.canActivate(contextoDe(handler, Cualquiera, undefined))).toBe(true);
    });

    it('deja pasar @AnyAuthenticated a cualquier rol con sesión', () => {
        const handler = conMetadato(ANY_AUTHENTICATED);
        expect(guard.canActivate(contextoDe(handler, Cualquiera, usuario('doctor')))).toBe(true);
    });

    it('exige sesión incluso con @AnyAuthenticated', () => {
        const handler = conMetadato(ANY_AUTHENTICATED);
        try {
            guard.canActivate(contextoDe(handler, Cualquiera, undefined));
            fail('debía lanzar');
        } catch (error) {
            expect((error as AppError).statusCode).toBe(401);
        }
    });

    it('respeta @RequirePermission: concede con el permiso y niega sin él', () => {
        const handler = conMetadato({ area: 'expenses', level: 'read' });
        const conPermiso = usuario('manager', [{ area: 'expenses', level: 'read' }]);
        const sinPermiso = usuario('cashier', [{ area: 'sales', level: 'read' }]);

        expect(guard.canActivate(contextoDe(handler, Cualquiera, conPermiso))).toBe(true);
        try {
            guard.canActivate(contextoDe(handler, Cualquiera, sinPermiso));
            fail('debía lanzar');
        } catch (error) {
            expect((error as AppError).statusCode).toBe(403);
        }
    });

    describe('@RequireAnyPermission (SPEC 45)', () => {
        const handler = conMetadato({
            anyOf: [
                { area: 'dashboard', level: 'read' },
                { area: 'reportDownloads', level: 'read' },
            ],
        });
        const codigo = (authUser: AuthUser): number | 'pasa' => {
            try {
                guard.canActivate(contextoDe(handler, Cualquiera, authUser));
                return 'pasa';
            } catch (error) {
                return (error as AppError).statusCode;
            }
        };

        it('deja pasar con cualquiera de las opciones', () => {
            expect(codigo(usuario('analista', [{ area: 'dashboard', level: 'read' }])))
                .toBe('pasa');
            expect(codigo(usuario('accountant', [{ area: 'reportDownloads', level: 'read' }])))
                .toBe('pasa');
            // `write` implica `read`, igual que en `@RequirePermission`.
            expect(codigo(usuario('x', [{ area: 'reportDownloads', level: 'write' }])))
                .toBe('pasa');
            expect(codigo(usuario('admin'))).toBe('pasa');
        });

        it('niega a quien no cumple ninguna', () => {
            expect(codigo(usuario('manager', [{ area: 'sales', level: 'write' }]))).toBe(403);
            expect(codigo(usuario('cashier', []))).toBe(403);
        });

        it('exige sesión', () => {
            try {
                guard.canActivate(contextoDe(handler, Cualquiera, undefined));
                fail('debía lanzar');
            } catch (error) {
                expect((error as AppError).statusCode).toBe(401);
            }
        });

        it('una lista vacía no deja pasar a nadie, ni al admin', () => {
            const vacio = conMetadato({ anyOf: [] });
            for (const slug of ['manager', 'admin']) {
                expect(() => guard.canActivate(contextoDe(vacio, Cualquiera, usuario(slug))))
                    .toThrow(AppError);
            }
        });

        it('el decorador no acepta cero opciones y guarda la forma { anyOf }', () => {
            expect(() => RequireAnyPermission()).toThrow();
            expect(isAnyOfPermissions({ anyOf: [] })).toBe(true);
            expect(isAnyOfPermissions({ area: 'sales', level: 'read' })).toBe(false);
            expect(isAnyOfPermissions(ANY_AUTHENTICATED)).toBe(false);
        });
    });
});

/** Recorre `imports` recursivamente y junta todos los `controllers`. */
function controllersDelGrafo(root: object): ClaseNest[] {
    const vistos = new Set<object>();
    const controllers: ClaseNest[] = [];

    const visitar = (modulo: unknown) => {
        if (typeof modulo !== 'function' || vistos.has(modulo)) {
            return;
        }
        vistos.add(modulo);
        const declarados =
            (Reflect.getMetadata('controllers', modulo) as ClaseNest[]) ?? [];
        for (const controller of declarados) {
            if (!controllers.includes(controller)) {
                controllers.push(controller);
            }
        }
        for (const importado of (Reflect.getMetadata('imports', modulo) as unknown[]) ?? []) {
            visitar(importado);
        }
    };

    visitar(root);
    return controllers;
}

/** Handlers HTTP de un controller: los que Nest marcó con path y método. */
function rutasDe(controller: ClaseNest): { nombre: string; handler: Handler }[] {
    const proto = controller.prototype as Record<string, Handler>;
    return Object.getOwnPropertyNames(proto)
        .filter((nombre) => nombre !== 'constructor')
        .filter((nombre) => {
            const handler = proto[nombre];
            return (
                typeof handler === 'function' &&
                Reflect.getMetadata(PATH_METADATA, handler) !== undefined &&
                Reflect.getMetadata(METHOD_METADATA, handler) !== undefined
            );
        })
        .map((nombre) => ({ nombre, handler: proto[nombre] }));
}

describe('cobertura de autorización de las rutas', () => {
    const reflector = new Reflector();
    const controllers = controllersDelGrafo(AppModule);

    it('encuentra los controllers del grafo de módulos', () => {
        // Si esto baja de golpe es que el recorrido dejó de ver módulos y el
        // resto de la prueba estaría pasando en vacío.
        expect(controllers.length).toBeGreaterThanOrEqual(20);
    });

    it('toda ruta declara @RequirePermission, @AnyAuthenticated o @Public', () => {
        const sinDeclarar: string[] = [];

        for (const controller of controllers) {
            for (const { nombre, handler } of rutasDe(controller)) {
                const permiso = reflector.getAllAndOverride(PERMISSION_KEY, [handler, controller]);
                const publico = reflector.getAllAndOverride(IS_PUBLIC_KEY, [handler, controller]);
                if (permiso === undefined && !publico) {
                    sinDeclarar.push(`${controller.name}.${nombre}`);
                }
            }
        }

        expect(sinDeclarar).toEqual([]);
    });

    it('solo las descargas de reportes y el abono a factura usan @RequireAnyPermission', () => {
        // Una ruta "esta área o aquella" es más ancha que una de un área: cada
        // una nueva tiene que ser una decisión consciente, como los @Public.
        const conVarias: string[] = [];
        for (const controller of controllers) {
            for (const { nombre, handler } of rutasDe(controller)) {
                const permiso = reflector.getAllAndOverride(PERMISSION_KEY, [handler, controller]);
                if (isAnyOfPermissions(permiso)) {
                    const areas = permiso.anyOf.map((p) => `${p.area}:${p.level}`).join('|');
                    conVarias.push(`${controller.name}.${nombre} ${areas}`);
                }
            }
        }
        expect(conVarias.sort()).toEqual([
            // SPEC 72: el cajero abona desde el mostrador con `pos:write`; el
            // controlador limita ese camino al efectivo de su turno o a tarjeta.
            'InvoicesController.addPayment invoices:write|pos:write',
            'ReportExportsController.download ' +
                'dashboard:read|reportDownloads:read|inventory:write',
        ]);
    });

    it('los únicos endpoints @Public son los esperados', () => {
        // Un `@Public()` nuevo tiene que ser una decisión consciente: cada uno
        // de estos se defiende por su cuenta (secreto de despliegue con
        // `timingSafeEqual`, o firma HMAC del webhook).
        const publicos: string[] = [];
        for (const controller of controllers) {
            for (const { nombre, handler } of rutasDe(controller)) {
                if (reflector.getAllAndOverride(IS_PUBLIC_KEY, [handler, controller])) {
                    publicos.push(`${controller.name}.${nombre}`);
                }
            }
        }

        expect(publicos.sort()).toEqual([
            'HealthController.getHealth',
            'InternalController.migrateRoles',
            'InternalController.triggerDailyReport',
            'InternalController.triggerInventoryAlerts',
            'InternalController.triggerMonthlyReport',
            'PaymentsController.webhook',
        ]);
    });
});
