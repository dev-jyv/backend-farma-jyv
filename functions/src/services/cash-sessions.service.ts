import {
    EXPENSE_CATEGORIES_REQUIRING_DESCRIPTION,
    SUPPLIER_EXPENSE_BLOCKED_FROM_VERSION,
    SUPPLIER_EXPENSE_BLOCKED_MESSAGE,
} from '../constants/expenses';
import { isVersionAtLeast } from '../utils/version';
import {
    CashAdjustmentStatus,
    CashBranch,
    CashReading,
    CashMethodTotals,
    CashMovement,
    CashMovementTotals,
    CashReturnTotals,
    CashSession,
    CashSessionSummary,
    CashWithdrawalDestination,
    CashDepositSource,
    ExpenseCategory,
    PaymentMethod,
    SaleReturn,
    UnreconciledSale,
} from '../types';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { APP_TIME_ZONE, getZonedYmd } from '../utils/timezone';
import * as cashSessionsRepo from '../repositories/cash-sessions.repository';
import * as cashMovementsRepo from '../repositories/cash-movements.repository';
import * as returnsRepo from '../repositories/sale-returns.repository';
import * as readingsRepo from '../repositories/cash-readings.repository';
import * as unreconciledRepo from '../repositories/unreconciled-sales.repository';
import { renderCashReportHtml } from './cash-reports.service';
import { ReceiptWidth } from './receipts.service';
import { Timestamp } from 'firebase-admin/firestore';
import { db, now } from '../utils/firestore';
import { recordAudit } from './audit.service';
import {
    commitDestinedMovement,
    resolveDestination,
} from './cash-destinations.service';
import { ListMeta, buildListMeta, parsePagination } from '../utils/pagination';
import * as usersRepo from '../repositories/users.repository';

const emptyMethod = (): CashMethodTotals => ({ count: 0, total: 0 });
const emptyMovement = (): CashMovementTotals => ({ count: 0, total: 0 });

/**
 * Corte del turno.
 *
 * El cajón es **uno solo**, pero la farmacia mira dos cortes: el de mercancía y
 * el de servicios. Por eso `expectedCashAmount` sigue significando lo de siempre
 * —efectivo esperado de farmacia— y el de servicios viaja aparte en
 * `expectedServicesCashAmount`; el esperado físico del cajón es la suma.
 *
 * El fondo inicial es de farmacia y servicios abre en 0. Los movimientos
 * (depósitos, retiros, gastos) van a farmacia salvo los que llevan
 * `branch: 'services'` (SPEC 70: pago de nómina del doctor o su anticipo), que
 * mueven el esperado de servicios. El esperado físico del cajón (la suma) no
 * cambia por la rama.
 */
const buildSummary = (
    openingAmount: number,
    sales: cashSessionsRepo.SessionSaleRow[],
    movements: CashMovement[],
    returns: SaleReturn[],
    unreconciledCash: number,
): {
    summary: CashSessionSummary;
    expectedCashAmount: number;
    expectedServicesCashAmount: number;
    cashInDrawerNet: number;
} => {
    const byMethod = {
        cash: emptyMethod(),
        card: emptyMethod(),
        transfer: emptyMethod(),
        mixed: emptyMethod(),
    };
    const servicesByMethod = {
        cash: emptyMethod(),
        card: emptyMethod(),
        transfer: emptyMethod(),
        mixed: emptyMethod(),
    };

    let salesCount = 0;
    let voidedCount = 0;
    let grandTotal = 0;
    let cashInDrawerNet = 0;

    let servicesCount = 0;
    let servicesVoidedCount = 0;
    let servicesTotal = 0;
    let servicesCommissionTotal = 0;
    let servicesCashInDrawer = 0;
    let sawServices = false;

    for (const sale of sales) {
        if (sale.hasServices) {
            sawServices = true;
        }
        if (sale.voidedAt) {
            voidedCount += 1;
            if (sale.hasServices) {
                // Una venta anulada no infla ni el total de servicios ni las
                // comisiones ni el efectivo esperado: solo se cuenta.
                servicesVoidedCount += 1;
            }
            continue;
        }
        salesCount += 1;
        grandTotal += sale.total;
        const method = sale.paymentMethod as PaymentMethod;
        if (byMethod[method]) {
            byMethod[method].count += 1;
            byMethod[method].total += sale.total;
        }
        if (method === 'cash' || method === 'mixed') {
            // Reparto "servicios primero" ya congelado en la venta. En las ventas
            // anteriores a los servicios `pharmacyCashAmount` cae al default de
            // compatibilidad (`cashAmount`, o recibido − cambio), así que el
            // efectivo esperado sale idéntico a como salía antes.
            cashInDrawerNet += sale.pharmacyCashAmount;
            servicesCashInDrawer += sale.servicesCashAmount;
        }
        if (sale.hasServices) {
            servicesCount += 1;
            servicesTotal += sale.servicesTotal;
            servicesCommissionTotal += sale.commissionTotal;
            if (servicesByMethod[method]) {
                servicesByMethod[method].count += 1;
                servicesByMethod[method].total += sale.servicesTotal;
            }
        }
    }

    const movementTotals = {
        deposits: emptyMovement(),
        withdrawals: emptyMovement(),
        expenses: emptyMovement(),
    };
    // Desglose de retiros por pago a proveedor (SPEC 72), neto de cancelaciones.
    let supplierPaymentsTotal = 0;
    // Retiros por destino (SPEC 73); el reverso de una cancelación lleva el
    // destino del original y lo resta.
    const byDestination: Record<CashWithdrawalDestination, number> = {
        owner: 0, bank: 0, other: 0,
    };
    let sawDestination = false;

    for (const movement of movements) {
        const signed = movement.type === 'deposit' ? movement.amount : -movement.amount;
        if (movement.branch === 'services') {
            servicesCashInDrawer += signed;
            sawServices = true;
        } else {
            cashInDrawerNet += signed;
        }
        if (movement.supplierPaymentId) {
            supplierPaymentsTotal -= signed;
        }
        if (movement.destination && byDestination[movement.destination] !== undefined) {
            byDestination[movement.destination] -= signed;
            sawDestination = true;
        }
        if (movement.type === 'deposit') {
            movementTotals.deposits.count += 1;
            movementTotals.deposits.total += movement.amount;
        } else if (movement.type === 'withdrawal') {
            movementTotals.withdrawals.count += 1;
            movementTotals.withdrawals.total += movement.amount;
        } else {
            movementTotals.expenses.count += 1;
            movementTotals.expenses.total += movement.amount;
        }
    }

    // Devoluciones: solo el efectivo sale del cajón; tarjeta y transferencia se
    // reembolsan por su propio canal y no afectan el conteo físico.
    const returnTotals: CashReturnTotals = { count: 0, total: 0, cashTotal: 0 };
    for (const saleReturn of returns) {
        returnTotals.count += 1;
        returnTotals.total += saleReturn.refundTotal;
        if (saleReturn.refundMethod === 'cash') {
            returnTotals.cashTotal += saleReturn.refundTotal;
            cashInDrawerNet -= saleReturn.refundTotal;
        }
    }

    // Redondeo a centavos: el corte se suma partida por partida en coma flotante y
    // sin esto salen cifras tipo 439.99999999999994 en pantalla y en el ticket.
    const round = (value: number): number => Math.round(value * 100) / 100;
    // El de farmacia se quedó sin redondear cuando se añadió el de servicios: la
    // rama nueva pasó por `round` y la vieja no. `expectedCashAmount` es lo que el
    // cajero compara contra el efectivo que cuenta a mano, así que una fracción de
    // centavo aquí es un descuadre que nadie puede cerrar: el cajón no tiene
    // milésimas.
    const cashInDrawer = round(openingAmount + cashInDrawerNet);
    return {
        expectedCashAmount: cashInDrawer,
        expectedServicesCashAmount: round(servicesCashInDrawer),
        cashInDrawerNet: round(cashInDrawerNet),
        summary: {
            salesCount,
            voidedCount,
            returns: {
                ...returnTotals,
                total: round(returnTotals.total),
                cashTotal: round(returnTotals.cashTotal),
            },
            byMethod,
            movements: movementTotals,
            grandTotal: round(grandTotal - returnTotals.total),
            cashInDrawer,
            unreconciledCash,
            supplierPayments: round(supplierPaymentsTotal),
            ...(sawDestination
                ? {
                    withdrawalsByDestination: {
                        owner: round(byDestination.owner),
                        bank: round(byDestination.bank),
                        other: round(byDestination.other),
                    },
                }
                : {}),
            // El bloque solo existe si el turno vio servicios: un corte de un turno
            // sin ellos queda **byte a byte** como el de antes.
            ...(sawServices
                ? {
                    services: {
                        count: servicesCount,
                        voidedCount: servicesVoidedCount,
                        byMethod: servicesByMethod,
                        total: round(servicesTotal),
                        commissionTotal: round(servicesCommissionTotal),
                        cashInDrawer: round(servicesCashInDrawer),
                    },
                }
                : {}),
        },
    };
};

/**
 * Efectivo de una venta no conciliada, leído del payload que la caja intentó
 * registrar (SPEC 53): en efectivo es el total; en mixto, el total menos la
 * parte con tarjeta (o lo recibido, si el payload no trae el reparto); con
 * tarjeta o transferencia, nada.
 */
const unreconciledCashOf = (sale: UnreconciledSale): number => {
    const payload = sale.payload ?? {};
    const total = Number.isFinite(sale.total) ? sale.total : 0;
    if (payload.paymentMethod === 'cash') {
        return total;
    }
    if (payload.paymentMethod === 'mixed') {
        if (typeof payload.cardAmount === 'number') {
            return Math.max(0, total - payload.cardAmount);
        }
        if (typeof payload.amountReceived === 'number') {
            return Math.max(0, Math.min(total, payload.amountReceived));
        }
    }
    return 0;
};

/** Efectivo de las no conciliadas pendientes del turno, en centavos exactos. */
const loadUnreconciledCash = async (cashSessionId: string): Promise<number> => {
    const pending = await unreconciledRepo.listPendingUnreconciledForSession(cashSessionId);
    const cents = pending.reduce(
        (sum, sale) => sum + Math.round(unreconciledCashOf(sale) * 100),
        0,
    );
    return cents / 100;
};

/**
 * Un turno de caja es de quien lo abrió: solo ese cajero (o un admin) puede
 * consultarlo, moverlo o cargarle ventas y devoluciones. Se exporta porque
 * `sales.service` y `sale-returns.service` deben aplicar la misma regla: sin ella
 * un cajero puede cargar efectivo al turno de otro y dejarle el faltante en su
 * corte. Acepta la forma mínima para poder llamarse con los datos del documento
 * ya leído dentro de una transacción, sin una lectura extra.
 */
export const assertCanAccessSession = (
    session: Pick<CashSession, 'openedBy'>,
    userId: string,
    roleSlug?: string | null,
): void => {
    if (session.openedBy !== userId && roleSlug !== 'admin') {
        throw forbidden(
            'Solo el cajero que abrió el turno o un administrador puede usarlo',
            'SESSION_FORBIDDEN',
        );
    }
};

export const getCurrentSession = async (userId: string): Promise<CashSession | null> =>
    cashSessionsRepo.getOpenSessionForUser(userId);

/** Arqueo de apertura que manda el POS (SPEC 63); todo opcional por compatibilidad. */
export interface OpeningCountInput {
    openingCounted?: number;
    inheritedFloat?: number;
    openingNote?: string;
    /** Hora de apertura en la caja (ISO); ver `resolveReportedOpenedAt`. */
    openedAt?: string;
}

/** Una apertura reportada más vieja que esto no se cree (como `soldAt`). */
const REPORTED_OPENED_AT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Hora de apertura de la caja, solo si es **anterior** a ahora (una en el futuro
 * es reloj adelantado y no aporta nada) y de los últimos 7 días, como `soldAt`.
 * Ilegible o ausente, `undefined`: nunca rechaza el alta, que atoraría la cola
 * de la caja.
 */
export const resolveReportedOpenedAt = (
    value: string | undefined,
    nowMs: number = Date.now(),
): Timestamp | undefined => {
    if (!value) {
        return undefined;
    }
    const ms = Date.parse(value);
    if (Number.isNaN(ms) || ms >= nowMs || ms < nowMs - REPORTED_OPENED_AT_MAX_AGE_MS) {
        return undefined;
    }
    return Timestamp.fromMillis(ms);
};

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Fondo del turno: lo **contado** al abrir cuando hubo arqueo (SPEC 63), o el
 * `openingAmount` de siempre. El Z parte de aquí, no de lo heredado.
 */
export const sessionFloat = (
    session: Pick<CashSession, 'openingAmount' | 'openingCounted'>,
): number => (typeof session.openingCounted === 'number'
    ? session.openingCounted
    : session.openingAmount);

/**
 * Abre el turno. Con arqueo de apertura (SPEC 63) el fondo es lo contado y la
 * diferencia contra lo heredado queda en el turno nuevo y, si no es cero, en el
 * anterior (`followingOpeningDifference`) y en la bitácora: el faltante del
 * turno anterior ya no aparece en el corte de quien abre. Sin `openingCounted`
 * (POS anterior) todo sigue como antes.
 */
export const openSession = async (
    userId: string,
    openingAmount: number,
    opening: OpeningCountInput & { roleSlug?: string | null } = {},
): Promise<CashSession> => {
    const note = typeof opening.openingCounted === 'number'
        ? opening.openingNote?.trim() || undefined
        : undefined;
    const reportedOpenedAt = resolveReportedOpenedAt(opening.openedAt);
    let counted: number | undefined;
    let inherited: number | undefined;
    let openingDifference: number | undefined;

    const created = await cashSessionsRepo.createCashSessionIfNoneOpen((regularization) => {
        counted = opening.openingCounted;
        const hasCount = typeof counted === 'number';
        // Regularización sin turno abierto (SPEC 73): el heredado que muestra la
        // caja es su cierre local, anterior a ella. Lo heredado pasa a ser el
        // conteo regularizado; lo que cuenta el cajero sigue siendo su fondo.
        inherited = hasCount
            ? regularization?.countedCash ?? opening.inheritedFloat
            : undefined;
        openingDifference = inherited !== undefined ? round2(counted! - inherited) : undefined;
        return {
            openedBy: userId,
            // Para medir el tope de descuento de sus ventas subidas por otro (SPEC 54).
            ...(opening.roleSlug ? { openedByRoleSlug: opening.roleSlug } : {}),
            // Sin arqueo (POS anterior) el fondo es el conteo regularizado.
            openingAmount: hasCount ? counted! : regularization?.countedCash ?? openingAmount,
            ...(hasCount ? { openingCounted: counted } : {}),
            ...(inherited !== undefined ? { inheritedFloat: inherited, openingDifference } : {}),
            ...(note ? { openingNote: note } : {}),
            ...(reportedOpenedAt ? { reportedOpenedAt } : {}),
            expectedCashAmount: null,
            countedCashAmount: null,
            cashDifference: null,
            summary: null,
            closedBy: null,
            closedAt: null,
        };
    });
    const { previousSessionId, ...session } = created;

    // Contado igual a lo heredado: sin auditoría (SPEC 63).
    if (openingDifference !== undefined && Math.abs(openingDifference) >= 0.01) {
        await recordAudit({
            action: 'cash.opening_difference',
            entity: 'cashSession',
            entityId: session.id,
            summary: `Apertura de turno con diferencia de ${openingDifference.toFixed(2)} ` +
                `contra el fondo heredado (heredado ${inherited!.toFixed(2)}, ` +
                `contado ${counted!.toFixed(2)})`,
            userId,
            roleSlug: opening.roleSlug ?? null,
            metadata: {
                openingCounted: counted,
                inheritedFloat: inherited,
                openingDifference,
                openingNote: note ?? null,
                previousSessionId: previousSessionId ?? null,
            },
        });
    }
    return session;
};

export const getSessionSummary = async (
    id: string,
    userId: string,
    roleSlug: string,
): Promise<{
    session: CashSession;
    summary: CashSessionSummary;
    expectedCashAmount: number;
    /** Esperado de la rama de servicios; el del cajón es la suma de los dos. */
    expectedServicesCashAmount: number;
}> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    assertCanAccessSession(session, userId, roleSlug);

    const [sales, movements, returns, unreconciledCash] = await Promise.all([
        cashSessionsRepo.listSalesForSession(id),
        cashMovementsRepo.listMovementsForSession(id),
        returnsRepo.listReturnsForSession(id),
        loadUnreconciledCash(id),
    ]);
    const { summary, expectedCashAmount, expectedServicesCashAmount } = buildSummary(
        sessionFloat(session),
        sales,
        movements,
        returns,
        unreconciledCash,
    );

    if (session.closedAt && session.summary) {
        return {
            session,
            // El corte congelado, con las no conciliadas de **ahora**: una venta
            // puede caer ahí después del cierre y ese efectivo está en el cajón.
            summary: { ...session.summary, unreconciledCash },
            expectedCashAmount: session.expectedCashAmount ?? expectedCashAmount,
            expectedServicesCashAmount:
                session.expectedServicesCashAmount ?? expectedServicesCashAmount,
        };
    }

    return { session, summary, expectedCashAmount, expectedServicesCashAmount };
};

/**
 * Efectivo esperado del cajón (farmacia + servicios) de un turno a una fecha de
 * corte (SPEC 73): solo cuenta ventas, movimientos y devoluciones hasta el corte.
 */
export const expectedDrawerAt = async (
    session: CashSession,
    cutoff: Date,
): Promise<number> => {
    const ms = cutoff.getTime();
    const [sales, movements, returns] = await Promise.all([
        cashSessionsRepo.listSalesForSession(session.id),
        cashMovementsRepo.listMovementsForSession(session.id),
        returnsRepo.listReturnsForSession(session.id),
    ]);
    const { expectedCashAmount, expectedServicesCashAmount } = buildSummary(
        sessionFloat(session),
        sales.filter((sale) => sale.businessAt.toMillis() <= ms),
        movements.filter((movement) => cashMovementsRepo.effectiveDate(movement).getTime() <= ms),
        returns.filter((saleReturn) => saleReturn.createdAt.toMillis() <= ms),
        0,
    );
    return round2(expectedCashAmount + expectedServicesCashAmount);
};

const X_READING_COUNTER_ID = 'cashReadings';

const buildReadingFolio = (sequence: number): string => `X-${String(sequence).padStart(6, '0')}`;

/**
 * Lectura X: foto del turno **sin cerrarlo**. `persist: false` es la vista previa
 * en pantalla; `persist: true` deja el renglón en `cashReadings` (control de quién
 * miró la caja y cuándo) y devuelve el folio para imprimir.
 */
export const buildXReport = async (
    id: string,
    userId: string,
    roleSlug: string,
    options: { persist?: boolean; width?: ReceiptWidth } = {},
): Promise<{
    session: CashSession;
    summary: CashSessionSummary;
    expectedCashAmount: number;
    expectedServicesCashAmount: number;
    reading: CashReading | null;
    html: string;
}> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    assertCanAccessSession(session, userId, roleSlug);
    if (session.closedAt) {
        throw badRequest('El turno de caja ya está cerrado: usa el corte Z');
    }

    const [sales, movements, returns, unreconciledCash] = await Promise.all([
        cashSessionsRepo.listSalesForSession(id),
        cashMovementsRepo.listMovementsForSession(id),
        returnsRepo.listReturnsForSession(id),
        loadUnreconciledCash(id),
    ]);
    const { summary, expectedCashAmount, expectedServicesCashAmount } = buildSummary(
        sessionFloat(session),
        sales,
        movements,
        returns,
        unreconciledCash,
    );

    let reading: CashReading | null = null;

    if (options.persist) {
        const firestore = db();
        const readingRef = firestore.collection('cashReadings').doc();
        const counterRef = firestore.collection('counters').doc(X_READING_COUNTER_ID);
        const timestamp = now();

        reading = await firestore.runTransaction(async (transaction) => {
            const counterDoc = await transaction.get(counterRef);
            const nextSequence = (counterDoc.data()?.value as number | undefined ?? 0) + 1;
            const folio = buildReadingFolio(nextSequence);

            transaction.set(counterRef, { value: nextSequence }, { merge: true });
            const data = {
                folio,
                cashSessionId: id,
                summary,
                expectedCashAmount,
                createdBy: userId,
                createdAt: timestamp,
            };
            transaction.set(readingRef, data);
            return { id: readingRef.id, ...data };
        });
    }

    const html = renderCashReportHtml({
        kind: 'X',
        folio: reading?.folio ?? null,
        session,
        summary,
        expectedCashAmount,
        expectedServicesCashAmount,
        issuedBy: userId,
        issuedAt: new Date(),
        width: options.width ?? 58,
    });

    return { session, summary, expectedCashAmount, expectedServicesCashAmount, reading, html };
};

export const listXReadings = async (
    id: string,
    userId: string,
    roleSlug: string,
): Promise<CashReading[]> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    assertCanAccessSession(session, userId, roleSlug);
    return readingsRepo.listReadingsForSession(id);
};

/** Un turno vence a las 24:00 locales del día en que se abrió. */
export const isSessionExpired = (session: CashSession, nowMs: number = Date.now()): boolean =>
    getZonedYmd(session.openedAt.toMillis(), APP_TIME_ZONE) < getZonedYmd(nowMs, APP_TIME_ZONE);

export const closeSession = async (
    id: string,
    userId: string,
    roleSlug: string,
    countedCashAmount: number,
    options: { width?: ReceiptWidth; autoClosedByExpiry?: boolean } = {},
): Promise<{ session: CashSession; summary: CashSessionSummary; html: string }> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    if (session.closedAt) {
        throw badRequest('El turno de caja ya está cerrado');
    }
    assertCanAccessSession(session, userId, roleSlug);

    // Movimientos y devoluciones se leen antes; las ventas se releen **dentro** de
    // la transacción de cierre (SPEC 52): una venta que confirma entre este punto
    // y el cierre aparece en el corte congelado en vez de quedar en el turno pero
    // fuera del resumen. Si llega mientras la transacción corre, Firestore la
    // reintenta y el resumen se rehace con ella.
    const [movements, returns, unreconciledCash] = await Promise.all([
        cashMovementsRepo.listMovementsForSession(id),
        returnsRepo.listReturnsForSession(id),
        loadUnreconciledCash(id),
    ]);
    // La marca la manda el cliente, pero solo se respeta si el turno de verdad venció:
    // con `true` en cualquier cierre un faltante nunca llegaba a la cola de revisión.
    const autoClosedByExpiry = (options.autoClosedByExpiry ?? false) &&
        isSessionExpired(session);

    let computed!: {
        summary: CashSessionSummary;
        expectedCashAmount: number;
        expectedServicesCashAmount: number;
        expectedDrawerAmount: number;
        cashDifference: number;
        hasPendingAdjustment: boolean;
    };
    const closed = await cashSessionsRepo.closeCashSession(id, (sales) => {
        const { summary, expectedCashAmount, expectedServicesCashAmount } = buildSummary(
            sessionFloat(session),
            sales,
            movements,
            returns,
            unreconciledCash,
        );
        /**
         * El cajón es **uno**: el cajero cuenta el efectivo una sola vez y hay una
         * sola diferencia. Los dos esperados son informativos, así que el arqueo va
         * contra su **suma** —no hay segundo conteo ni segunda diferencia.
         *
         * Se redondea a centavos ANTES de comparar: en coma flotante
         * `500.01 - 500` da 0.009999999999990905, que no pasa el `>= 0.01` y dejaba
         * un centavo real de faltante cerrando el turno como si cuadrara. Además
         * evita persistir e imprimir diferencias tipo -39.999999999.
         */
        const expectedDrawerAmount = expectedCashAmount + expectedServicesCashAmount;
        const cashDifference =
            Math.round((countedCashAmount - expectedDrawerAmount) * 100) / 100;
        // Un cierre automático a las 24:00 nunca genera ajuste pendiente: no hay
        // cajero presente para explicar la diferencia, y forzar una aprobación de
        // admin sobre un cierre que nadie autorizó en el momento no tiene sentido —
        // el backend ya recalculó `expectedCashAmount` de forma autoritativa, así
        // que cualquier pequeña discrepancia local queda absorbida silenciosamente.
        const hasPendingAdjustment = !autoClosedByExpiry && Math.abs(cashDifference) >= 0.01;
        computed = {
            summary,
            expectedCashAmount,
            expectedServicesCashAmount,
            expectedDrawerAmount,
            cashDifference,
            hasPendingAdjustment,
        };
        return {
            closedBy: userId,
            countedCashAmount,
            expectedCashAmount,
            expectedServicesCashAmount,
            cashDifference,
            summary,
            hasPendingAdjustment,
            adjustmentStatus: hasPendingAdjustment ? 'pending' : null,
            autoClosedByExpiry,
        };
    });
    const {
        summary,
        expectedCashAmount,
        expectedServicesCashAmount,
        expectedDrawerAmount,
        cashDifference,
    } = computed;

    // Un corte que no cuadra es el primer síntoma de faltante: queda en bitácora,
    // y además el turno queda marcado como pendiente de revisión de un admin
    // (`hasPendingAdjustment`) — antes solo se auditaba, sin dejar un estado
    // que el módulo de auditoría pudiera resolver.
    if (Math.abs(cashDifference) >= 0.01) {
        await recordAudit({
            action: 'cash_session.closed_with_difference',
            entity: 'cashSession',
            entityId: id,
            summary: `Corte de caja con diferencia de ${cashDifference.toFixed(2)} ` +
                `(esperado ${expectedDrawerAmount.toFixed(2)}, ` +
                `contado ${countedCashAmount.toFixed(2)})`,
            userId,
            roleSlug,
            metadata: {
                expectedCashAmount,
                expectedServicesCashAmount,
                countedCashAmount,
                cashDifference,
                salesCount: summary.salesCount,
                returns: summary.returns ?? null,
                autoClosedByExpiry,
            },
        });
    }

    const html = renderCashReportHtml({
        kind: 'Z',
        folio: null,
        session: closed,
        summary,
        expectedCashAmount,
        expectedServicesCashAmount,
        countedCashAmount,
        cashDifference,
        issuedBy: userId,
        issuedAt: new Date(),
        width: options.width ?? 58,
    });

    return { session: closed, summary, html };
};

export const listMovements = async (
    id: string,
    userId: string,
    roleSlug: string,
): Promise<CashMovement[]> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    assertCanAccessSession(session, userId, roleSlug);
    return cashMovementsRepo.listMovementsForSession(id);
};

export const addMovement = async (
    id: string,
    userId: string,
    roleSlug: string,
    input: {
        type: CashMovement['type'];
        amount: number;
        reason: string;
        category?: ExpenseCategory;
        description?: string;
        createdByLabel?: string;
        /** Versión del POS (SPEC 72); ausente = POS anterior. */
        appVersion?: string;
        /** Destino del retiro y origen del depósito (SPEC 73). */
        destination?: CashWithdrawalDestination;
        bankAccountId?: string;
        source?: CashDepositSource;
    },
): Promise<CashMovement> => {
    // SPEC 72: el pago a proveedor liquida la factura desde «Pagar a proveedor».
    // Un POS anterior lo sigue mandando desde su cola: se acepta para revisión.
    const supplierExpense = input.type === 'expense' && input.category === 'supplier';
    const legacySupplierExpense = supplierExpense &&
        !isVersionAtLeast(input.appVersion, SUPPLIER_EXPENSE_BLOCKED_FROM_VERSION);
    if (supplierExpense && !legacySupplierExpense) {
        throw badRequest(SUPPLIER_EXPENSE_BLOCKED_MESSAGE);
    }
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    if (session.closedAt) {
        throw badRequest('El turno de caja ya está cerrado');
    }
    assertCanAccessSession(session, userId, roleSlug);
    if (input.amount <= 0) {
        throw badRequest('El monto debe ser mayor a cero');
    }
    if (!input.reason.trim()) {
        throw badRequest('El motivo es requerido');
    }
    if (input.type !== 'expense') {
        return commitDestinedMovement({
            cashSessionId: id,
            type: input.type,
            amount: input.amount,
            reason: input.reason,
            resolved: resolveDestination(input, roleSlug),
            createdBy: userId,
            createdByLabel: input.createdByLabel?.trim() || undefined,
            roleSlug,
            // La cola del POS puede subir un retiro a una cuenta que se
            // desactivó después: el dinero ya salió (SPEC 73).
            allowInactiveBank: true,
        });
    }
    const movement = await cashMovementsRepo.createMovement({
        cashSessionId: id,
        type: input.type,
        amount: input.amount,
        reason: input.reason.trim(),
        category: input.category,
        description: input.description?.trim() || undefined,
        createdBy: userId,
        createdByLabel: input.createdByLabel?.trim() || undefined,
        ...(legacySupplierExpense ? { review: true } : {}),
    });
    if (legacySupplierExpense) {
        await recordAudit({
            action: 'cash.supplier_expense_legacy',
            entity: 'cashMovement',
            entityId: movement.id,
            summary: `Gasto a proveedor de ${input.amount.toFixed(2)} desde un POS anterior ` +
                `(${input.appVersion ?? 'sin versión'}): no liquida ninguna factura, revisar`,
            userId,
            roleSlug,
            metadata: {
                cashSessionId: id,
                amount: input.amount,
                appVersion: input.appVersion ?? null,
            },
        });
    }
    return movement;
};

/**
 * Corrige un gasto ya registrado del turno.
 *
 * Se permite **solo mientras el turno sigue abierto**: el gasto entra en el
 * efectivo esperado del corte, así que corregir una cifra después de cerrar
 * cambiaría un arqueo ya firmado. Cerrado el turno, la vía es el ajuste que
 * aprueba un admin, no la edición.
 *
 * Tampoco se admite cambiar el tipo: un gasto no se convierte en depósito. Para
 * eso se anula y se registra el correcto.
 */
export const updateExpense = async (
    movementId: string,
    userId: string,
    roleSlug: string,
    patch: {
        amount?: number;
        reason?: string;
        category?: ExpenseCategory;
        description?: string;
    },
): Promise<CashMovement> => {
    const movement = await cashMovementsRepo.getMovementById(movementId);
    if (!movement) {
        throw notFound('Movimiento de caja');
    }
    if (movement.type !== 'expense') {
        throw badRequest('Solo se pueden corregir gastos');
    }
    if (!movement.cashSessionId) {
        throw badRequest('El movimiento no pertenece a un turno de caja');
    }

    const session = await cashSessionsRepo.getCashSessionById(movement.cashSessionId);
    if (!session) {
        throw notFound('Turno de caja');
    }
    if (session.closedAt) {
        throw badRequest('El turno de caja ya está cerrado: el gasto no se puede corregir');
    }
    assertCanAccessSession(session, userId, roleSlug);

    if (patch.amount !== undefined && patch.amount <= 0) {
        throw badRequest('El monto debe ser mayor a cero');
    }
    if (patch.reason !== undefined && !patch.reason.trim()) {
        throw badRequest('El motivo es requerido');
    }
    // SPEC 72: convertir un gasto en pago a proveedor saltaría «Pagar a proveedor».
    if (patch.category === 'supplier' && movement.category !== 'supplier') {
        throw badRequest(SUPPLIER_EXPENSE_BLOCKED_MESSAGE);
    }

    // La descripción obligatoria se valida contra la categoría **resultante**,
    // no contra la que traía: cambiar a "Insumos" sin describir dejaría un gasto
    // que el alta jamás habría aceptado.
    const category = patch.category ?? movement.category ?? undefined;
    const description = patch.description ?? movement.description ?? undefined;
    if (
        category !== undefined &&
        EXPENSE_CATEGORIES_REQUIRING_DESCRIPTION.has(category) &&
        !description?.trim()
    ) {
        throw badRequest('La descripción es requerida para esta categoría');
    }

    return cashMovementsRepo.updateMovement(movementId, {
        ...(patch.amount !== undefined ? { amount: patch.amount } : {}),
        ...(patch.reason !== undefined ? { reason: patch.reason.trim() } : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.description !== undefined
            ? { description: patch.description.trim() || null }
            : {}),
    });
};

/**
 * Caja de la farmacia (solo admin): entrada o salida de efectivo que **puede ir
 * sin turno**. Si viene `cashSessionId`, el movimiento se cuelga de ese turno y
 * baja/sube su efectivo esperado como cualquier otro; si no, queda con
 * `cashSessionId: null` y no entra a ningún corte —`buildSummary` filtra por
 * sesión, así que los sueltos quedan fuera solos.
 *
 * A diferencia de `addMovement`, esta sí audita: sacar efectivo sin ticket que
 * lo respalde es exactamente lo que la bitácora existe para rastrear.
 */
export const addCashBoxMovement = async (
    userId: string,
    roleSlug: string,
    input: {
        type: 'deposit' | 'withdrawal';
        amount: number;
        reason: string;
        cashSessionId?: string;
        /** Rama de la que sale o a la que entra (SPEC 70); ausente = farmacia. */
        branch?: CashBranch;
        description?: string;
        appVersion?: string;
        occurredAt?: string;
        /** Destino del retiro y origen del depósito (SPEC 73). */
        destination?: CashWithdrawalDestination;
        bankAccountId?: string;
        source?: CashDepositSource;
        createdByLabel?: string;
    },
): Promise<CashMovement> => {
    // Antes del turno: un destino inválido no debe costar lecturas.
    const resolved = resolveDestination(input, roleSlug);
    let cashSessionId: string | null = null;
    if (input.cashSessionId) {
        const session = await cashSessionsRepo.getCashSessionById(input.cashSessionId);
        if (!session) {
            throw notFound('Turno de caja');
        }
        if (session.closedAt) {
            throw badRequest('El turno de caja ya está cerrado');
        }
        cashSessionId = session.id;
    }

    const movement = await commitDestinedMovement({
        cashSessionId,
        type: input.type,
        amount: input.amount,
        reason: input.reason,
        resolved,
        createdBy: userId,
        createdByLabel: input.createdByLabel,
        occurredAt: input.occurredAt ? new Date(input.occurredAt) : undefined,
        branch: input.branch,
        roleSlug,
        // Solo el POS manda versión: su cola puede llegar tarde (SPEC 73).
        allowInactiveBank: Boolean(input.appVersion),
    });

    await recordAudit({
        action: 'cashMovement.created',
        entity: 'cashMovement',
        entityId: movement.id,
        summary: `${input.type === 'deposit' ? 'Entrada' : 'Salida'} de efectivo por ` +
            `${input.amount.toFixed(2)}: ${input.reason.trim()}` +
            (cashSessionId ? ' (aplicada al turno abierto)' : ' (caja de farmacia, sin turno)'),
        userId,
        roleSlug,
        metadata: {
            type: input.type,
            amount: input.amount,
            cashSessionId,
            branch: input.branch ?? 'pharmacy',
            destination: movement.destination ?? null,
            source: movement.source ?? null,
        },
    });

    return movement;
};

/**
 * Auditoría global (solo admin): todas las cajas, con filtros opcionales.
 * Pagina de verdad (`page` + `meta`): antes solo aceptaba `limit`, así que los
 * cortes más allá del tope no eran alcanzables desde ninguna pantalla.
 */
export const listCashSessions = async (filters: {
    from?: string;
    to?: string;
    openedBy?: string;
    adjustmentStatus?: CashAdjustmentStatus;
    needsReview?: boolean;
    open?: boolean;
    page?: number;
    limit?: number;
}): Promise<{ items: CashSessionWithUsers[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const { items, total } = await cashSessionsRepo.listCashSessions({ ...filters, page, limit });
    return { items: await attachUserLabels(items), meta: buildListMeta(page, limit, total) };
};

/**
 * Corte con el nombre de quien lo abrió y lo cerró. `openedBy`/`closedBy` son
 * uids: una pantalla de auditoría que solo muestra `BigLX3wed1Peu...` no permite
 * auditar nada, porque el admin no sabe de quién es esa caja.
 */
export type CashSessionWithUsers = CashSession & {
    openedByLabel: string | null;
    closedByLabel: string | null;
};

/**
 * Resuelve los uids de la página en un solo lote. `getUserProfile` cachea por
 * proceso, así que un listado de un mismo cajero cuesta una lectura, no una por
 * renglón.
 */
const attachUserLabels = async (sessions: CashSession[]): Promise<CashSessionWithUsers[]> => {
    const uids = [
        ...new Set(
            sessions.flatMap((session) => [session.openedBy, session.closedBy]).filter(
                (uid): uid is string => Boolean(uid),
            ),
        ),
    ];
    const profiles = new Map(
        await Promise.all(
            uids.map(async (uid) => [uid, await usersRepo.getUserProfile(uid)] as const),
        ),
    );
    const labelOf = (uid: string | null): string | null => {
        if (!uid) {
            return null;
        }
        const profile = profiles.get(uid);
        return profile?.displayName || profile?.email || null;
    };

    return sessions.map((session) => ({
        ...session,
        openedByLabel: labelOf(session.openedBy),
        closedByLabel: labelOf(session.closedBy),
    }));
};

/** Auditoría global (solo admin): depósitos/retiros/gastos de todas las cajas. */
export const listAllMovements = async (filters: {
    from?: string;
    to?: string;
    type?: CashMovement['type'];
    category?: ExpenseCategory;
    cashSessionId?: string;
    destination?: CashWithdrawalDestination;
    page?: number;
    limit?: number;
}): Promise<{ items: CashMovement[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const { items, total } = await cashMovementsRepo.listAllMovements({ ...filters, page, limit });
    return { items, meta: buildListMeta(page, limit, total) };
};

/**
 * Un admin aprueba o rechaza el ajuste de un turno ya cerrado con diferencia.
 * Solo tiene sentido sobre un turno con ajuste realmente pendiente: aprobar
 * dos veces, o aprobar uno que nunca tuvo diferencia, no debe ser posible.
 */
export const reviewAdjustment = async (
    id: string,
    reviewerId: string,
    decision: 'approved' | 'rejected',
    note?: string,
): Promise<CashSession> => {
    const session = await cashSessionsRepo.getCashSessionById(id);
    if (!session) {
        throw notFound('Turno de caja');
    }
    if (!session.hasPendingAdjustment || session.adjustmentStatus !== 'pending') {
        throw badRequest('Este turno no tiene un ajuste pendiente de revisión');
    }
    const reviewed = await cashSessionsRepo.reviewAdjustment(id, {
        adjustmentStatus: decision,
        adjustmentReviewedBy: reviewerId,
        adjustmentNote: note?.trim() || null,
    });
    await recordAudit({
        action: 'cash_session.adjustment_reviewed',
        entity: 'cashSession',
        entityId: id,
        summary: `Ajuste de corte ${decision === 'approved' ? 'aprobado' : 'rechazado'} ` +
            `(diferencia ${session.cashDifference?.toFixed(2) ?? '?'})`,
        userId: reviewerId,
        roleSlug: 'admin',
        metadata: { decision, note: note ?? null, cashDifference: session.cashDifference ?? null },
    });
    return reviewed;
};
