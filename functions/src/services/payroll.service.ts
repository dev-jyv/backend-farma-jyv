import {
    HolidayDay,
    PayrollAdjustment,
    PayrollAdjustmentKind,
    PayrollDayOverride,
    PayrollDayStatus,
    PayrollMember,
    PayrollMemberKind,
    PayrollPayment,
    PayrollPeriodDoc,
    isSaleServiceItem,
    saleBusinessAt,
} from '../types';
import { badRequest, conflict, notFound } from '../utils/errors';
import { db, now } from '../utils/firestore';
import { fromCents, toCents } from '../utils/taxes';
import { addDaysYmd, getZonedYmd } from '../utils/timezone';
import * as returnsRepo from '../repositories/sale-returns.repository';
import * as salesRepo from '../repositories/sales.repository';
import * as usersRepo from '../repositories/users.repository';
import * as membersRepo from '../repositories/payroll-members.repository';
import * as periodsRepo from '../repositories/payroll-periods.repository';
import * as paymentsRepo from '../repositories/payroll-payments.repository';
import { fortnightStart, windowOf } from './business-summary.service';
import { getHolidayCalendar } from './payroll-members.service';
import { REPORTS_TIME_ZONE } from './sales-reports.service';

/**
 * Nómina quincenal (SPEC 69): días, festivos, base por días, pago variable,
 * ajustes y total de un integrante en una quincena (1–15 / 16–fin de mes, las
 * mismas de `business-summary`). Todo el dinero se suma en centavos.
 */

/* ── Pago variable: un calculador por `type` ─────────────────────────────── */

export interface VariablePayContext {
    member: PayrollMember;
    /** Ventana de la quincena completa (`windowOf`), por fecha de negocio. */
    window: { startYmd: string; endYmd: string; from: string; to: string };
    /** Componente tal como está en `member.variablePay`. */
    component: { type: string } & Record<string, unknown>;
}

export interface VariablePayResult {
    type: string;
    amountCents: number;
    /** `true` si ya pega en resultados por otro lado (SPEC 70 no lo vuelve a gastar). */
    alreadyExpensed: boolean;
    detail: unknown;
    /** Días (`YYYY-MM-DD`) con actividad del integrante; alimentan las señales. */
    activeDates: string[];
}

export interface ServiceCommissionsDetail {
    /** Solo servicios: las recetas completas van en `prescriptions`. */
    servicesCount: number;
    /** Neto cobrado por servicios. No incluye la base de las recetas (sería doble conteo). */
    net: number;
    /** Comisión total a pagar: servicios + recetas completas. */
    commission: number;
    prescriptions: { count: number; base: number; commission: number };
    byService: Array<{
        serviceId: string;
        serviceName: string;
        servicesCount: number;
        net: number;
        commission: number;
    }>;
    lines: Array<{
        saleId: string;
        folio: string;
        businessAt: string;
        cashierName: string | null;
        serviceName: string;
        quantity: number;
        net: number;
        commissionRate: number;
        commission: number;
        /** `prescription` = comisión por receta completa (base = total de la venta). */
        kind?: 'service' | 'prescription';
    }>;
}

/** Id y nombre con que la receta completa aparece en `byService`. */
export const PRESCRIPTION_COMMISSION_SERVICE_ID = 'prescription';
export const PRESCRIPTION_COMMISSION_LABEL = 'Receta completa';

/** Mismo neto que `getCommissionsByProvider` (`analytics.service.ts`). */
const serviceNetCents = (item: { netAmount?: number; subtotal: number; discountAmount: number }) =>
    toCents(item.netAmount ?? item.subtotal - item.discountAmount);

/** Nombre de cada uid; `getUserProfile` cachea por proceso. */
export const resolveNames = async (uids: string[]): Promise<Map<string, string>> => {
    const unique = [...new Set(uids.filter(Boolean))];
    const profiles = await Promise.all(unique.map((uid) => usersRepo.getUserProfile(uid)));
    const names = new Map<string, string>();
    unique.forEach((uid, index) => {
        const name = profiles[index]?.displayName || profiles[index]?.email;
        if (name) names.set(uid, name);
    });
    return names;
};

/**
 * Comisiones de servicios del doctor: misma consulta y misma regla que
 * `GET /reports/commissions?providerId=` (anuladas fuera, solo sus partidas).
 * Suma también sus recetas completas (`sale.prescriptionCommission`): la venta
 * lo lleva en `providerIds`, así que sale en la misma consulta.
 */
const serviceCommissions = async (ctx: VariablePayContext): Promise<VariablePayResult> => {
    const providerId = ctx.member.serviceProviderId;
    const sales = providerId
        ? await salesRepo.listSalesByProvider({
            providerId,
            from: ctx.window.from,
            to: ctx.window.to,
            byBusinessDate: true,
        })
        : [];
    const names = await resolveNames(sales.map((sale) => sale.cashierId));

    const lines: ServiceCommissionsDetail['lines'] = [];
    const byService = new Map<string, {
        serviceId: string; serviceName: string; servicesCount: number;
        netCents: number; commissionCents: number;
    }>();
    const activeDates = new Set<string>();
    let servicesCount = 0;
    let netCents = 0;
    let commissionCents = 0;
    const prescriptions = { count: 0, baseCents: 0, commissionCents: 0 };

    const ordered = [...sales].sort((a, b) =>
        saleBusinessAt(a).toMillis() - saleBusinessAt(b).toMillis());
    for (const sale of ordered) {
        const businessAt = saleBusinessAt(sale);
        const rx = sale.prescriptionCommission;
        if (rx && rx.providerId === providerId) {
            const rxNet = toCents(rx.base);
            const rxCommission = toCents(rx.amount);
            prescriptions.count += 1;
            prescriptions.baseCents += rxNet;
            prescriptions.commissionCents += rxCommission;
            commissionCents += rxCommission;
            activeDates.add(getZonedYmd(businessAt.toMillis(), REPORTS_TIME_ZONE));
            lines.push({
                saleId: sale.id,
                folio: sale.folio,
                businessAt: businessAt.toDate().toISOString(),
                cashierName: names.get(sale.cashierId) ?? null,
                serviceName: PRESCRIPTION_COMMISSION_LABEL,
                quantity: 1,
                net: fromCents(rxNet),
                commissionRate: rx.rate,
                commission: fromCents(rxCommission),
                kind: 'prescription',
            });
            const entry = byService.get(PRESCRIPTION_COMMISSION_SERVICE_ID) ?? {
                serviceId: PRESCRIPTION_COMMISSION_SERVICE_ID,
                serviceName: PRESCRIPTION_COMMISSION_LABEL,
                servicesCount: 0,
                netCents: 0,
                commissionCents: 0,
            };
            entry.servicesCount += 1;
            entry.netCents += rxNet;
            entry.commissionCents += rxCommission;
            byService.set(PRESCRIPTION_COMMISSION_SERVICE_ID, entry);
        }
        for (const item of sale.items.filter(isSaleServiceItem)) {
            if (item.providerId !== providerId) {
                continue;
            }
            const itemNet = serviceNetCents(item);
            const itemCommission = toCents(item.commissionAmount);
            servicesCount += item.quantity;
            netCents += itemNet;
            commissionCents += itemCommission;
            activeDates.add(getZonedYmd(businessAt.toMillis(), REPORTS_TIME_ZONE));
            lines.push({
                saleId: sale.id,
                folio: sale.folio,
                businessAt: businessAt.toDate().toISOString(),
                cashierName: names.get(sale.cashierId) ?? null,
                serviceName: item.serviceName,
                quantity: item.quantity,
                net: fromCents(itemNet),
                commissionRate: item.commissionRate,
                commission: fromCents(itemCommission),
            });
            const entry = byService.get(item.serviceId) ?? {
                serviceId: item.serviceId,
                serviceName: item.serviceName,
                servicesCount: 0,
                netCents: 0,
                commissionCents: 0,
            };
            entry.servicesCount += item.quantity;
            entry.netCents += itemNet;
            entry.commissionCents += itemCommission;
            byService.set(item.serviceId, entry);
        }
    }

    const detail: ServiceCommissionsDetail = {
        servicesCount,
        net: fromCents(netCents),
        commission: fromCents(commissionCents),
        prescriptions: {
            count: prescriptions.count,
            base: fromCents(prescriptions.baseCents),
            commission: fromCents(prescriptions.commissionCents),
        },
        byService: [...byService.values()]
            .sort((a, b) => b.commissionCents - a.commissionCents)
            .map((entry) => ({
                serviceId: entry.serviceId,
                serviceName: entry.serviceName,
                servicesCount: entry.servicesCount,
                net: fromCents(entry.netCents),
                commission: fromCents(entry.commissionCents),
            })),
        lines,
    };
    return {
        type: 'serviceCommissions',
        amountCents: commissionCents,
        // La comisión ya pega en resultados desde la venta (`accounting.service.ts`).
        alreadyExpensed: true,
        detail,
        activeDates: [...activeDates],
    };
};

export interface SalesPercentDetail {
    rate: number;
    salesCount: number;
    sales: number;
    refunds: number;
    baseAmount: number;
    negativeBase: boolean;
    byDay: Array<{ date: string; salesCount: number; amount: number }>;
    returns: Array<{
        returnId: string;
        returnFolio: string;
        saleFolio: string;
        createdAt: string;
        amount: number;
    }>;
    /** Devoluciones cuya venta original no se encontró o está anulada; no restan. */
    unmatchedReturns: number;
}

/**
 * Bono del empleado (SPEC 71): `rate` % de lo que cobró de farmacia (con IVA)
 * en la quincena por fecha de negocio, menos las devoluciones de la quincena
 * cuya venta original cobró él. Las anuladas nunca cuentan.
 */
const salesPercent = async (ctx: VariablePayContext): Promise<VariablePayResult> => {
    const rate = Number(ctx.component.rate ?? 0);
    const cashierId = ctx.member.userId;
    const [cashierSales, returns] = await Promise.all([
        cashierId
            ? salesRepo.listSalesByCashier({
                cashierId,
                from: ctx.window.from,
                to: ctx.window.to,
                byBusinessDate: true,
                includeVoided: true,
            })
            : Promise.resolve([]),
        returnsRepo.listSaleReturns({ from: ctx.window.from, to: ctx.window.to }),
    ]);

    let salesCents = 0;
    let salesCount = 0;
    const byDay = new Map<string, { salesCount: number; cents: number }>();
    const activeDates = new Set<string>();
    for (const sale of cashierSales) {
        if (sale.voidedAt) continue;
        const day = getZonedYmd(saleBusinessAt(sale).toMillis(), REPORTS_TIME_ZONE);
        activeDates.add(day);
        const cents = toCents(sale.pharmacyTotal ?? sale.total);
        // Solo servicios: `pharmacyTotal` 0, no suma ni cuenta como venta de farmacia.
        if (cents === 0) continue;
        salesCents += cents;
        salesCount += 1;
        const entry = byDay.get(day) ?? { salesCount: 0, cents: 0 };
        entry.salesCount += 1;
        entry.cents += cents;
        byDay.set(day, entry);
    }

    // La devolución no guarda el cajero: se resuelve con la venta original, que
    // casi siempre ya está leída; las demás, con un solo `getAll`.
    const known = new Map(cashierSales.map((sale) => [sale.id, sale]));
    const missing = [...new Set(returns.map((item) => item.saleId))]
        .filter((saleId) => !known.has(saleId));
    for (const sale of await salesRepo.getSalesByIds(missing)) {
        known.set(sale.id, sale);
    }

    let refundsCents = 0;
    let unmatchedReturns = 0;
    const returnRows: SalesPercentDetail['returns'] = [];
    for (const item of returns) {
        const original = known.get(item.saleId);
        if (!original) {
            unmatchedReturns += 1;
            continue;
        }
        if (original.cashierId !== cashierId) continue;
        if (original.voidedAt) {
            unmatchedReturns += 1;
            continue;
        }
        const cents = toCents(item.refundTotal);
        refundsCents += cents;
        returnRows.push({
            returnId: item.id,
            returnFolio: item.folio,
            saleFolio: item.saleFolio,
            createdAt: item.createdAt.toDate().toISOString(),
            amount: fromCents(cents),
        });
    }

    const baseCents = salesCents - refundsCents;
    // Redondeo a centavo, mitad hacia arriba; base negativa = bono 0 con aviso.
    const amountCents = baseCents > 0 ? Math.round((baseCents * rate) / 100) : 0;
    const detail: SalesPercentDetail = {
        rate,
        salesCount,
        sales: fromCents(salesCents),
        refunds: fromCents(refundsCents),
        baseAmount: fromCents(baseCents),
        negativeBase: baseCents < 0,
        byDay: [...byDay.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, entry]) => ({
                date, salesCount: entry.salesCount, amount: fromCents(entry.cents),
            })),
        returns: returnRows,
        unmatchedReturns,
    };
    return {
        type: 'salesPercent',
        amountCents,
        // No pega en resultados desde la venta: SPEC 70 lo registra como sueldo.
        alreadyExpensed: false,
        detail,
        // Días en que cobró al menos una venta (farmacia o servicios): prueba presencia.
        activeDates: [...activeDates],
    };
};

/** Registro por `type`; cada spec agrega el suyo sin tocar los demás. */
export const variablePayCalculators: Record<
    string,
    (ctx: VariablePayContext) => Promise<VariablePayResult>
> = {
    serviceCommissions,
    salesPercent,
};

/* ── Cálculo de la quincena ──────────────────────────────────────────────── */

export interface PayrollPeriodDay {
    date: string;
    weekday: number;
    scheduled: boolean;
    start: string | null;
    end: string | null;
    dailyPay: number;
    holidayName: string | null;
    override: { status: PayrollDayStatus; note: string | null; byLabel: string } | null;
    worked: boolean;
    isFuture: boolean;
    pay: number;
    hasActivity: boolean;
}

export interface PayrollPeriod {
    member: { id: string; name: string; kind: PayrollMemberKind };
    window: { startYmd: string; endYmd: string; days: number };
    isPartial: boolean;
    rulesConfigured: boolean;
    days: PayrollPeriodDay[];
    base: { daysWorked: number; toDate: number; projected: number };
    variable: Array<{ type: string; amount: number; alreadyExpensed: boolean; detail: unknown }>;
    adjustments: {
        lines: Array<{
            id: string;
            kind: PayrollAdjustmentKind;
            concept: string;
            amount: number;
            note: string | null;
            byLabel: string;
        }>;
        bonuses: number;
        deductions: number;
        advances: number;
    };
    total: { toDate: number; projected: number };
    /** Pago activo de la quincena (SPEC 70) o `null`. */
    payment: PayrollPayment | null;
    /** Con pago activo: `cashToPay` recalculado − el pagado (SPEC 70). */
    driftSincePayment?: number;
}

/** Día de la semana ISO (1 = lunes … 7 = domingo) de un `YYYY-MM-DD`. */
export const isoWeekday = (ymd: string): number => {
    const [year, month, day] = ymd.split('-').map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return weekday === 0 ? 7 : weekday;
};

/** Tarifa "entre semana" (SPEC 69, Decisión 5): el primer día lunes–viernes del horario. */
export const weekdayRateOf = (member: PayrollMember): number | null =>
    member.payRules?.schedule.find((day) => day.weekday <= 5)?.dailyPay ?? null;

/** Fecha de la quincena: laborable y/o festivo, para validar excepciones. */
const dayKind = (member: PayrollMember, date: string, holidays: Map<string, string>) => {
    const scheduleDay = member.payRules?.schedule.find((day) => day.weekday === isoWeekday(date));
    return { scheduleDay, holidayName: holidays.get(date) ?? null };
};

/** Quincena que contiene `anchor` (corregido a hoy si es futuro). */
export const resolvePayrollWindow = (anchorYmd: string, todayYmd: string) => {
    const anchor = anchorYmd > todayYmd ? todayYmd : anchorYmd;
    const startYmd = fortnightStart(anchor);
    return windowOf(startYmd, fortnightStart(anchor, 1));
};

/** Calcula días y base. Pura: no lee nada. */
export const computeDays = (input: {
    member: PayrollMember;
    startYmd: string;
    endYmd: string;
    todayYmd: string;
    holidays: Map<string, string>;
    overrides: Record<string, PayrollDayOverride>;
    activeDates: Set<string>;
}): {
    days: PayrollPeriodDay[];
    toDateCents: number;
    projectedCents: number;
    daysWorked: number;
} => {
    const { member } = input;
    const multiplier = member.payRules?.holidayPolicy.workedMultiplier ?? 2;
    const weekdayRate = weekdayRateOf(member);
    const days: PayrollPeriodDay[] = [];
    let toDateCents = 0;
    let projectedCents = 0;
    let daysWorked = 0;

    for (let date = input.startYmd; date <= input.endYmd; date = addDaysYmd(date, 1)) {
        const { scheduleDay, holidayName } = dayKind(member, date, input.holidays);
        const override = input.overrides[date] ?? null;
        const isFuture = date > input.todayYmd;
        let worked = false;
        let payCents = 0;

        if (scheduleDay && !holidayName) {
            worked = override?.status !== 'absent';
            payCents = worked ? toCents(scheduleDay.dailyPay) : 0;
        } else if (scheduleDay && holidayName) {
            // Festivo en día laborable: se descansa y se paga; trabajado, ×multiplicador.
            worked = override?.status === 'worked';
            payCents = worked
                ? Math.round(toCents(scheduleDay.dailyPay) * multiplier)
                : toCents(scheduleDay.dailyPay);
        } else if (override?.status === 'worked' && weekdayRate !== null) {
            worked = true;
            payCents = toCents(weekdayRate);
        }

        projectedCents += payCents;
        if (!isFuture) {
            toDateCents += payCents;
            if (worked) daysWorked += 1;
        }
        days.push({
            date,
            weekday: isoWeekday(date),
            scheduled: Boolean(scheduleDay),
            start: scheduleDay?.start ?? null,
            end: scheduleDay?.end ?? null,
            dailyPay: scheduleDay?.dailyPay ?? 0,
            holidayName,
            override: override
                ? { status: override.status, note: override.note, byLabel: override.byLabel }
                : null,
            worked,
            isFuture,
            pay: fromCents(payCents),
            hasActivity: input.activeDates.has(date),
        });
    }
    return { days, toDateCents, projectedCents, daysWorked };
};

export interface PayrollCalculation {
    period: PayrollPeriod;
    member: PayrollMember;
    holidays: HolidayDay[];
    periodDoc: PayrollPeriodDoc | null;
    /** Resultados completos de cada componente (para la foto del pago, SPEC 70). */
    variableResults: VariablePayResult[];
    cents: {
        baseToDate: number;
        baseProjected: number;
        variable: number;
        bonuses: number;
        deductions: number;
        advances: number;
    };
}

const todayOf = (todayYmd?: string): string =>
    todayYmd ?? getZonedYmd(Date.now(), REPORTS_TIME_ZONE);

/**
 * Calcula la quincena que empieza en `startYmd`. Lecturas: integrante,
 * calendario del año, `payrollPeriods` y las ventas del componente variable.
 */
export const calculatePayroll = async (
    memberId: string,
    startYmd: string,
    options: { todayYmd?: string } = {},
): Promise<PayrollCalculation> => {
    const todayYmd = todayOf(options.todayYmd);
    const window = windowOf(startYmd, fortnightStart(startYmd, 1));
    const [member, calendar, periodDoc] = await Promise.all([
        membersRepo.getPayrollMemberById(memberId),
        getHolidayCalendar(Number(startYmd.slice(0, 4))),
        periodsRepo.getPayrollPeriodDoc(memberId, startYmd),
    ]);
    if (!member) {
        throw notFound('Integrante de nómina');
    }

    const variableResults = await Promise.all(member.variablePay.map((component) => {
        const calculator = variablePayCalculators[component.type];
        if (!calculator) {
            throw badRequest(`Pago variable desconocido: ${component.type}`);
        }
        return calculator({ member, window, component });
    }));

    const holidays = new Map(calendar.days.map((day) => [day.date, day.name]));
    const activeDates = new Set(variableResults.flatMap((result) => result.activeDates));
    const { days, toDateCents, projectedCents, daysWorked } = computeDays({
        member,
        startYmd: window.startYmd,
        endYmd: window.endYmd,
        todayYmd,
        holidays,
        overrides: periodDoc?.dayOverrides ?? {},
        activeDates,
    });

    const adjustments = periodDoc?.adjustments ?? [];
    const sumKind = (kind: PayrollAdjustmentKind) => adjustments
        .filter((line) => line.kind === kind)
        .reduce((sum, line) => sum + toCents(line.amount), 0);
    const bonuses = sumKind('bonus');
    const deductions = sumKind('deduction');
    const advances = sumKind('advance');
    const variableCents = variableResults.reduce((sum, result) => sum + result.amountCents, 0);
    const adjustmentsNet = bonuses - deductions - advances;

    const period: PayrollPeriod = {
        member: { id: member.id, name: member.name, kind: member.kind },
        window: { startYmd: window.startYmd, endYmd: window.endYmd, days: window.days },
        isPartial: todayYmd >= window.startYmd && todayYmd <= window.endYmd,
        rulesConfigured: Boolean(member.payRules),
        days,
        base: {
            daysWorked,
            toDate: fromCents(toDateCents),
            projected: fromCents(projectedCents),
        },
        variable: variableResults.map((result) => ({
            type: result.type,
            amount: fromCents(result.amountCents),
            alreadyExpensed: result.alreadyExpensed,
            detail: result.detail,
        })),
        adjustments: {
            lines: adjustments.map((line) => ({
                id: line.id,
                kind: line.kind,
                concept: line.concept,
                amount: line.amount,
                note: line.note,
                byLabel: line.byLabel,
            })),
            bonuses: fromCents(bonuses),
            deductions: fromCents(deductions),
            advances: fromCents(advances),
        },
        total: {
            toDate: fromCents(toDateCents + variableCents + adjustmentsNet),
            projected: fromCents(projectedCents + variableCents + adjustmentsNet),
        },
        payment: null,
    };

    return {
        period,
        member,
        holidays: calendar.days,
        periodDoc,
        variableResults,
        cents: {
            baseToDate: toDateCents,
            baseProjected: projectedCents,
            variable: variableCents,
            bonuses,
            deductions,
            advances,
        },
    };
};

/**
 * Importes del pago (SPEC 70), en centavos:
 * `gross = base.projected + Σ variable + bonos − descuentos`,
 * `cashToPay = gross − anticipos`, `expenseAmount = gross − Σ variable ya en resultados`.
 */
export const payrollAmounts = (calc: PayrollCalculation) => {
    const { cents } = calc;
    const gross = cents.baseProjected + cents.variable + cents.bonuses - cents.deductions;
    const expensed = calc.variableResults
        .filter((result) => result.alreadyExpensed)
        .reduce((sum, result) => sum + result.amountCents, 0);
    return { gross, cashToPay: gross - cents.advances, expenseAmount: gross - expensed };
};

/** `GET /payroll/:memberId?anchor=`: la quincena completa que contiene `anchor`. */
export const getPayrollPeriod = async (
    memberId: string,
    options: { anchor?: string; todayYmd?: string } = {},
): Promise<PayrollPeriod> => {
    const todayYmd = todayOf(options.todayYmd);
    const window = resolvePayrollWindow(options.anchor ?? todayYmd, todayYmd);
    const calc = await calculatePayroll(memberId, window.startYmd, { todayYmd });
    const paymentId = calc.periodDoc?.activePaymentId;
    if (paymentId) {
        const payment = await paymentsRepo.getPayrollPaymentById(paymentId);
        if (payment) {
            calc.period.payment = payment;
            // Solo informa (SPEC 70, Decisión 2): no crea ajustes ni cambia el pago.
            calc.period.driftSincePayment =
                fromCents(payrollAmounts(calc).cashToPay - toCents(payment.cashToPay));
        }
    }
    return calc.period;
};

/* ── Excepciones por día y ajustes ───────────────────────────────────────── */

export interface PayrollActor {
    userId: string;
    label: string;
}

/** `startYmd` tiene que ser inicio de quincena (día 1 o 16) y no futura. */
export const assertFortnightStart = (startYmd: string, todayYmd: string): void => {
    if (fortnightStart(startYmd) !== startYmd) {
        throw badRequest('La quincena debe empezar el día 1 o el 16');
    }
    if (startYmd > fortnightStart(todayYmd)) {
        throw badRequest('La quincena aún no empieza');
    }
};

/** Lee el periodo dentro de la transacción y rechaza una quincena pagada. */
const readOpenPeriod = async (
    transaction: FirebaseFirestore.Transaction,
    memberId: string,
    startYmd: string,
): Promise<PayrollPeriodDoc> => {
    const ref = periodsRepo.payrollPeriodRef(memberId, startYmd);
    const existing = periodsRepo.toPayrollPeriodDoc(await transaction.get(ref));
    if (existing?.activePaymentId) {
        throw conflict('La quincena ya está pagada; anula el pago para editarla');
    }
    return existing ?? {
        memberId,
        startYmd,
        endYmd: addDaysYmd(fortnightStart(startYmd, 1), -1),
        status: 'open',
        dayOverrides: {},
        adjustments: [],
        activePaymentId: null,
        updatedAt: now(),
    };
};

export const setDayOverride = async (
    memberId: string,
    startYmd: string,
    date: string,
    input: { status: PayrollDayStatus | null; note?: string | null },
    actor: PayrollActor,
    options: { todayYmd?: string } = {},
): Promise<PayrollPeriod> => {
    const todayYmd = todayOf(options.todayYmd);
    assertFortnightStart(startYmd, todayYmd);
    const endYmd = addDaysYmd(fortnightStart(startYmd, 1), -1);
    if (date < startYmd || date > endYmd) {
        throw badRequest('El día no pertenece a la quincena');
    }

    const [member, calendar] = await Promise.all([
        membersRepo.getPayrollMemberById(memberId),
        getHolidayCalendar(Number(startYmd.slice(0, 4))),
    ]);
    if (!member) {
        throw notFound('Integrante de nómina');
    }

    if (input.status) {
        const holidays = new Map(calendar.days.map((day) => [day.date, day.name]));
        const { scheduleDay, holidayName } = dayKind(member, date, holidays);
        if (input.status === 'absent' && !(scheduleDay && !holidayName)) {
            throw badRequest('La falta solo aplica a un día laborable que no es festivo');
        }
        if (input.status === 'worked') {
            if (scheduleDay && !holidayName) {
                throw badRequest('Un día laborable ya cuenta como trabajado');
            }
            if (!scheduleDay && weekdayRateOf(member) === null) {
                throw badRequest(
                    'El integrante no labora ningún día de lunes a viernes: ' +
                        'no hay tarifa para el día extra',
                );
            }
        }
    }

    await db().runTransaction(async (transaction) => {
        const period = await readOpenPeriod(transaction, memberId, startYmd);
        const dayOverrides = { ...period.dayOverrides };
        if (input.status) {
            dayOverrides[date] = {
                status: input.status,
                note: input.note?.trim() || null,
                by: actor.userId,
                byLabel: actor.label,
                at: now(),
            };
        } else {
            delete dayOverrides[date];
        }
        transaction.set(periodsRepo.payrollPeriodRef(memberId, startYmd), {
            ...period,
            dayOverrides,
            updatedAt: now(),
        });
    });

    return getPayrollPeriod(memberId, { anchor: startYmd, todayYmd });
};

export const addAdjustment = async (
    memberId: string,
    startYmd: string,
    input: { kind: PayrollAdjustmentKind; concept: string; amount: number; note?: string | null },
    actor: PayrollActor,
    options: { todayYmd?: string } = {},
): Promise<PayrollPeriod> => {
    const todayYmd = todayOf(options.todayYmd);
    assertFortnightStart(startYmd, todayYmd);
    if (!(await membersRepo.getPayrollMemberById(memberId))) {
        throw notFound('Integrante de nómina');
    }

    await db().runTransaction(async (transaction) => {
        const period = await readOpenPeriod(transaction, memberId, startYmd);
        const line: PayrollAdjustment = {
            id: periodsRepo.payrollPeriodsCollection().doc().id,
            kind: input.kind,
            concept: input.concept.trim(),
            amount: input.amount,
            note: input.note?.trim() || null,
            by: actor.userId,
            byLabel: actor.label,
            at: now(),
        };
        transaction.set(periodsRepo.payrollPeriodRef(memberId, startYmd), {
            ...period,
            adjustments: [...period.adjustments, line],
            updatedAt: now(),
        });
    });

    return getPayrollPeriod(memberId, { anchor: startYmd, todayYmd });
};

export const removeAdjustment = async (
    memberId: string,
    startYmd: string,
    adjustmentId: string,
    options: { todayYmd?: string } = {},
): Promise<PayrollPeriod> => {
    const todayYmd = todayOf(options.todayYmd);
    assertFortnightStart(startYmd, todayYmd);

    await db().runTransaction(async (transaction) => {
        const period = await readOpenPeriod(transaction, memberId, startYmd);
        if (!period.adjustments.some((line) => line.id === adjustmentId)) {
            throw notFound('Ajuste');
        }
        transaction.set(periodsRepo.payrollPeriodRef(memberId, startYmd), {
            ...period,
            adjustments: period.adjustments.filter((line) => line.id !== adjustmentId),
            updatedAt: now(),
        });
    });

    return getPayrollPeriod(memberId, { anchor: startYmd, todayYmd });
};
