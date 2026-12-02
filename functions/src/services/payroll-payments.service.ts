import { CashBranch, PayrollMemberKind, PayrollPayment } from '../types';
import { AppError, badRequest, conflict, notFound } from '../utils/errors';
import { db, fromDate, now } from '../utils/firestore';
import { fromCents, toCents } from '../utils/taxes';
import { addDaysYmd, getZonedYmd, zonedStartOfDayMs } from '../utils/timezone';
import * as accountingRepo from '../repositories/accounting.repository';
import * as periodsRepo from '../repositories/payroll-periods.repository';
import * as paymentsRepo from '../repositories/payroll-payments.repository';
import { writeAuditInTransaction } from './audit.service';
import { fortnightStart } from './business-summary.service';
import {
    PayrollActor,
    assertFortnightStart,
    calculatePayroll,
    payrollAmounts,
} from './payroll.service';
import { REPORTS_TIME_ZONE } from './sales-reports.service';
import { fortnightLabel } from './report-export/definitions/payroll';

/**
 * Pago de la quincena (SPEC 70): en efectivo, de la caja de la rama del
 * integrante, con retiro + gasto devengado ya pagado + foto inmutable, todo en
 * una transacción. Anular revierte el efectivo con un depósito y borra el gasto.
 */

/** Rama de la que sale el efectivo según el tipo de integrante (Decisión 4). */
export const PAYROLL_CASH_BRANCH: Record<PayrollMemberKind, CashBranch> = {
    doctor: 'services',
    employee: 'pharmacy',
};

/** Tope de renglones de detalle en la foto: el documento queda lejos de 1 MiB. */
export const PAYMENT_DETAIL_MAX_LINES = 500;

/** Recorta los arreglos largos del detalle (`lines`, `returns`) a 500 y lo marca. */
const capDetail = (detail: unknown): unknown => {
    if (!detail || typeof detail !== 'object') {
        return detail;
    }
    const capped: Record<string, unknown> = { ...(detail as Record<string, unknown>) };
    for (const key of ['lines', 'returns']) {
        const list = capped[key];
        if (Array.isArray(list) && list.length > PAYMENT_DETAIL_MAX_LINES) {
            capped[key] = list.slice(0, PAYMENT_DETAIL_MAX_LINES);
            capped[`${key}Truncated`] = true;
        }
    }
    return capped;
};

/** Periodo contable cerrado en alguna de las fechas: 409 (1 lectura). */
const assertAccountingOpen = async (dates: Date[], message: string): Promise<void> => {
    const { closedThrough } = await accountingRepo.getSettings();
    if (closedThrough && dates.some((date) => date <= closedThrough.toDate())) {
        throw conflict(message);
    }
};

const dayStart = (ymd: string): Date => new Date(zonedStartOfDayMs(ymd, REPORTS_TIME_ZONE));

const todayOf = (todayYmd?: string): string =>
    todayYmd ?? getZonedYmd(Date.now(), REPORTS_TIME_ZONE);

export const payPayrollPeriod = async (
    memberId: string,
    startYmd: string,
    input: { expectedCashToPay: number; cashSessionId: string | null; note?: string | null },
    actor: PayrollActor & { roleSlug?: string | null },
    options: { todayYmd?: string } = {},
): Promise<PayrollPayment> => {
    const todayYmd = todayOf(options.todayYmd);
    assertFortnightStart(startYmd, todayYmd);
    const endYmd = addDaysYmd(fortnightStart(startYmd, 1), -1);
    if (todayYmd < endYmd) {
        throw conflict(`La quincena se paga desde su último día (${endYmd})`);
    }

    const calc = await calculatePayroll(memberId, startYmd, { todayYmd });
    const amounts = payrollAmounts(calc);
    if (amounts.cashToPay <= 0 || amounts.gross < 0) {
        throw conflict('Nada que pagar; revisa los anticipos');
    }
    if (toCents(input.expectedCashToPay) !== amounts.cashToPay) {
        throw new AppError(
            409,
            'CONFLICT',
            `El importe cambió: ahora son $${fromCents(amounts.cashToPay).toFixed(2)}`,
            { details: { cashToPay: fromCents(amounts.cashToPay) } },
        );
    }
    await assertAccountingOpen(
        [dayStart(endYmd), dayStart(todayYmd)],
        'El periodo contable está cerrado',
    );

    const { member, period } = calc;
    const branch = PAYROLL_CASH_BRANCH[member.kind];
    const label = `Nómina ${member.name} ${fortnightLabel(startYmd, endYmd)}`;
    const paymentRef = paymentsRepo.payrollPaymentsCollection().doc();
    const movementRef = db().collection('cashMovements').doc();
    const accruedRef = amounts.expenseAmount > 0 ? db().collection('accruedExpenses').doc() : null;
    const periodRef = periodsRepo.payrollPeriodRef(memberId, startYmd);
    const timestamp = now();

    const payment: Omit<PayrollPayment, 'id'> = {
        memberId,
        memberName: member.name,
        kind: member.kind,
        serviceProviderId: member.serviceProviderId,
        userId: member.userId,
        startYmd,
        endYmd,
        payRules: member.payRules,
        holidays: calc.holidays.filter((day) => day.date >= startYmd && day.date <= endYmd),
        days: period.days,
        variable: calc.variableResults.map((result) => ({
            type: result.type,
            amount: fromCents(result.amountCents),
            alreadyExpensed: result.alreadyExpensed,
            detail: capDetail(result.detail),
        })),
        adjustments: (calc.periodDoc?.adjustments ?? []).map((line) => ({
            id: line.id,
            kind: line.kind,
            concept: line.concept,
            amount: line.amount,
            note: line.note,
        })),
        base: period.base,
        variableTotal: fromCents(calc.cents.variable),
        bonuses: fromCents(calc.cents.bonuses),
        deductions: fromCents(calc.cents.deductions),
        advances: fromCents(calc.cents.advances),
        gross: fromCents(amounts.gross),
        cashToPay: fromCents(amounts.cashToPay),
        expenseAmount: fromCents(Math.max(amounts.expenseAmount, 0)),
        branch,
        cashSessionId: input.cashSessionId,
        cashMovementId: movementRef.id,
        accruedExpenseId: accruedRef?.id ?? null,
        note: input.note?.trim() || null,
        paidAt: timestamp,
        paidBy: actor.userId,
        paidByLabel: actor.label,
        status: 'paid',
        voidedAt: null,
        voidedBy: null,
        voidedByLabel: null,
        voidReason: null,
        reversalMovementId: null,
    };

    await db().runTransaction(async (transaction) => {
        const current = periodsRepo.toPayrollPeriodDoc(await transaction.get(periodRef));
        if (current?.activePaymentId) {
            throw conflict('La quincena ya está pagada');
        }
        // Una excepción o un ajuste capturado entre el cálculo y aquí cambia el importe.
        const calculatedAt = calc.periodDoc?.updatedAt?.toMillis() ?? null;
        if ((current?.updatedAt?.toMillis() ?? null) !== calculatedAt) {
            throw conflict('La quincena cambió mientras se pagaba; vuelve a calcularla');
        }
        if (input.cashSessionId) {
            const session = await transaction.get(
                db().collection('cashSessions').doc(input.cashSessionId),
            );
            if (!session.exists) {
                throw badRequest('El turno de caja no existe');
            }
            if (session.data()?.closedAt) {
                throw badRequest('El turno de caja ya está cerrado');
            }
        }

        transaction.set(paymentRef, payment);
        transaction.set(movementRef, {
            cashSessionId: input.cashSessionId,
            type: 'withdrawal',
            amount: payment.cashToPay,
            reason: label,
            category: null,
            description: null,
            createdBy: actor.userId,
            createdByLabel: actor.label,
            paymentMethod: 'cash',
            bankAccountId: null,
            occurredAt: timestamp,
            createdAt: timestamp,
            branch,
            payrollPaymentId: paymentRef.id,
        });
        if (accruedRef) {
            // Nace pagado: su pago es el retiro de arriba, así que no genera otro.
            transaction.set(accruedRef, {
                category: 'salary',
                concept: label,
                description: null,
                amount: payment.expenseAmount,
                accruedAt: fromDate(dayStart(endYmd)),
                dueDate: null,
                paidTotal: payment.expenseAmount,
                outstanding: false,
                lastPaymentAt: timestamp,
                createdBy: actor.userId,
                createdByLabel: actor.label,
                createdAt: timestamp,
                updatedBy: null,
                updatedAt: null,
                payrollPaymentId: paymentRef.id,
            });
        }
        transaction.set(periodRef, {
            memberId,
            startYmd,
            endYmd,
            dayOverrides: current?.dayOverrides ?? {},
            adjustments: current?.adjustments ?? [],
            status: 'paid',
            activePaymentId: paymentRef.id,
            updatedAt: timestamp,
        });
        writeAuditInTransaction(transaction, {
            action: 'payrollPayment.created',
            entity: 'payrollPayment',
            entityId: paymentRef.id,
            summary: `${label}: $${payment.cashToPay.toFixed(2)} en efectivo de la caja de ` +
                (branch === 'services' ? 'consultorio' : 'farmacia'),
            userId: actor.userId,
            roleSlug: actor.roleSlug,
            metadata: {
                memberId,
                startYmd,
                gross: payment.gross,
                cashToPay: payment.cashToPay,
                expenseAmount: payment.expenseAmount,
                branch,
                cashSessionId: input.cashSessionId,
            },
        });
    });

    return { id: paymentRef.id, ...payment };
};

export const voidPayrollPayment = async (
    paymentId: string,
    reason: string,
    actor: PayrollActor & { roleSlug?: string | null },
): Promise<PayrollPayment> => {
    const existing = await paymentsRepo.getPayrollPaymentById(paymentId);
    if (!existing) {
        throw notFound('Pago de nómina');
    }
    if (existing.status === 'voided') {
        throw conflict('El pago ya estaba anulado');
    }
    await assertAccountingOpen([dayStart(existing.endYmd)], 'Anula antes del cierre contable');

    const paymentRef = paymentsRepo.payrollPaymentsCollection().doc(paymentId);
    const reversalRef = db().collection('cashMovements').doc();
    const timestamp = now();
    let voided: PayrollPayment | null = null;

    await db().runTransaction(async (transaction) => {
        const payment = paymentsRepo.toPayrollPayment(await transaction.get(paymentRef));
        if (payment.status === 'voided') {
            throw conflict('El pago ya estaba anulado');
        }
        const periodRef = periodsRepo.payrollPeriodRef(payment.memberId, payment.startYmd);
        const period = periodsRepo.toPayrollPeriodDoc(await transaction.get(periodRef));
        // Al mismo turno si sigue abierto; si ya cerró, sin turno (un corte cerrado no se toca).
        let cashSessionId: string | null = null;
        if (payment.cashSessionId) {
            const session = await transaction.get(
                db().collection('cashSessions').doc(payment.cashSessionId),
            );
            cashSessionId = session.exists && !session.data()?.closedAt ? session.id : null;
        }
        const accruedRef = payment.accruedExpenseId
            ? db().collection('accruedExpenses').doc(payment.accruedExpenseId)
            : null;
        const accrued = accruedRef ? await transaction.get(accruedRef) : null;
        if (accrued?.exists && accrued.data()?.payrollPaymentId !== paymentId) {
            throw conflict('El gasto ligado no pertenece a este pago');
        }

        transaction.set(reversalRef, {
            cashSessionId,
            type: 'deposit',
            amount: payment.cashToPay,
            reason: `Anulación: ${reason.trim()}`,
            category: null,
            description: null,
            createdBy: actor.userId,
            createdByLabel: actor.label,
            paymentMethod: 'cash',
            bankAccountId: null,
            occurredAt: timestamp,
            createdAt: timestamp,
            branch: payment.branch,
            payrollPaymentId: paymentId,
        });
        if (accruedRef && accrued?.exists) {
            transaction.delete(accruedRef);
        }
        const voidFields = {
            status: 'voided' as const,
            voidedAt: timestamp,
            voidedBy: actor.userId,
            voidedByLabel: actor.label,
            voidReason: reason.trim(),
            reversalMovementId: reversalRef.id,
        };
        transaction.update(paymentRef, voidFields);
        if (period?.activePaymentId === paymentId) {
            transaction.update(periodRef, {
                status: 'open', activePaymentId: null, updatedAt: timestamp,
            });
        }
        writeAuditInTransaction(transaction, {
            action: 'payrollPayment.voided',
            entity: 'payrollPayment',
            entityId: paymentId,
            summary: `Pago de nómina anulado (${payment.memberName} ${payment.startYmd}): ` +
                reason.trim(),
            userId: actor.userId,
            roleSlug: actor.roleSlug,
            metadata: {
                cashToPay: payment.cashToPay,
                branch: payment.branch,
                cashSessionId,
                reason: reason.trim(),
            },
        });
        voided = { ...payment, ...voidFields };
    });

    return voided as unknown as PayrollPayment;
};

export const listPayrollPayments = async (
    memberId: string,
    year?: number,
): Promise<PayrollPayment[]> => {
    const payments = await paymentsRepo.listPayrollPayments(memberId);
    return year ? payments.filter((payment) => payment.startYmd.startsWith(`${year}-`)) : payments;
};
