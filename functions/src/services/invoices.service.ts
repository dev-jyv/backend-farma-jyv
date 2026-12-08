import {
    ExpensePaymentMethod,
    Invoice,
    InvoicePaymentStatus,
    InvoiceWithDetails,
    Supplier,
    SupplierPayment,
} from '../types';
import { badRequest, forbidden, notFound } from '../utils/errors';
import { buildListMeta, ListMeta, paginate, parsePagination } from '../utils/pagination';
import { getFileMetadata, getFileUrl } from '../utils/storage';
import { calendarDayOf, toCalendarTimestamp } from '../utils/calendar-date';
import type { Timestamp } from 'firebase-admin/firestore';
import * as invoicesRepo from '../repositories/invoices.repository';
import * as suppliersRepo from '../repositories/suppliers.repository';
import { assertPeriodOpen } from './accounting-core.service';
import { recordAudit } from './audit.service';
import { assertCanAccessSession } from './cash-sessions.service';

/**
 * Tope de espera del correo de abono no conciliado: se manda antes de responder
 * pero no puede colgar la cola del POS. Mismo criterio que SPEC 53.
 */
export const SUPPLIER_PAYMENT_ALERT_TIMEOUT_MS = 5_000;

type UnreconciledPaymentAlert = {
    amount: number;
    invoiceNumber: string;
    supplierName: string;
    balance: number;
    paymentMethod: string;
    cashierLabel: string;
};

const notifyUnreconciledPayment = async (input: UnreconciledPaymentAlert): Promise<void> => {
    const send = (async () => {
        const { sendUnreconciledSupplierPaymentAlert } = await import(
            './supplier-payment-alert-sender.service'
        );
        await sendUnreconciledSupplierPaymentAlert(input);
    })().catch((error: unknown) => {
        console.error('No se pudo mandar la alerta de abono no conciliado', {
            invoiceNumber: input.invoiceNumber,
            error: error instanceof Error ? error.message : String(error),
        });
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SUPPLIER_PAYMENT_ALERT_TIMEOUT_MS);
    });
    try {
        await Promise.race([send, timeout]);
    } finally {
        clearTimeout(timer);
    }
};

/** Quién registra el abono; el turno se valida contra él. */
type PaymentActor = { userId: string; roleSlug: string; userLabel?: string };

const sessionAccessFor = (actor: PaymentActor) =>
    (session: { openedBy: string }) =>
        assertCanAccessSession(session, actor.userId, actor.roleSlug);

/** Tolerancia de un centavo, la misma con la que se valida el desglose. */
const CENT = 0.01;

/**
 * Saldo y estado de una factura, **derivados** del abonado. Ver
 * `InvoicePaymentStatus`: un estado almacenado se desincroniza, el saldo no.
 */
export const settlementOf = (
    invoice: Invoice,
    asOf: Date = new Date(),
): { paymentStatus: InvoicePaymentStatus; balance: number; isOverdue: boolean } => {
    // Sin `paidTotal` la factura es anterior a cuentas por pagar: se da por
    // saldada, y su saldo es cero para todos los efectos.
    if (invoice.paidTotal === undefined) {
        return { paymentStatus: 'legacy', balance: 0, isOverdue: false };
    }

    const balance = Math.round((invoice.totalAmount - invoice.paidTotal) * 100) / 100;
    const paymentStatus: InvoicePaymentStatus = balance <= CENT
        ? 'paid'
        : invoice.paidTotal > 0
            ? 'partial'
            : 'pending';

    // Vencida es una condición aparte del estado, no otro estado: una factura
    // puede estar abonada a medias **y** vencida, y meterlas en el mismo campo
    // obligaría a escoger cuál de las dos cosas se le esconde al que paga.
    const isOverdue = paymentStatus !== 'paid' &&
        invoice.dueDate !== undefined &&
        invoice.dueDate !== null &&
        invoice.dueDate.toDate() < asOf;

    return { paymentStatus, balance, isOverdue };
};

const enrichInvoice = async (
    invoice: Invoice,
    supplier: Supplier,
    includeFileUrl: boolean,
): Promise<InvoiceWithDetails> => {
    const fileUrl = includeFileUrl && invoice.storagePath
        ? await getFileUrl(invoice.storagePath)
        : undefined;
    return { ...invoice, supplier, fileUrl, ...settlementOf(invoice) };
};

const enrichInvoicesPage = async (
    invoices: Invoice[],
    includeFileUrl: boolean,
): Promise<InvoiceWithDetails[]> => {
    const suppliers = await suppliersRepo.getSuppliersByIds(
        invoices.map((invoice) => invoice.supplierId),
    );

    return Promise.all(
        invoices.map(async (invoice) => {
            const supplier = suppliers.get(invoice.supplierId);
            if (!supplier) {
                throw notFound('Proveedor');
            }
            return enrichInvoice(invoice, supplier, includeFileUrl);
        }),
    );
};

type InvoiceListFilters = {
    supplierId?: string;
    from?: string;
    to?: string;
    hasInvoice?: boolean;
    paymentStatus?: InvoicePaymentStatus | 'overdue';
    search?: string;
};

/** Filtros que solo se pueden aplicar en memoria sobre las facturas leídas. */
const needsInMemoryFilter = (filters: InvoiceListFilters): boolean =>
    Boolean(filters.paymentStatus || filters.search);

const applyInMemoryFilters = async (
    source: Invoice[],
    filters: InvoiceListFilters,
): Promise<Invoice[]> => {
    let invoices = source;

    if (filters.paymentStatus) {
        // En memoria y no en la consulta: el estado es derivado, así que no hay
        // campo por el cual filtrar en Firestore.
        const asOf = new Date();
        invoices = invoices.filter((invoice) => {
            const settlement = settlementOf(invoice, asOf);
            return filters.paymentStatus === 'overdue'
                ? settlement.isOverdue
                : settlement.paymentStatus === filters.paymentStatus;
        });
    }

    if (filters.search) {
        const term = filters.search.toLowerCase();
        const supplierIds = [...new Set(invoices.map((invoice) => invoice.supplierId))];
        const suppliers = await suppliersRepo.getSuppliersByIds(supplierIds);
        invoices = invoices.filter((invoice) => {
            const supplier = suppliers.get(invoice.supplierId);
            return (
                invoice.invoiceNumber.toLowerCase().includes(term) ||
                (supplier?.name.toLowerCase().includes(term) ?? false)
            );
        });
    }

    return invoices;
};

export const listInvoices = async (
    filters: InvoiceListFilters & { page?: number; limit?: number },
): Promise<{ items: InvoiceWithDetails[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const repoFilters = {
        supplierId: filters.supplierId,
        from: filters.from,
        to: filters.to,
        hasInvoice: filters.hasInvoice,
    };

    if (!needsInMemoryFilter(filters)) {
        // Sin filtros derivados la página se resuelve en Firestore: se leen solo
        // los `page * limit` documentos más recientes y el total sale de
        // `count()`, en vez de leer todas las facturas para cortar 10.
        const [window, total] = await Promise.all([
            invoicesRepo.listInvoices(repoFilters, page * limit),
            invoicesRepo.countInvoices(repoFilters),
        ]);
        const items = await enrichInvoicesPage(paginate(window, page, limit).items, false);
        return { items, meta: buildListMeta(page, limit, total) };
    }

    const invoices = await applyInMemoryFilters(
        await invoicesRepo.listInvoices(repoFilters),
        filters,
    );
    const paginated = paginate(invoices, page, limit);
    const items = await enrichInvoicesPage(paginated.items, false);

    return {
        items,
        meta: buildListMeta(page, limit, paginated.total),
    };
};

/**
 * Todas las facturas que coinciden (hasta `cap`) con una sola lectura. Para
 * quien necesita sumar sobre el conjunto completo: paginar `listInvoices` en
 * memoria releía la colección entera en cada página.
 */
export const listInvoicesUpTo = async (
    filters: InvoiceListFilters,
    cap: number,
): Promise<{ items: InvoiceWithDetails[]; total: number }> => {
    const invoices = await applyInMemoryFilters(
        await invoicesRepo.listInvoices({
            supplierId: filters.supplierId,
            from: filters.from,
            to: filters.to,
            hasInvoice: filters.hasInvoice,
        }),
        filters,
    );
    const items = await enrichInvoicesPage(invoices.slice(0, cap), false);
    return { items, total: invoices.length };
};

/** Máximo de facturas del selector; más allá se avisa con `truncated`. */
export const INVOICE_OPTIONS_MAX = 2000;

export type InvoiceOption = {
    id: string;
    invoiceNumber: string;
    supplierId: string;
    invoiceDate: Timestamp;
    balance: number;
};

/**
 * Facturas con saldo pendiente en forma ligera, para los selectores. El saldo
 * sale de `settlementOf`, el mismo cálculo que la pantalla de facturas. Las
 * facturas `legacy` se dan por saldadas y no aparecen. Una sola lectura de
 * `listOutstandingInvoices`, ordenadas de la más reciente a la más vieja.
 */
export const listInvoiceOptions = async (
    max: number = INVOICE_OPTIONS_MAX,
): Promise<{ items: InvoiceOption[]; total: number; truncated: boolean }> => {
    const asOf = new Date();
    const pending = (await invoicesRepo.listOutstandingInvoices())
        .map((invoice) => ({ invoice, balance: settlementOf(invoice, asOf).balance }))
        .filter(({ balance }) => balance > CENT)
        .sort((a, b) => b.invoice.invoiceDate.toMillis() - a.invoice.invoiceDate.toMillis());

    const items = pending.slice(0, max).map(({ invoice, balance }) => ({
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        supplierId: invoice.supplierId,
        invoiceDate: invoice.invoiceDate,
        balance,
    }));
    return { items, total: pending.length, truncated: pending.length > max };
};

/** `fileUrl: false` no firma la URL del archivo (el lote solo necesita el saldo). */
export const getInvoice = async (
    id: string,
    options: { fileUrl?: boolean } = {},
): Promise<InvoiceWithDetails> => {
    const invoice = await invoicesRepo.getInvoiceById(id);
    if (!invoice) {
        throw notFound('Factura');
    }
    const supplier = await suppliersRepo.getSupplierById(invoice.supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    return enrichInvoice(invoice, supplier, options.fileUrl ?? true);
};

export const createInvoice = async (
    input: Parameters<typeof createInvoiceWithPayment>[0],
): Promise<InvoiceWithDetails> => (await createInvoiceWithPayment(input)).invoice;

export const createInvoiceWithPayment = async (input: {
    supplierId: string;
    invoiceNumber: string;
    invoiceDate: string;
    dueDate?: string;
    totalAmount: number;
    taxes?: { subtotal: number; ivaAmount: number; iepsAmount: number };
    hasInvoice: boolean;
    fileUrl?: string;
    userId: string;
    roleSlug?: string;
    userLabel?: string;
    /** Nace pagada por su total (SPEC 72). */
    payment?: {
        paymentMethod: ExpensePaymentMethod;
        cashSessionId?: string;
        reference?: string;
        bankAccountId?: string;
    };
}): Promise<{ invoice: InvoiceWithDetails; payment: SupplierPayment | null }> => {
    const supplier = await suppliersRepo.getSupplierById(input.supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    if (!supplier.isActive) {
        throw badRequest('El proveedor no está activo');
    }

    const invoiceNumber = input.invoiceNumber.trim();
    if (!invoiceNumber) {
        throw badRequest('El número de factura es requerido');
    }

    const invoiceDate = new Date(input.invoiceDate);
    if (Number.isNaN(invoiceDate.getTime())) {
        throw badRequest('Fecha de factura inválida');
    }

    /**
     * El comprobante es opcional: la factura se registra aunque el archivo
     * llegue después. Los tres campos del archivo viajan juntos o no viajan —
     * escribir `undefined` en Firestore es un error de escritura, no un campo
     * vacío, así que se omiten en vez de asignarse.
     */
    const archivo: Pick<Invoice, 'storagePath' | 'fileName' | 'mimeType'> | undefined =
        await (async () => {
            const storagePath = input.fileUrl;
            if (!storagePath) {
                return undefined;
            }
            // Mismo ancla que el schema, repetido a propósito: el schema cubre
            // HTTP, no a otros llamadores del servicio.
            if (!storagePath.startsWith('facturas/') && !storagePath.startsWith('uploads/')) {
                throw badRequest('La ruta del archivo no es válida');
            }
            // `getFileMetadata` rechaza el archivo inexistente: una llamada, no dos.
            const { fileName, mimeType } = await getFileMetadata(storagePath);
            return { storagePath, fileName, mimeType };
        })();

    // Con turno el efectivo sale hoy; sin él, se pagó en su fecha de factura.
    const paidAt = input.payment && !input.payment.cashSessionId
        ? toCalendarTimestamp(input.invoiceDate).toDate()
        : undefined;
    if (input.payment) {
        await assertPeriodOpen(paidAt ?? new Date(), 'Abono');
    }
    const actor: PaymentActor = {
        userId: input.userId,
        roleSlug: input.roleSlug ?? '',
        userLabel: input.userLabel,
    };

    const invoiceId = invoicesRepo.generateInvoiceId();
    const created = await invoicesRepo.createInvoiceWithPayment(
        invoiceId,
        {
            supplierId: input.supplierId,
            invoiceNumber,
            // Fechas de calendario: mediodía UTC, no medianoche (SPEC 18).
            invoiceDate: toCalendarTimestamp(input.invoiceDate),
            ...(input.dueDate ? { dueDate: toCalendarTimestamp(input.dueDate) } : {}),
            totalAmount: input.totalAmount,
            ...(input.taxes ? { taxes: input.taxes } : {}),
            /**
             * Toda factura nueva nace con saldo. Es lo que separa a las facturas
             * con control de pago de las `legacy`: las anteriores a este módulo
             * no tienen el campo y se dan por saldadas, sin migración de datos
             * ni fecha de corte que alguien tenga que recordar.
             */
            paidTotal: 0,
            hasInvoice: input.hasInvoice,
            ...archivo,
        },
        input.userId,
        input.payment
            ? {
                amount: input.totalAmount,
                paymentMethod: input.payment.paymentMethod,
                ...(paidAt ? { paidAt } : {}),
                ...(input.payment.reference ? { reference: input.payment.reference } : {}),
                ...(input.payment.bankAccountId
                    ? { bankAccountId: input.payment.bankAccountId }
                    : {}),
                ...(input.payment.cashSessionId
                    ? { cashSessionId: input.payment.cashSessionId }
                    : {}),
                createdBy: input.userId,
                ...(input.userLabel ? { createdByLabel: input.userLabel } : {}),
                assertSessionAccess: sessionAccessFor(actor),
            }
            : undefined,
    );

    const enriched = await enrichInvoice(created.invoice, supplier, true);
    if (created.payment) {
        await auditPaymentCreated(created.payment, enriched, supplier, actor, true);
    }
    return { invoice: enriched, payment: created.payment };
};

const auditPaymentCreated = (
    payment: SupplierPayment,
    invoice: InvoiceWithDetails,
    supplier: Supplier,
    actor: PaymentActor,
    atCapture: boolean,
): Promise<void> =>
    recordAudit({
        action: 'supplierPayment.created',
        entity: 'supplierPayment',
        entityId: payment.id,
        summary: `Abono de ${payment.amount.toFixed(2)} a la factura ` +
            `${invoice.invoiceNumber} de ${supplier.name} (${payment.paymentMethod})` +
            (payment.cashSessionId ? ', del cajón' : '') +
            (atCapture ? ', al capturarla' : '') +
            `; saldo ${invoice.balance.toFixed(2)}`,
        userId: actor.userId,
        roleSlug: actor.roleSlug,
        metadata: {
            invoiceId: invoice.id,
            amount: payment.amount,
            paymentMethod: payment.paymentMethod,
            balance: invoice.balance,
            cashSessionId: payment.cashSessionId ?? null,
            atCapture,
        },
    });

/**
 * Registra un abono a una factura de proveedor.
 *
 * Se audita: es dinero que sale de la farmacia, igual que un gasto. La factura
 * en sí sigue siendo de solo alta —aquí no se corrige su importe ni su folio—;
 * lo que se agrega es un renglón nuevo, y el saldo es su consecuencia.
 */
export const registerPayment = async (
    invoiceId: string,
    input: {
        amount: number;
        paymentMethod: ExpensePaymentMethod;
        paidAt?: string;
        reference?: string;
        notes?: string;
        bankAccountId?: string;
        /** Turno del que sale el efectivo (SPEC 72). */
        cashSessionId?: string;
        /** De la cola del POS: si excede el saldo queda no conciliado (SPEC 72). */
        offline?: boolean;
        userId: string;
        roleSlug: string;
        userLabel?: string;
    },
): Promise<{ payment: SupplierPayment; invoice: InvoiceWithDetails }> => {
    if (input.cashSessionId && input.paymentMethod !== 'cash') {
        throw badRequest('Solo un pago en efectivo sale del cajón');
    }
    // El abono se fecha a mano y mueve el saldo del periodo: no puede caer en
    // uno ya cerrado.
    await assertPeriodOpen(input.paidAt ? new Date(input.paidAt) : new Date(), 'Abono');

    const actor: PaymentActor = {
        userId: input.userId,
        roleSlug: input.roleSlug,
        userLabel: input.userLabel,
    };
    const { payment, invoice } = await invoicesRepo.registerPayment(invoiceId, {
        amount: input.amount,
        paymentMethod: input.paymentMethod,
        ...(input.paidAt ? { paidAt: new Date(input.paidAt) } : {}),
        ...(input.reference ? { reference: input.reference.trim() } : {}),
        ...(input.notes ? { notes: input.notes.trim() } : {}),
        ...(input.bankAccountId ? { bankAccountId: input.bankAccountId } : {}),
        ...(input.cashSessionId ? { cashSessionId: input.cashSessionId } : {}),
        ...(input.offline ? { offline: true } : {}),
        createdBy: input.userId,
        ...(input.userLabel ? { createdByLabel: input.userLabel } : {}),
        assertSessionAccess: sessionAccessFor(actor),
    });

    const supplier = await suppliersRepo.getSupplierById(invoice.supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    const enriched = await enrichInvoice(invoice, supplier, false);

    if (payment.status === 'unreconciled') {
        await recordAudit({
            action: 'supplierPayment.unreconciled',
            entity: 'supplierPayment',
            entityId: payment.id,
            summary: `Abono sin conexión de ${payment.amount.toFixed(2)} a la factura ` +
                `${invoice.invoiceNumber} de ${supplier.name} excede su saldo ` +
                `(${enriched.balance.toFixed(2)}); queda no conciliado`,
            userId: input.userId,
            roleSlug: input.roleSlug,
            metadata: {
                invoiceId,
                amount: payment.amount,
                paymentMethod: payment.paymentMethod,
                balance: enriched.balance,
                cashSessionId: payment.cashSessionId ?? null,
            },
        });
        await notifyUnreconciledPayment({
            amount: payment.amount,
            invoiceNumber: invoice.invoiceNumber,
            supplierName: supplier.name,
            balance: enriched.balance,
            paymentMethod: payment.paymentMethod,
            cashierLabel: input.userLabel ?? input.userId,
        });
        return { payment, invoice: enriched };
    }

    await auditPaymentCreated(payment, enriched, supplier, actor, false);
    return { payment, invoice: enriched };
};

/** Abonos no conciliados pendientes, para «No conciliados» del admin. */
export const listUnreconciledPayments = (): Promise<SupplierPayment[]> =>
    invoicesRepo.listUnreconciledPayments();

/** Aplica a otra factura o descarta un abono no conciliado (SPEC 72). */
/**
 * Regularizar en lote y resolver «No conciliados» es tarea del admin (SPEC 72,
 * requisitos 8 y 9). El cajero tiene `invoices:write` para capturar facturas;
 * sin este check podría cerrar por API la revisión de su propio pago de más.
 */
export const assertCanRegularizePayments = (roleSlug: string): void => {
    if (roleSlug !== 'admin' && roleSlug !== 'manager') {
        throw forbidden('Solo un administrador o gerente puede regularizar abonos');
    }
};

export const resolveUnreconciledPayment = async (
    paymentId: string,
    input: {
        action: 'apply' | 'discard';
        invoiceId?: string;
        reason: string;
        userId: string;
        roleSlug: string;
    },
): Promise<{ payment: SupplierPayment; invoice: InvoiceWithDetails | null }> => {
    assertCanRegularizePayments(input.roleSlug);
    const result = await invoicesRepo.resolveUnreconciledPayment(paymentId, {
        action: input.action,
        invoiceId: input.invoiceId,
        reason: input.reason.trim(),
        userId: input.userId,
    });

    let invoice: InvoiceWithDetails | null = null;
    if (result.invoice) {
        const supplier = await suppliersRepo.getSupplierById(result.invoice.supplierId);
        if (!supplier) {
            throw notFound('Proveedor');
        }
        invoice = await enrichInvoice(result.invoice, supplier, false);
    }

    await recordAudit({
        action: 'supplierPayment.unreconciled_resolved',
        entity: 'supplierPayment',
        entityId: paymentId,
        summary: input.action === 'apply'
            ? `Abono no conciliado de ${result.payment.amount.toFixed(2)} aplicado a la ` +
                `factura ${invoice?.invoiceNumber ?? input.invoiceId}: ${input.reason.trim()}`
            : `Abono no conciliado de ${result.payment.amount.toFixed(2)} descartado: ` +
                input.reason.trim(),
        userId: input.userId,
        roleSlug: input.roleSlug,
        metadata: {
            action: input.action,
            invoiceId: result.payment.invoiceId,
            originalInvoiceId: result.payment.originalInvoiceId ?? null,
            reason: input.reason.trim(),
        },
    });

    return { payment: result.payment, invoice };
};

/**
 * Corrige vencimiento y desglose de una factura ya registrada. El desglose tiene
 * que seguir sumando el total: un desglose que no cuadra da un IVA acreditable
 * que Hacienda no reconocería, y aquí se está tocando una factura que ya pasó
 * por esa validación al darse de alta.
 */
export const updateAccounting = async (
    invoiceId: string,
    input: {
        dueDate?: string | null;
        taxes?: { subtotal: number; ivaAmount: number; iepsAmount: number } | null;
        userId: string;
        roleSlug: string;
    },
): Promise<InvoiceWithDetails> => {
    const invoice = await invoicesRepo.getInvoiceById(invoiceId);
    if (!invoice) {
        throw notFound('Factura');
    }

    if (input.taxes) {
        const suma = input.taxes.subtotal + input.taxes.ivaAmount + input.taxes.iepsAmount;
        if (Math.abs(suma - invoice.totalAmount) > CENT) {
            throw badRequest('El desglose de impuestos no suma el total de la factura');
        }
    }
    // Se comparan los días de calendario: la factura puede estar guardada a
    // medianoche (anterior) o a mediodía, y un vencimiento el mismo día es válido.
    if (input.dueDate && input.dueDate.slice(0, 10) < calendarDayOf(invoice.invoiceDate)) {
        throw badRequest('El vencimiento no puede ser anterior a la factura');
    }

    const updated = await invoicesRepo.updateInvoiceAccounting(
        invoiceId,
        {
            ...(input.dueDate !== undefined
                ? { dueDate: input.dueDate ? toCalendarTimestamp(input.dueDate).toDate() : null }
                : {}),
            ...(input.taxes !== undefined ? { taxes: input.taxes } : {}),
        },
        input.userId,
    );

    const supplier = await suppliersRepo.getSupplierById(updated.supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }

    await recordAudit({
        action: 'invoice.updated',
        entity: 'invoice',
        entityId: invoiceId,
        summary: `Factura ${updated.invoiceNumber} corregida: ` +
            (input.dueDate !== undefined ? 'vencimiento' : '') +
            (input.dueDate !== undefined && input.taxes !== undefined ? ' y ' : '') +
            (input.taxes !== undefined ? 'desglose de impuestos' : ''),
        userId: input.userId,
        roleSlug: input.roleSlug,
        metadata: { dueDate: input.dueDate ?? null, taxes: input.taxes ?? null },
    });

    return enrichInvoice(updated, supplier, false);
};

/** Cancela un abono con su contrapartida; ver `invoicesRepo.voidPayment`. */
export const voidPayment = async (
    paymentId: string,
    input: { reason: string; userId: string; roleSlug: string; userLabel?: string },
): Promise<{ reversal: SupplierPayment; invoice: InvoiceWithDetails }> => {
    const { reversal, invoice } = await invoicesRepo.voidPayment(paymentId, {
        reason: input.reason.trim(),
        userId: input.userId,
        ...(input.userLabel ? { userLabel: input.userLabel } : {}),
    });

    const supplier = await suppliersRepo.getSupplierById(invoice.supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    const enriched = await enrichInvoice(invoice, supplier, false);

    await recordAudit({
        action: 'supplierPayment.voided',
        entity: 'supplierPayment',
        entityId: paymentId,
        summary: `Abono de ${Math.abs(reversal.amount).toFixed(2)} cancelado en la factura ` +
            `${invoice.invoiceNumber}: ${input.reason.trim()}; ` +
            `saldo ${enriched.balance.toFixed(2)}`,
        userId: input.userId,
        roleSlug: input.roleSlug,
        metadata: { invoiceId: invoice.id, reversalId: reversal.id, reason: input.reason },
    });

    return { reversal, invoice: enriched };
};

export const listPayments = async (invoiceId: string): Promise<SupplierPayment[]> => {
    const invoice = await invoicesRepo.getInvoiceById(invoiceId);
    if (!invoice) {
        throw notFound('Factura');
    }
    return invoicesRepo.listPaymentsForInvoice(invoiceId);
};
