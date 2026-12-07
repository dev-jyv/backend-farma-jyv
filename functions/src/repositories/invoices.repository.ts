import { Invoice, SupplierPayment } from '../types';
import { db, fromDate, now } from '../utils/firestore';
import { toRangeEnd, toRangeStart } from '../utils/calendar-date';
import { badRequest, conflict, notFound } from '../utils/errors';
import { normalizeInvoiceFolio } from '../utils/invoice-folio';

const collection = () => db().collection('invoices');

const paymentsCollection = () => db().collection('supplierPayments');

const mapInvoice = (doc: FirebaseFirestore.DocumentSnapshot): Invoice => {
    const data = doc.data()!;
    return {
        id: doc.id,
        ...data,
        hasInvoice: data.hasInvoice ?? Boolean(data.storagePath),
    } as Invoice;
};

type InvoiceFilters = {
    supplierId?: string;
    from?: string;
    to?: string;
    hasInvoice?: boolean;
};

const buildInvoicesQuery = (filters: InvoiceFilters): FirebaseFirestore.Query => {
    let query: FirebaseFirestore.Query = collection();

    if (filters.supplierId) {
        query = query.where('supplierId', '==', filters.supplierId);
    }

    if (filters.hasInvoice !== undefined) {
        query = query.where('hasInvoice', '==', filters.hasInvoice);
    }

    if (filters.from) {
        query = query.where('invoiceDate', '>=', toRangeStart(filters.from));
    }

    if (filters.to) {
        query = query.where('invoiceDate', '<=', toRangeEnd(filters.to));
    }

    return query;
};

/** `maxDocs` acota la lectura a las facturas más recientes (por `invoiceDate`). */
export const listInvoices = async (
    filters: InvoiceFilters,
    maxDocs?: number,
): Promise<Invoice[]> => {
    let query = buildInvoicesQuery(filters).orderBy('invoiceDate', 'desc');

    if (maxDocs !== undefined) {
        query = query.limit(maxDocs);
    }

    const snapshot = await query.get();
    return snapshot.docs.map((doc) => mapInvoice(doc));
};

/** Total que coincide con los filtros: `count()` cobra ~1 lectura por cada 1,000 docs. */
export const countInvoices = async (filters: InvoiceFilters): Promise<number> => {
    const snapshot = await buildInvoicesQuery(filters).count().get();
    return snapshot.data().count;
};

export const getInvoiceById = async (id: string): Promise<Invoice | null> => {
    const doc = await collection().doc(id).get();
    if (!doc.exists) {
        return null;
    }
    return mapInvoice(doc);
};

/**
 * `true` si queda saldo por pagar. Mismo redondeo a centavos que `settlementOf`
 * (`invoices.service.ts`) para que el marcador y el saldo calculado coincidan.
 */
export const isOutstanding = (totalAmount: number, paidTotal: number): boolean =>
    Math.round((totalAmount - paidTotal) * 100) / 100 > 0;

export const createInvoice = async (
    id: string,
    data: Omit<Invoice, 'id' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy'>,
    userId: string,
): Promise<Invoice> => (await createInvoiceWithPayment(id, data, userId)).invoice;

export const createInvoiceWithPayment = async (
    id: string,
    data: Omit<Invoice, 'id' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy'>,
    userId: string,
    /** Factura que nace pagada (SPEC 72): el abono va en la misma transacción. */
    payment?: PaymentWriteInput,
): Promise<{ invoice: Invoice; payment: SupplierPayment | null }> => {
    const firestore = db();
    const timestamp = now();
    const folioKey = normalizeInvoiceFolio(data.invoiceNumber);
    const payload = {
        ...data,
        ...(folioKey ? { folioKey } : {}),
        // Solo las facturas con control de saldo llevan el marcador; las `legacy`
        // (sin `paidTotal`) no deben aparecer como deuda.
        ...(data.paidTotal !== undefined
            ? { outstanding: isOutstanding(data.totalAmount, data.paidTotal) }
            : {}),
        createdAt: timestamp,
        createdBy: userId,
        updatedAt: timestamp,
        updatedBy: userId,
    };

    return firestore.runTransaction(async (transaction) => {
        // Por folio normalizado (SPEC 58) y, para las facturas anteriores sin
        // `folioKey`, por el texto exacto. Las dos dentro de la transacción: dos
        // altas simultáneas del mismo folio no pueden pasar las dos.
        const bySupplier = collection().where('supplierId', '==', data.supplierId);
        const [byKey, byText] = await Promise.all([
            folioKey
                ? transaction.get(bySupplier.where('folioKey', '==', folioKey).limit(1))
                : Promise.resolve(null),
            transaction.get(bySupplier.where('invoiceNumber', '==', data.invoiceNumber).limit(1)),
        ]);
        if ((byKey && !byKey.empty) || !byText.empty) {
            throw conflict('Ya existe una factura con ese número para este proveedor');
        }
        const context = payment
            ? await readPaymentContext(transaction, data.supplierId, payment)
            : null;
        transaction.set(collection().doc(id), payload);
        if (!payment || !context) {
            return { invoice: { id, ...payload } as Invoice, payment: null };
        }
        const written = writePaymentInTransaction(
            transaction,
            { id, ...payload } as Invoice,
            { ...payment, supplierName: context.supplierName },
            timestamp,
        );
        return { invoice: written.invoice, payment: written.payment };
    });
};

export const generateInvoiceId = (): string => collection().doc().id;

/**
 * Facturas con saldo por pagar, para cuentas por pagar y los selectores.
 *
 * Lee solo las marcadas `outstanding` (SPEC 13) en vez de todas las facturas con
 * control de saldo: las pagadas se acumulan sin aportar nada. Las `legacy` (sin
 * `paidTotal`) no llevan el marcador y quedan fuera, como se espera. Un documento
 * con `paidTotal` pero sin marcador no aparece hasta correr
 * `npm run backfill:outstanding`.
 */
export const listOutstandingInvoices = async (): Promise<Invoice[]> => {
    const snapshot = await collection().where('outstanding', '==', true).get();
    return snapshot.docs.map((doc) => mapInvoice(doc));
};

/**
 * Corrige los datos **contables** de una factura: vencimiento y desglose de
 * impuestos. Nada más. El folio, el proveedor y el importe siguen siendo de solo
 * alta: cambiarlos reescribiría el documento que la factura representa, mientras
 * que estos dos campos son captura que puede llegar después del alta.
 */
export const updateInvoiceAccounting = async (
    id: string,
    patch: {
        dueDate?: Date | null;
        taxes?: Invoice['taxes'];
    },
    userId: string,
): Promise<Invoice> => {
    const data: Record<string, unknown> = { updatedAt: now(), updatedBy: userId };
    if (patch.dueDate !== undefined) {
        data.dueDate = patch.dueDate ? fromDate(patch.dueDate) : null;
    }
    if (patch.taxes !== undefined) {
        data.taxes = patch.taxes ?? null;
    }

    const ref = collection().doc(id);
    await ref.update(data);
    return mapInvoice(await ref.get());
};

/**
 * Cancela un abono con una **contrapartida**: guarda un segundo abono por el
 * importe en negativo y marca el original como cancelado. No se borra nada.
 *
 * Borrar el renglón dejaría una factura cuyo saldo subió sin que nada explique
 * por qué; la contrapartida deja las dos mitades a la vista, que es como se
 * corrige dinero ya registrado.
 */
export const voidPayment = async (
    paymentId: string,
    input: { reason: string; userId: string; userLabel?: string },
): Promise<{ reversal: SupplierPayment; invoice: Invoice }> => {
    const firestore = db();
    const paymentRef = paymentsCollection().doc(paymentId);
    const reversalRef = paymentsCollection().doc();
    const timestamp = now();

    return firestore.runTransaction(async (transaction) => {
        const paymentDoc = await transaction.get(paymentRef);
        if (!paymentDoc.exists) {
            throw notFound('Abono');
        }
        const payment = { id: paymentDoc.id, ...paymentDoc.data() } as SupplierPayment;

        if (payment.voidedAt) {
            throw badRequest('Este abono ya fue cancelado');
        }
        if (payment.amount < 0) {
            throw badRequest('Una contrapartida no se cancela: cancela el abono original');
        }
        // Un no conciliado nunca sumó a la factura: se resuelve, no se cancela.
        if (payment.status === 'unreconciled' || payment.status === 'discarded') {
            throw badRequest('Este abono no está aplicado: resuélvelo en «No conciliados»');
        }

        const invoiceRef = collection().doc(payment.invoiceId);
        // SPEC 72: si el efectivo salió de un turno que sigue abierto, el reverso
        // regresa al mismo turno. Cerrado, no se toca: lo arregla el ajuste de corte.
        const sessionDoc = payment.cashSessionId
            ? await transaction.get(db().collection('cashSessions').doc(payment.cashSessionId))
            : null;
        const reverseToSession = sessionDoc?.exists && !sessionDoc.data()?.closedAt
            ? sessionDoc.id
            : null;
        const invoiceDoc = await transaction.get(invoiceRef);
        if (!invoiceDoc.exists) {
            throw notFound('Factura');
        }
        const invoice = mapInvoice(invoiceDoc);
        const paidTotal = Math.round(((invoice.paidTotal ?? 0) - payment.amount) * 100) / 100;

        const reversal = {
            invoiceId: payment.invoiceId,
            supplierId: payment.supplierId,
            amount: -payment.amount,
            paymentMethod: payment.paymentMethod,
            // El reverso se fecha **hoy**, no en la fecha del abono cancelado: el
            // dinero regresa cuando se corrige, y antedatarlo movería el saldo de
            // un periodo que pudo haberse reportado ya.
            paidAt: timestamp,
            reference: null,
            notes: input.reason,
            // La contrapartida vuelve a la **misma cuenta** de la que salió el
            // dinero. Sin esto el saldo bancario se quedaba bajo para siempre:
            // el abono lo descontó y su reverso no se lo devolvía a nadie.
            bankAccountId: payment.bankAccountId ?? null,
            createdBy: input.userId,
            createdByLabel: input.userLabel ?? null,
            createdAt: timestamp,
            voidsPaymentId: paymentId,
            cashSessionId: reverseToSession,
        };

        transaction.set(reversalRef, reversal);
        if (reverseToSession) {
            transaction.set(db().collection('cashMovements').doc(), {
                cashSessionId: reverseToSession,
                type: 'deposit',
                amount: payment.amount,
                reason: `Cancelación de pago a proveedor: ${input.reason}`,
                category: null,
                description: null,
                createdBy: input.userId,
                createdByLabel: input.userLabel ?? null,
                paymentMethod: 'cash',
                bankAccountId: null,
                occurredAt: timestamp,
                createdAt: timestamp,
                branch: 'pharmacy',
                supplierPaymentId: paymentId,
            });
        }
        transaction.update(paymentRef, {
            voidedAt: timestamp,
            voidedBy: input.userId,
            voidReason: input.reason,
        });
        const outstanding = isOutstanding(invoice.totalAmount, paidTotal);
        transaction.update(invoiceRef, {
            paidTotal,
            outstanding,
            updatedAt: timestamp,
            updatedBy: input.userId,
        });

        return {
            reversal: { id: reversalRef.id, ...reversal },
            invoice: { ...invoice, paidTotal, outstanding },
        };
    });
};

/** Abonos por fecha de pago; para el flujo de efectivo del balance. */
export const listPaymentsForPeriod = async (filters: {
    from?: Date;
    to: Date;
}): Promise<SupplierPayment[]> => {
    let query = paymentsCollection().orderBy('paidAt', 'desc') as FirebaseFirestore.Query;
    if (filters.from) {
        query = query.where('paidAt', '>=', fromDate(filters.from));
    }
    query = query.where('paidAt', '<=', fromDate(filters.to));
    const snapshot = await query.get();
    return snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }) as SupplierPayment);
};

export const getPaymentById = async (id: string): Promise<SupplierPayment | null> => {
    const doc = await paymentsCollection().doc(id).get();
    return doc.exists ? ({ id: doc.id, ...doc.data() } as SupplierPayment) : null;
};

export const listPaymentsForInvoice = async (
    invoiceId: string,
): Promise<SupplierPayment[]> => {
    const snapshot = await paymentsCollection()
        .where('invoiceId', '==', invoiceId)
        .get();
    const payments = snapshot.docs.map(
        (doc) => ({ id: doc.id, ...doc.data() }) as SupplierPayment,
    );
    // Orden en memoria: ordenar por `paidAt` en la consulta exigiría un índice
    // compuesto con `invoiceId`, y una factura no tiene tantos abonos.
    return payments.sort((a, b) => b.paidAt.toMillis() - a.paidAt.toMillis());
};

export type PaymentWriteInput = {
    amount: number;
    paymentMethod: SupplierPayment['paymentMethod'];
    paidAt?: Date;
    reference?: string;
    notes?: string;
    /** Cuenta de la que salió el pago, cuando no fue en efectivo. */
    bankAccountId?: string;
    createdBy: string;
    createdByLabel?: string;
    /** Turno del que sale el efectivo (SPEC 72). */
    cashSessionId?: string;
    /** De la cola del POS: si excede el saldo, queda no conciliado (SPEC 72). */
    offline?: boolean;
    /**
     * Regla de acceso al turno (`assertCanAccessSession`). La pasa el servicio
     * para que el repositorio no dependa de otro servicio.
     */
    assertSessionAccess?: (session: { openedBy: string }) => void;
};

type SessionData = { openedBy: string; closedAt?: unknown };

/**
 * Lecturas del abono que hay que hacer antes de cualquier escritura de la
 * transacción: el turno (si sale del cajón) y el proveedor, para el motivo del
 * retiro y para rechazar un proveedor inactivo.
 */
export const readPaymentContext = async (
    transaction: FirebaseFirestore.Transaction,
    supplierId: string,
    input: Pick<PaymentWriteInput, 'cashSessionId' | 'assertSessionAccess'>,
): Promise<{ supplierName: string }> => {
    const firestore = db();
    const [supplierDoc, sessionDoc] = await Promise.all([
        transaction.get(firestore.collection('suppliers').doc(supplierId)),
        input.cashSessionId
            ? transaction.get(firestore.collection('cashSessions').doc(input.cashSessionId))
            : Promise.resolve(null),
    ]);
    if (!supplierDoc.exists) {
        throw notFound('Proveedor');
    }
    if (supplierDoc.data()?.isActive === false) {
        throw badRequest('El proveedor no está activo');
    }
    if (sessionDoc) {
        if (!sessionDoc.exists) {
            throw badRequest('El turno de caja no existe');
        }
        const session = sessionDoc.data() as SessionData;
        if (session.closedAt) {
            throw conflict('El turno de caja ya está cerrado', 'SESSION_CLOSED');
        }
        input.assertSessionAccess?.(session);
    }
    return { supplierName: String(supplierDoc.data()?.name ?? '') };
};

/**
 * Escribe el abono, su retiro ligado (si sale del cajón) y el saldo de la
 * factura. Solo escrituras: las lecturas ya pasaron por `readPaymentContext` y
 * la factura se leyó en la misma transacción.
 *
 * Un abono `offline` que excede el saldo se guarda como `unreconciled`: no
 * suma a `paidTotal`, pero su retiro sí se escribe porque el efectivo ya salió
 * del cajón y el corte tiene que cuadrar.
 */
export const writePaymentInTransaction = (
    transaction: FirebaseFirestore.Transaction,
    invoice: Invoice,
    input: PaymentWriteInput & { supplierName: string },
    timestamp: FirebaseFirestore.Timestamp,
): { payment: SupplierPayment; invoice: Invoice; movementId: string | null } => {
    // `legacy` (sin `paidTotal`) se da por saldada; abonarle sería registrar
    // un pago contra una deuda que este módulo declaró inexistente.
    if (invoice.paidTotal === undefined) {
        throw badRequest(
            'Esta factura es anterior a cuentas por pagar y se dio por saldada',
        );
    }

    const balance = invoice.totalAmount - invoice.paidTotal;
    // Un centavo de tolerancia, el mismo que valida el desglose: el abono
    // que cierra la factura no tiene por qué caer al céntimo exacto.
    const exceeds = input.amount > balance + 0.01;
    if (exceeds && !input.offline) {
        throw badRequest(
            `El abono supera el saldo de la factura (${balance.toFixed(2)})`,
        );
    }

    const paymentRef = paymentsCollection().doc();
    const paidAt = input.paidAt ? fromDate(input.paidAt) : timestamp;
    const payment = {
        invoiceId: invoice.id,
        supplierId: invoice.supplierId,
        amount: input.amount,
        paymentMethod: input.paymentMethod,
        paidAt,
        reference: input.reference ?? null,
        notes: input.notes ?? null,
        bankAccountId: input.paymentMethod === 'cash'
            ? null
            : (input.bankAccountId ?? null),
        createdBy: input.createdBy,
        createdByLabel: input.createdByLabel ?? null,
        createdAt: timestamp,
        cashSessionId: input.cashSessionId ?? null,
        ...(exceeds ? { status: 'unreconciled' as const, resolvedAt: null } : {}),
    };
    transaction.set(paymentRef, payment);

    let movementId: string | null = null;
    if (input.cashSessionId) {
        const movementRef = db().collection('cashMovements').doc();
        movementId = movementRef.id;
        transaction.set(movementRef, {
            cashSessionId: input.cashSessionId,
            type: 'withdrawal',
            amount: input.amount,
            reason: `Pago a ${input.supplierName}, factura ${invoice.invoiceNumber}`,
            category: null,
            description: null,
            createdBy: input.createdBy,
            createdByLabel: input.createdByLabel ?? null,
            paymentMethod: 'cash',
            bankAccountId: null,
            occurredAt: timestamp,
            createdAt: timestamp,
            branch: 'pharmacy',
            supplierPaymentId: paymentRef.id,
        });
    }

    if (exceeds) {
        return { payment: { id: paymentRef.id, ...payment }, invoice, movementId };
    }

    // Redondeo a centavos: sumar flotantes abono tras abono deja un saldo de
    // 0.0000001 que nunca llega a "pagada".
    const paidTotal = Math.round((invoice.paidTotal + input.amount) * 100) / 100;
    const outstanding = isOutstanding(invoice.totalAmount, paidTotal);
    transaction.update(collection().doc(invoice.id), {
        paidTotal,
        outstanding,
        lastPaymentAt: paidAt,
        updatedAt: timestamp,
        updatedBy: input.createdBy,
    });

    return {
        payment: { id: paymentRef.id, ...payment },
        invoice: { ...invoice, paidTotal, outstanding, lastPaymentAt: paidAt },
        movementId,
    };
};

/**
 * Registra un abono y actualiza el saldo de la factura **en una transacción**.
 *
 * Las dos escrituras van juntas a propósito: un abono guardado sin su efecto en
 * `paidTotal` deja una factura que se ve pendiente y ya está pagada, y el saldo
 * actualizado sin el abono deja dinero sin rastro de a quién se le dio. La
 * lectura de la factura ocurre dentro de la transacción, así que dos abonos
 * simultáneos no pueden sobregirar la factura: el segundo reintenta contra el
 * saldo ya actualizado. Con `cashSessionId` el retiro del turno va en la misma
 * transacción (SPEC 72).
 */
export const registerPayment = async (
    invoiceId: string,
    input: PaymentWriteInput,
): Promise<{ payment: SupplierPayment; invoice: Invoice; movementId: string | null }> => {
    const invoiceRef = collection().doc(invoiceId);
    const timestamp = now();

    return db().runTransaction(async (transaction) => {
        const invoiceDoc = await transaction.get(invoiceRef);
        if (!invoiceDoc.exists) {
            throw notFound('Factura');
        }
        const invoice = mapInvoice(invoiceDoc);
        const { supplierName } = await readPaymentContext(
            transaction, invoice.supplierId, input,
        );
        return writePaymentInTransaction(
            transaction, invoice, { ...input, supplierName }, timestamp,
        );
    });
};

/** Abonos no conciliados pendientes de resolver (SPEC 72). */
export const listUnreconciledPayments = async (): Promise<SupplierPayment[]> => {
    const snapshot = await paymentsCollection()
        .where('status', '==', 'unreconciled')
        .get();
    return snapshot.docs
        .map((doc) => ({ id: doc.id, ...doc.data() }) as SupplierPayment)
        .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
};

/**
 * Resuelve un abono no conciliado (SPEC 72): `apply` lo liga a otra factura del
 * mismo proveedor con saldo y le suma el importe; `discard` lo cierra sin tocar
 * ninguna factura. Su retiro de caja, si lo hubo, no cambia: el efectivo salió.
 */
export const resolveUnreconciledPayment = async (
    paymentId: string,
    input: { action: 'apply' | 'discard'; invoiceId?: string; reason: string; userId: string },
): Promise<{ payment: SupplierPayment; invoice: Invoice | null }> => {
    const paymentRef = paymentsCollection().doc(paymentId);
    const timestamp = now();

    return db().runTransaction(async (transaction) => {
        const paymentDoc = await transaction.get(paymentRef);
        if (!paymentDoc.exists) {
            throw notFound('Abono');
        }
        const payment = { id: paymentDoc.id, ...paymentDoc.data() } as SupplierPayment;
        if (payment.status !== 'unreconciled') {
            throw conflict('Este abono no está pendiente de conciliar');
        }

        const resolution = {
            resolvedAt: timestamp,
            resolvedBy: input.userId,
            resolutionReason: input.reason,
        };

        if (input.action === 'discard') {
            transaction.update(paymentRef, { ...resolution, status: 'discarded' });
            return {
                payment: { ...payment, ...resolution, status: 'discarded' as const },
                invoice: null,
            };
        }

        const invoiceRef = collection().doc(input.invoiceId!);
        const invoiceDoc = await transaction.get(invoiceRef);
        if (!invoiceDoc.exists) {
            throw notFound('Factura');
        }
        const invoice = mapInvoice(invoiceDoc);
        if (invoice.supplierId !== payment.supplierId) {
            throw badRequest('La factura es de otro proveedor');
        }
        if (invoice.paidTotal === undefined) {
            throw badRequest(
                'Esta factura es anterior a cuentas por pagar y se dio por saldada',
            );
        }
        const balance = invoice.totalAmount - invoice.paidTotal;
        if (payment.amount > balance + 0.01) {
            throw badRequest(
                `El abono supera el saldo de la factura (${balance.toFixed(2)})`,
            );
        }

        const paidTotal = Math.round((invoice.paidTotal + payment.amount) * 100) / 100;
        const outstanding = isOutstanding(invoice.totalAmount, paidTotal);
        const applied = {
            ...resolution,
            status: 'applied' as const,
            invoiceId: invoice.id,
            originalInvoiceId: payment.invoiceId,
        };
        transaction.update(paymentRef, applied);
        transaction.update(invoiceRef, {
            paidTotal,
            outstanding,
            lastPaymentAt: payment.paidAt,
            updatedAt: timestamp,
            updatedBy: input.userId,
        });
        return {
            payment: { ...payment, ...applied },
            invoice: { ...invoice, paidTotal, outstanding, lastPaymentAt: payment.paidAt },
        };
    });
};
