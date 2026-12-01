import { z } from 'zod';
import { isoDate, money, positiveMoney } from './common';

/**
 * Nómina quincenal (SPEC 68). Las reglas cruzadas (tipo ↔ doctor ↔ pago variable)
 * viven en `payrollMemberIssues` para que el alta (aquí) y el `PATCH` (sobre el
 * integrante ya fusionado, en el servicio) apliquen exactamente lo mismo.
 */

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'La hora debe tener formato HH:mm');

const minutesOf = (value: string): number => {
    const [hours, minutes] = value.split(':').map(Number);
    return hours * 60 + minutes;
};

const scheduleDaySchema = z.object({
    weekday: z.number().int().min(1).max(7),
    start: hhmm,
    end: hhmm,
    breakMinutes: z.number().int().min(0),
    dailyPay: money,
});

export const DEFAULT_WORKED_MULTIPLIER = 2;

export const payRulesSchema = z
    .object({
        schedule: z.array(scheduleDaySchema).max(7, 'El horario tiene como máximo 7 días'),
        holidayPolicy: z
            .object({
                workedMultiplier: z
                    .number()
                    .finite()
                    .min(1, 'El pago del festivo trabajado va de 1 a 3 veces')
                    .max(3, 'El pago del festivo trabajado va de 1 a 3 veces'),
            })
            .optional(),
    })
    .superRefine((rules, ctx) => {
        const seen = new Set<number>();
        rules.schedule.forEach((day, index) => {
            if (seen.has(day.weekday)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'Día de la semana repetido en el horario',
                    path: ['schedule', index, 'weekday'],
                });
            }
            seen.add(day.weekday);
            const shift = minutesOf(day.end) - minutesOf(day.start);
            if (shift <= 0) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'La salida debe ser posterior a la entrada (sin cruzar la medianoche)',
                    path: ['schedule', index, 'end'],
                });
            } else if (day.breakMinutes >= shift) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: 'Los minutos de comida deben ser menores que el turno',
                    path: ['schedule', index, 'breakMinutes'],
                });
            }
        });
    })
    .transform((rules) => ({
        schedule: [...rules.schedule].sort((a, b) => a.weekday - b.weekday),
        holidayPolicy: {
            workedMultiplier: rules.holidayPolicy?.workedMultiplier ?? DEFAULT_WORKED_MULTIPLIER,
        },
    }));

/** Un `type` desconocido no entra en la unión: 400. */
export const variablePayComponentSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('serviceCommissions') }),
    /** Porcentaje 0..100 con hasta dos decimales, como `defaultCommissionRate` (SPEC 71). */
    z.object({
        type: z.literal('salesPercent'),
        rate: z.number().finite().min(0).max(100)
            .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-9, {
                message: 'El porcentaje debe tener máximo 2 decimales',
            }),
    }),
]);

export const payrollMemberKindSchema = z.enum(['doctor', 'employee']);

const memberName = z.string().trim()
    .min(1, 'El nombre es obligatorio')
    .max(120, 'El nombre no puede superar 120 caracteres');

/** Reglas cruzadas del integrante; vacío = válido. */
export const payrollMemberIssues = (member: {
    kind: string;
    serviceProviderId?: string | null;
    userId?: string | null;
    variablePay?: Array<{ type: string }>;
}): Array<{ path: string; message: string }> => {
    const issues: Array<{ path: string; message: string }> = [];
    if (member.kind === 'doctor') {
        if (!member.serviceProviderId) {
            issues.push({
                path: 'serviceProviderId',
                message: 'Un integrante de tipo doctor requiere el doctor del catálogo',
            });
        }
        if (member.userId) {
            issues.push({ path: 'userId', message: 'Un doctor no se liga a un usuario' });
        }
    }
    if (member.kind === 'employee') {
        if (!member.userId) {
            issues.push({ path: 'userId', message: 'Un empleado requiere su usuario del sistema' });
        }
        if (member.serviceProviderId) {
            issues.push({
                path: 'serviceProviderId',
                message: 'Un empleado no se liga a un doctor del catálogo',
            });
        }
    }
    const variablePay = member.variablePay ?? [];
    for (const component of variablePay) {
        if (component.type === 'serviceCommissions' && member.kind !== 'doctor') {
            issues.push({
                path: 'variablePay',
                message: 'Las comisiones de servicios solo aplican a un doctor',
            });
        }
        if (component.type === 'salesPercent' && member.kind !== 'employee') {
            issues.push({
                path: 'variablePay',
                message: 'El porcentaje de ventas solo aplica a un empleado',
            });
        }
    }
    if (variablePay.filter((component) => component.type === 'salesPercent').length > 1) {
        issues.push({ path: 'variablePay', message: 'Solo se permite un porcentaje de ventas' });
    }
    return issues;
};

const addIssues = (
    issues: Array<{ path: string; message: string }>,
    ctx: z.RefinementCtx,
): void => {
    for (const issue of issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message, path: [issue.path] });
    }
};

export const payrollMemberSchema = z
    .object({
        name: memberName,
        kind: payrollMemberKindSchema,
        serviceProviderId: z.string().trim().min(1).nullable().optional(),
        userId: z.string().trim().min(1).nullable().optional(),
        payRules: payRulesSchema.nullable(),
        variablePay: z.array(variablePayComponentSchema).default([]),
    })
    .superRefine((data, ctx) => addIssues(payrollMemberIssues(data), ctx));

/** Las reglas cruzadas se validan en el servicio, contra el integrante ya fusionado. */
export const updatePayrollMemberSchema = z
    .object({
        name: memberName.optional(),
        kind: payrollMemberKindSchema.optional(),
        serviceProviderId: z.string().trim().min(1).nullable().optional(),
        userId: z.string().trim().min(1).nullable().optional(),
        payRules: payRulesSchema.nullable().optional(),
        variablePay: z.array(variablePayComponentSchema).optional(),
        isActive: z.boolean().optional(),
    })
    .refine(
        (data) => Object.values(data).some((value) => value !== undefined),
        { message: 'Envía al menos un campo para actualizar' },
    );

export const holidayCalendarSchema = z
    .object({
        days: z
            .array(z.object({
                date: isoDate,
                name: z.string().trim().min(1, 'El nombre es obligatorio').max(80),
                source: z.enum(['lft', 'manual']).default('manual'),
            }))
            .max(60),
    })
    .superRefine((data, ctx) => {
        const seen = new Set<string>();
        data.days.forEach((day, index) => {
            if (seen.has(day.date)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Día repetido en el calendario: ${day.date}`,
                    path: ['days', index, 'date'],
                });
            }
            seen.add(day.date);
        });
    });

export const holidayYearParamSchema = z.object({
    year: z.coerce.number().int().min(2000, 'Año inválido').max(2100, 'Año inválido'),
});

/* ── Quincena (SPEC 69) ───────────────────────────────────────────────── */

export const payrollMemberParamSchema = z.object({ memberId: z.string().trim().min(1) });

export const payrollPeriodQuerySchema = z.object({ anchor: isoDate.optional() });

export const payrollPeriodParamSchema = z.object({
    memberId: z.string().trim().min(1),
    startYmd: isoDate,
});

export const payrollDayParamSchema = payrollPeriodParamSchema.extend({ date: isoDate });

export const payrollAdjustmentParamSchema = payrollPeriodParamSchema.extend({
    id: z.string().trim().min(1),
});

const optionalNote = z.string().trim().max(300).nullable().optional();

export const payrollDayOverrideSchema = z.object({
    /** `null` quita la excepción. */
    status: z.enum(['absent', 'worked']).nullable(),
    note: optionalNote,
});

export const payrollAdjustmentSchema = z.object({
    kind: z.enum(['bonus', 'deduction', 'advance']),
    concept: z.string().trim().min(1, 'El concepto es obligatorio')
        .max(120, 'El concepto no puede superar 120 caracteres'),
    amount: positiveMoney,
    note: optionalNote,
});

/* ── Pago (SPEC 70) ───────────────────────────────────────────────────── */

export const payrollPaySchema = z.object({
    /** Lo que mostró la pantalla; si el servidor recalcula otra cosa, 409. */
    expectedCashToPay: z.number().finite(),
    /** Turno abierto de cuyo cajón sale el efectivo; `null` = caja sin turno de la rama. */
    cashSessionId: z.string().trim().min(1).nullable(),
    note: optionalNote,
});

export const payrollVoidSchema = z.object({
    reason: z.string().trim().min(5, 'El motivo debe tener al menos 5 caracteres')
        .max(300, 'El motivo no puede superar 300 caracteres'),
});

export const payrollPaymentsQuerySchema = z.object({
    memberId: z.string().trim().min(1),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
});
