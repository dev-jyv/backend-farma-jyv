import { WITHDRAWAL_DESTINATION_REQUIRED_FROM_VERSION } from '../constants/expenses';
import * as accountingRepo from '../repositories/accounting.repository';
import * as bankRepo from '../repositories/bank.repository';
import * as cashMovementsRepo from '../repositories/cash-movements.repository';
import {
    CashBranch,
    CashDepositSource,
    CashMovement,
    CashWithdrawalDestination,
    EquityMovement,
} from '../types';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors';
import { db, now } from '../utils/firestore';
import { isVersionAtLeast } from '../utils/version';
import { assertPeriodOpen } from './accounting-core.service';
import { writeAuditInTransaction } from './audit.service';

/**
 * Retiros con destino y depósitos con origen (SPEC 73).
 *
 * Un retiro `owner` escribe en la misma transacción el `EquityMovement` del
 * socio; uno `bank`, el traspaso de entrada a la cuenta. Así el balance cuenta
 * el efectivo una sola vez (salida de caja) y la contrapartida queda en capital
 * o en bancos, nunca en los dos.
 */

export const OWNER_NAME_MISSING = 'Configura el nombre del socio en Contabilidad';

const ADMIN_SLUG = 'admin';

export interface DestinationInput {
    type: CashMovement['type'];
    reason: string;
    description?: string;
    destination?: CashWithdrawalDestination;
    bankAccountId?: string;
    source?: CashDepositSource;
    appVersion?: string;
}

export interface ResolvedDestination {
    destination?: CashWithdrawalDestination;
    source?: CashDepositSource;
    bankAccountId?: string;
    description?: string;
    destinationDefaulted?: boolean;
}

/**
 * Destino que se guarda. Un retiro sin destino de un POS anterior se acepta como
 * `other` con su motivo de descripción: rechazarlo trabaría la cola de la caja.
 * `owner` (retiro o aportación) es solo de admin.
 */
export const resolveDestination = (
    input: DestinationInput,
    roleSlug: string,
): ResolvedDestination => {
    const description = input.description?.trim() || undefined;
    if (input.type === 'deposit') {
        if (input.source === 'owner' && roleSlug !== ADMIN_SLUG) {
            throw forbidden('Solo un administrador puede registrar una aportación del socio');
        }
        return { ...(input.source ? { source: input.source } : {}), description };
    }
    if (input.type !== 'withdrawal') {
        return { description };
    }
    if (!input.destination) {
        if (isVersionAtLeast(input.appVersion, WITHDRAWAL_DESTINATION_REQUIRED_FROM_VERSION)) {
            throw badRequest('Elige el destino del retiro');
        }
        return {
            destination: 'other',
            destinationDefaulted: true,
            description: description ?? input.reason.trim(),
        };
    }
    if (input.destination === 'owner' && roleSlug !== ADMIN_SLUG) {
        throw forbidden('Solo un administrador puede registrar un retiro del socio');
    }
    return {
        destination: input.destination,
        description,
        ...(input.destination === 'bank' ? { bankAccountId: input.bankAccountId } : {}),
    };
};

const needsOwner = (type: CashMovement['type'], resolved: ResolvedDestination): boolean =>
    (type === 'withdrawal' && resolved.destination === 'owner') ||
    (type === 'deposit' && resolved.source === 'owner');

/**
 * Registra un depósito o retiro con su destino en una transacción: lee la
 * configuración (socio) y la cuenta antes de escribir.
 *
 * `allowInactiveBank`: la cola del POS puede subir un retiro a una cuenta que se
 * desactivó después; el dinero ya salió, así que se acepta con `review`.
 */
export const commitDestinedMovement = async (input: {
    cashSessionId: string | null;
    type: 'deposit' | 'withdrawal';
    amount: number;
    reason: string;
    resolved: ResolvedDestination;
    createdBy: string;
    createdByLabel?: string;
    occurredAt?: Date;
    branch?: CashBranch;
    roleSlug: string;
    allowInactiveBank?: boolean;
}): Promise<CashMovement> => {
    const { resolved } = input;
    const owner = needsOwner(input.type, resolved);
    // Todo movimiento fechado cuenta en su periodo: uno cerrado no cambia de cifra.
    if (owner || input.occurredAt) {
        await assertPeriodOpen(
            input.occurredAt ?? new Date(),
            owner ? 'Movimiento del socio' : 'Movimiento de caja',
        );
    }
    const bankAccountId = input.type === 'withdrawal' && resolved.destination === 'bank'
        ? resolved.bankAccountId
        : undefined;
    if (input.type === 'withdrawal' && resolved.destination === 'bank' && !bankAccountId) {
        throw badRequest('Elige la cuenta a la que se depositó');
    }

    return db().runTransaction(async (transaction) => {
        const [settingsDoc, accountDoc] = await Promise.all([
            owner ? transaction.get(accountingRepo.settingsRef()) : Promise.resolve(null),
            bankAccountId
                ? transaction.get(db().collection('bankAccounts').doc(bankAccountId))
                : Promise.resolve(null),
        ]);
        const partner = (settingsDoc?.data()?.ownerName as string | undefined)?.trim();
        if (owner && !partner) {
            throw badRequest(OWNER_NAME_MISSING);
        }
        let review = false;
        if (accountDoc) {
            if (!accountDoc.exists) {
                throw notFound('Cuenta bancaria');
            }
            if (accountDoc.data()?.isActive === false) {
                if (!input.allowInactiveBank) {
                    throw badRequest('La cuenta bancaria está desactivada');
                }
                review = true;
            }
        }

        const movement = cashMovementsRepo.writeLinkedMovement(transaction, {
            cashSessionId: input.cashSessionId,
            type: input.type,
            amount: input.amount,
            reason: input.reason.trim(),
            description: resolved.description,
            createdBy: input.createdBy,
            createdByLabel: input.createdByLabel,
            occurredAt: input.occurredAt,
            branch: input.branch,
            ...(input.type === 'withdrawal' ? { destination: resolved.destination } : {}),
            ...(input.type === 'deposit' ? { source: resolved.source } : {}),
            bankAccountId,
            destinationDefaulted: resolved.destinationDefaulted,
            review,
            ...(owner
                ? {
                    equity: {
                        type: input.type === 'withdrawal' ? 'withdrawal' : 'contribution',
                        partner: partner!,
                    },
                }
                : {}),
            ...(bankAccountId
                ? { bankTransfer: { accountId: bankAccountId, direction: 'in' } }
                : {}),
        });

        if (review) {
            writeAuditInTransaction(transaction, {
                action: 'cash.withdrawal_review',
                entity: 'cashMovement',
                entityId: movement.id,
                summary: `Retiro de ${input.amount.toFixed(2)} a una cuenta desactivada ` +
                    `(${accountDoc?.data()?.name ?? bankAccountId}): se aceptó para revisión`,
                userId: input.createdBy,
                roleSlug: input.roleSlug,
                metadata: {
                    cashSessionId: input.cashSessionId,
                    amount: input.amount,
                    bankAccountId,
                },
            });
        }
        return movement;
    });
};

/**
 * Cancela un depósito o retiro escribiendo su reverso (SPEC 73). El original se
 * conserva: el reverso va al mismo turno si sigue abierto y, si ya cerró, sin
 * turno —un corte cerrado no se toca—. Un retiro `owner` lleva enfrente la
 * contrapartida de su `EquityMovement` (capital se corrige con el movimiento
 * contrario, nunca editando) y uno `bank`, el traspaso de salida de la cuenta.
 */
export const cancelCashMovement = async (
    id: string,
    reason: string,
    actor: { userId: string; roleSlug: string; label?: string },
): Promise<{ movement: CashMovement; reversal: CashMovement }> => {
    if (actor.roleSlug !== ADMIN_SLUG) {
        throw forbidden('Solo un administrador puede cancelar un movimiento de caja');
    }
    const ref = cashMovementsRepo.movementRef(id);
    const reversalRef = cashMovementsRepo.movementRef();

    // El reverso de capital se fecha hoy: un periodo cerrado no cambia de cifra.
    const preview = await cashMovementsRepo.getMovementById(id);
    if (preview?.equityMovementId) {
        await assertPeriodOpen(new Date(), 'Cancelación de movimiento del socio');
    }

    return db().runTransaction(async (transaction) => {
        const doc = await transaction.get(ref);
        if (!doc.exists) {
            throw notFound('Movimiento de caja');
        }
        const movement = { id: doc.id, ...doc.data() } as CashMovement;
        if (movement.type === 'expense') {
            throw badRequest('Los gastos se corrigen, no se cancelan');
        }
        if (
            movement.supplierPaymentId || movement.payrollPaymentId ||
            movement.accruedExpenseId || movement.reversesMovementId ||
            (movement.bankAccountId && !movement.bankMovementId)
        ) {
            throw badRequest('Este movimiento se cancela desde el módulo que lo originó');
        }
        // Su reverso no llevaría `regularizationPart` y el balance lo contaría
        // sin contar el original (SPEC 73): se corrige repitiendo la regularización.
        if (movement.regularizationId) {
            throw badRequest(
                'Un movimiento de regularización no se cancela: repite la regularización',
            );
        }
        if (movement.cancelledAt) {
            throw conflict('El movimiento ya estaba cancelado');
        }
        const [sessionDoc, equityDoc] = await Promise.all([
            movement.cashSessionId
                ? transaction.get(db().collection('cashSessions').doc(movement.cashSessionId))
                : Promise.resolve(null),
            movement.equityMovementId
                ? transaction.get(accountingRepo.equityRef(movement.equityMovementId))
                : Promise.resolve(null),
        ]);
        const cashSessionId = sessionDoc?.exists && !sessionDoc.data()?.closedAt
            ? sessionDoc.id
            : null;
        const equity = equityDoc?.exists
            ? ({ id: equityDoc.id, ...equityDoc.data() } as EquityMovement)
            : null;

        const reversal = cashMovementsRepo.writeLinkedMovement(transaction, {
            cashSessionId,
            type: movement.type === 'withdrawal' ? 'deposit' : 'withdrawal',
            amount: movement.amount,
            reason: `Cancelación: ${reason.trim()}`,
            createdBy: actor.userId,
            createdByLabel: actor.label,
            branch: movement.branch,
            // El reverso lleva el destino del original para que el desglose del
            // corte quede neto.
            ...(movement.destination ? { destination: movement.destination } : {}),
            reversesMovementId: movement.id,
            ...(equity
                ? {
                    equity: {
                        type: equity.type === 'withdrawal' ? 'contribution' : 'withdrawal',
                        partner: equity.partner,
                        reversesEquityMovementId: equity.id,
                    },
                }
                : {}),
            ...(movement.bankMovementId && movement.bankAccountId
                ? { bankTransfer: { accountId: movement.bankAccountId, direction: 'out' } }
                : {}),
        }, reversalRef);

        const cancelledAt = now();
        transaction.update(ref, {
            cancelledAt,
            cancelledBy: actor.userId,
            cancelReason: reason.trim(),
            reversalMovementId: reversalRef.id,
        });
        if (equity) {
            transaction.update(accountingRepo.equityRef(equity.id), { cancelledAt });
        }
        writeAuditInTransaction(transaction, {
            action: 'cashMovement.cancelled',
            entity: 'cashMovement',
            entityId: movement.id,
            summary: `${movement.type === 'withdrawal' ? 'Retiro' : 'Depósito'} de ` +
                `${movement.amount.toFixed(2)} cancelado: ${reason.trim()}`,
            userId: actor.userId,
            roleSlug: actor.roleSlug,
            metadata: {
                amount: movement.amount,
                destination: movement.destination ?? null,
                source: movement.source ?? null,
                reversalMovementId: reversalRef.id,
                equityMovementId: equity?.id ?? null,
                cashSessionId,
            },
        });

        return {
            movement: {
                ...movement,
                cancelledAt,
                cancelledBy: actor.userId,
                cancelReason: reason.trim(),
                reversalMovementId: reversalRef.id,
            },
            reversal,
        };
    });
};

/** Cuentas activas que el POS ofrece como destino `bank`: solo id y nombre. */
export const listDestinationBankAccounts = async (): Promise<
    Array<{ id: string; name: string; bank: string }>
> => (await bankRepo.listAccounts()).map((account) => ({
    id: account.id,
    name: account.name,
    bank: account.bank,
}));
