import { REGULARIZED_SUPPLIER_PAYMENTS_DESCRIPTION } from '../constants/expenses';
import * as accountingRepo from '../repositories/accounting.repository';
import * as bankRepo from '../repositories/bank.repository';
import * as cashMovementsRepo from '../repositories/cash-movements.repository';
import * as regularizationsRepo from '../repositories/cash-regularizations.repository';
import * as cashSessionsRepo from '../repositories/cash-sessions.repository';
import * as invoicesRepo from '../repositories/invoices.repository';
import {
    BankAccount,
    CashMovement,
    CashRegularization,
    CashRegularizationPart,
} from '../types';
import { badRequest, conflict, forbidden } from '../utils/errors';
import { db, fromDate, now } from '../utils/firestore';
import { fromCents, toCents } from '../utils/taxes';
import { assertPeriodOpen } from './accounting-core.service';
import { writeAuditInTransaction } from './audit.service';
import { OWNER_NAME_MISSING } from './cash-destinations.service';
import { expectedDrawerAt } from './cash-sessions.service';

/**
 * Regularización del cajón (SPEC 73, solo admin, una sola vez).
 *
 * El «fondo» acumulado de turno en turno no es el efectivo real: salió dinero
 * sin registrarse. Se cuenta el cajón a una fecha de corte, se calcula
 * `esperado − conteo` y se registra como retiros con destino: la parte que
 * explican los abonos y gastos en efectivo sin turno (`other`) y el resto, que
 * el admin reparte entre socio (`owner`) y `other`. Con turno abierto los
 * retiros van a ese turno; sin turno, el siguiente toma el conteo como fondo.
 */

export const NO_SUPPLIER_PAYMENTS_WARNING = 'Regulariza primero las facturas (SPEC 72)';
const EXPLAINED_EXCEEDS_WARNING =
    'Los abonos y gastos sin turno suman más que la diferencia: ' +
    'revisa el conteo o la fecha de corte';

export interface CashRegularizationPreview {
    cutoffAt: string;
    expected: number;
    countedCash: number;
    /** `expected − countedCash`; negativa = sobrante. */
    difference: number;
    supplierPayments: number;
    expenses: number;
    /** Lo que no explican los abonos ni los gastos; se propone como retiro del socio. */
    proposedOwner: number;
    surplus: number;
    /** Turno abierto al que se aplicaría; `null` = fondo del siguiente turno. */
    cashSessionId: string | null;
    previous: { id: string; createdAt: string; countedCash: number } | null;
    warnings: string[];
}

interface PreviewCents {
    preview: CashRegularizationPreview;
    differenceCents: number;
    supplierCents: number;
    expensesCents: number;
    restCents: number;
    previous: CashRegularization | null;
}

const buildPreview = async (countedCash: number, cutoff: Date): Promise<PreviewCents> => {
    const [open, previous, settings] = await Promise.all([
        cashSessionsRepo.listOpenSessions(),
        regularizationsRepo.getLatest(),
        accountingRepo.getSettings(),
    ]);
    if (open.length > 1) {
        throw badRequest(
            `Hay ${open.length} turnos abiertos: deja uno solo abierto antes de regularizar`,
        );
    }
    let expected: number;
    const session = open[0] ?? null;
    if (session) {
        expected = await expectedDrawerAt(session, cutoff);
    } else {
        const last = await cashSessionsRepo.getLastClosedSession();
        if (!last) {
            throw badRequest('No hay turnos de caja para regularizar');
        }
        // Una regularización posterior al último corte ya dejó el cajón en su
        // conteo: repetirla parte de ahí, no vuelve a retirar lo ya retirado.
        const regularizedAfterClose = previous && last.closedAt &&
            previous.cutoffAt.toMillis() > last.closedAt.toMillis();
        expected = regularizedAfterClose
            ? previous.countedCash
            : last.countedCashAmount ?? last.expectedCashAmount ?? 0;
    }
    // Lo explicado se cuenta desde la regularización anterior (o el arranque
    // contable): antes de eso ya quedó regularizado.
    const lower = previous?.cutoffAt.toDate() ?? settings.startDate?.toDate() ?? new Date(0);
    const [payments, movements] = await Promise.all([
        invoicesRepo.listPaymentsForPeriod({ from: lower, to: cutoff }),
        cashMovementsRepo.listForPeriod({ from: lower.toISOString(), to: cutoff.toISOString() }),
    ]);
    const supplierCents = payments
        .filter((payment) =>
            payment.paymentMethod === 'cash' && !payment.cashSessionId &&
            !payment.voidsPaymentId && !payment.voidedAt &&
            (!payment.status || payment.status === 'applied') && payment.amount > 0)
        .reduce((sum, payment) => sum + toCents(payment.amount), 0);
    const expensesCents = movements
        .filter((movement) =>
            movement.type === 'expense' && movement.cashSessionId === null &&
            (movement.paymentMethod ?? 'cash') === 'cash')
        .reduce((sum, movement) => sum + toCents(movement.amount), 0);

    const differenceCents = toCents(expected) - toCents(countedCash);
    const restCents = differenceCents - supplierCents - expensesCents;
    const warnings: string[] = [];
    if (supplierCents === 0) {
        warnings.push(NO_SUPPLIER_PAYMENTS_WARNING);
    }
    if (differenceCents > 0 && restCents < 0) {
        warnings.push(EXPLAINED_EXCEEDS_WARNING);
    }

    return {
        preview: {
            cutoffAt: cutoff.toISOString(),
            expected,
            countedCash,
            difference: fromCents(differenceCents),
            supplierPayments: fromCents(differenceCents > 0 ? supplierCents : 0),
            expenses: fromCents(differenceCents > 0 ? expensesCents : 0),
            proposedOwner: fromCents(Math.max(restCents, 0)),
            surplus: fromCents(Math.max(-differenceCents, 0)),
            cashSessionId: session?.id ?? null,
            previous: previous
                ? {
                    id: previous.id,
                    createdAt: previous.createdAt.toDate().toISOString(),
                    countedCash: previous.countedCash,
                }
                : null,
            warnings,
        },
        differenceCents,
        supplierCents,
        expensesCents,
        restCents,
        previous,
    };
};

export const previewCashRegularization = async (
    input: { countedCash: number; cutoffAt: string },
): Promise<CashRegularizationPreview> =>
    (await buildPreview(input.countedCash, new Date(input.cutoffAt))).preview;

export interface CashRegularizationInput {
    countedCash: number;
    cutoffAt: string;
    split: { owner: number; other: number };
    bankAccount?: { name: string; openingBalance: number; openingDate: string };
    confirmRepeat?: boolean;
}

export const regularizeCash = async (
    input: CashRegularizationInput,
    actor: { userId: string; roleSlug: string; label?: string },
): Promise<{
    regularization: CashRegularization;
    movements: CashMovement[];
    bankAccount: BankAccount | null;
}> => {
    if (actor.roleSlug !== 'admin') {
        throw forbidden('Solo un administrador puede regularizar el efectivo');
    }
    const cutoff = new Date(input.cutoffAt);
    const built = await buildPreview(input.countedCash, cutoff);
    const { preview, differenceCents, supplierCents, expensesCents, restCents, previous } = built;
    if (previous && !input.confirmRepeat) {
        throw conflict(
            `El efectivo ya se regularizó el ${preview.previous!.createdAt.slice(0, 10)}. ` +
            'Confirma que quieres repetirlo.',
        );
    }

    const ownerCents = toCents(input.split.owner);
    const otherCents = toCents(input.split.other);
    if (differenceCents > 0) {
        if (restCents < 0) {
            throw badRequest(EXPLAINED_EXCEEDS_WARNING);
        }
        if (ownerCents + otherCents !== restCents) {
            throw badRequest(
                `El reparto entre socio y otro debe sumar ${fromCents(restCents).toFixed(2)}`,
            );
        }
    } else if (ownerCents + otherCents !== 0) {
        throw badRequest('Sin faltante no hay nada que repartir entre socio y otro');
    }
    // Los retiros y la regularización se fechan al corte: nunca en un periodo cerrado.
    await assertPeriodOpen(cutoff, ownerCents > 0 ? 'Retiro del socio' : 'Regularización');

    const parts: Array<{
        part: CashRegularizationPart;
        cents: number;
        description: string;
    }> = differenceCents > 0
        ? [
            {
                part: 'supplierPayments' as const,
                cents: supplierCents,
                description: REGULARIZED_SUPPLIER_PAYMENTS_DESCRIPTION,
            },
            {
                part: 'expenses' as const,
                cents: expensesCents,
                description: 'Gastos sin turno regularizados',
            },
            { part: 'owner' as const, cents: ownerCents, description: 'Retiro del socio' },
            {
                part: 'other' as const,
                cents: otherCents,
                description: 'Diferencia no explicada en regularización',
            },
        ].filter((entry) => entry.cents > 0)
        : [{
            part: 'surplus' as const,
            cents: -differenceCents,
            description: 'Sobrante en regularización',
        }].filter((entry) => entry.cents > 0);

    const regularizationRef = regularizationsRepo.regularizationRef();
    const reason = 'Regularización de efectivo';

    return db().runTransaction(async (transaction) => {
        // Lo que decidió la vista previa se vuelve a leer aquí: dos regularizaciones
        // a la vez, o un turno que abrió en medio, no deben aplicarse las dos.
        const [latestSnapshot, openSnapshot] = await Promise.all([
            transaction.get(regularizationsRepo.latestQuery()),
            transaction.get(cashSessionsRepo.openSessionsQuery()),
        ]);
        const openIds = openSnapshot.docs.map((doc) => doc.id);
        if (
            (latestSnapshot.docs[0]?.id ?? null) !== (previous?.id ?? null) ||
            openIds.length !== (preview.cashSessionId ? 1 : 0) ||
            (preview.cashSessionId && openIds[0] !== preview.cashSessionId)
        ) {
            throw conflict('La caja cambió mientras se regularizaba: vuelve a intentarlo');
        }
        const [settingsDoc, accounts, sessionDoc] = await Promise.all([
            ownerCents > 0 ? transaction.get(accountingRepo.settingsRef()) : Promise.resolve(null),
            input.bankAccount
                ? bankRepo.getAllAccountsInTransaction(transaction)
                : Promise.resolve([] as BankAccount[]),
            preview.cashSessionId
                ? transaction.get(db().collection('cashSessions').doc(preview.cashSessionId))
                : Promise.resolve(null),
        ]);
        if (sessionDoc && (!sessionDoc.exists || sessionDoc.data()?.closedAt)) {
            throw conflict('El turno abierto cambió mientras se regularizaba: vuelve a intentarlo');
        }
        const partner = (settingsDoc?.data()?.ownerName as string | undefined)?.trim();
        if (ownerCents > 0 && !partner) {
            throw badRequest(OWNER_NAME_MISSING);
        }

        let bankAccount: BankAccount | null = null;
        if (input.bankAccount) {
            const name = input.bankAccount.name.trim();
            const exists = accounts.some(
                (account) => account.name.trim().toLowerCase() === name.toLowerCase(),
            );
            if (!exists) {
                bankAccount = bankRepo.writeAccountInTransaction(transaction, {
                    name,
                    bank: name,
                    openingBalance: input.bankAccount.openingBalance,
                    openingDate: new Date(input.bankAccount.openingDate),
                    createdBy: actor.userId,
                });
            }
        }

        const movements = parts.map((entry) => cashMovementsRepo.writeLinkedMovement(
            transaction,
            {
                cashSessionId: preview.cashSessionId,
                type: entry.part === 'surplus' ? 'deposit' : 'withdrawal',
                amount: fromCents(entry.cents),
                reason,
                description: entry.description,
                createdBy: actor.userId,
                createdByLabel: actor.label,
                occurredAt: cutoff,
                branch: 'pharmacy',
                ...(entry.part === 'surplus'
                    ? { source: 'other' as const }
                    : {
                        destination: entry.part === 'owner'
                            ? 'owner' as const
                            : 'other' as const,
                    }),
                regularizationId: regularizationRef.id,
                regularizationPart: entry.part,
                ...(entry.part === 'owner'
                    ? { equity: { type: 'withdrawal' as const, partner: partner! } }
                    : {}),
            },
        ));

        const breakdown = {
            supplierPayments: differenceCents > 0 ? fromCents(supplierCents) : 0,
            expenses: differenceCents > 0 ? fromCents(expensesCents) : 0,
            owner: fromCents(ownerCents),
            other: fromCents(otherCents),
            surplus: preview.surplus,
        };
        const regularization = {
            cutoffAt: fromDate(cutoff),
            expected: preview.expected,
            countedCash: input.countedCash,
            difference: preview.difference,
            breakdown,
            cashSessionId: preview.cashSessionId,
            pendingForNextSession: preview.cashSessionId === null,
            nextSessionId: null,
            movementIds: movements.map((movement) => movement.id),
            bankAccountId: bankAccount?.id ?? null,
            createdBy: actor.userId,
            createdAt: now(),
        };
        transaction.set(regularizationRef, regularization);
        // Repetir reemplaza a la anterior: el siguiente turno toma solo el último conteo.
        if (previous?.pendingForNextSession) {
            transaction.update(
                regularizationsRepo.regularizationRef(previous.id),
                { pendingForNextSession: false },
            );
        }
        writeAuditInTransaction(transaction, {
            action: 'cash.regularized',
            entity: 'cashSession',
            entityId: preview.cashSessionId ?? regularizationRef.id,
            summary: `Efectivo regularizado: esperado ${preview.expected.toFixed(2)}, ` +
                `contado ${input.countedCash.toFixed(2)}, diferencia ` +
                `${preview.difference.toFixed(2)}`,
            userId: actor.userId,
            roleSlug: actor.roleSlug,
            metadata: {
                regularizationId: regularizationRef.id,
                cutoffAt: cutoff.toISOString(),
                expected: preview.expected,
                countedCash: input.countedCash,
                difference: preview.difference,
                breakdown,
                cashSessionId: preview.cashSessionId,
                repeated: Boolean(previous),
                bankAccountId: bankAccount?.id ?? null,
            },
        });

        return {
            regularization: { id: regularizationRef.id, ...regularization } as CashRegularization,
            movements,
            bankAccount,
        };
    });
};
