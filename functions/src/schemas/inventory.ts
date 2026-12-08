import { z } from 'zod';
import { cursorField, isoDate, money, paginationFields, positiveMoney, qty } from './common';
import { createProductSchema } from './catalog';
import { idempotencyKeySchema } from './sales';
import { posDeviceIdSchema } from './pos-health';
import { APP_TIME_ZONE, getZonedYmd } from '../utils/timezone';

/** Hoy en la farmacia: después de las 18:00 de México el día UTC ya es mañana. */
const localToday = (): string => getZonedYmd(Date.now(), APP_TIME_ZONE);

/** No se recibe mercancía vencida; "hoy" es el día local (SPEC 59). */
const expiryDateSchema = isoDate.refine(
    (value) => value >= localToday(),
    { message: 'La fecha de caducidad no puede estar en el pasado' },
);

const lotNumberSchema = z.string().trim().min(1, 'El número de lote es requerido').max(40);

/**
 * Tope de partidas por entrada (SPEC 55). Una entrada es una sola transacción:
 * sin tope, una lista grande topaba el límite de escrituras, el documento de
 * 1 MiB o los 60 s de la función, y el reintento volvía a fallar igual.
 */
export const MAX_ENTRY_ITEMS = 200;
const maxItemsMessage = `Una entrada admite como máximo ${MAX_ENTRY_ITEMS} partidas`;

export const inventoryEntryProductSchema = z.object({
    productId: z.string().min(1),
    expiryDate: expiryDateSchema,
    quantity: qty,
    lotNumber: lotNumberSchema,
    costPrice: money.optional(),
});

export const bulkEntryGroupSchema = z.object({
    invoiceId: z.string().min(1).optional(),
    supplierId: z.string().min(1).optional(),
    notes: z.string().optional(),
    items: z.array(inventoryEntryProductSchema).min(1).max(MAX_ENTRY_ITEMS, maxItemsMessage),
}).refine(
    (data) => Boolean(data.invoiceId) !== Boolean(data.supplierId),
    { message: 'Cada entrada debe incluir invoiceId o supplierId, no ambos' },
);

export const bulkCreateEntriesSchema = z.object({
    entries: z.array(bulkEntryGroupSchema).min(1).max(100),
    /** Una llave por sesión de carga; cada grupo deriva la suya del contenido. */
    idempotencyKey: idempotencyKeySchema.optional(),
});

export const inventoryEntrySchema = z.object({
    invoiceId: z.string().min(1),
    products: z.array(inventoryEntryProductSchema).min(1)
        .max(MAX_ENTRY_ITEMS, maxItemsMessage).optional(),
    items: z.array(inventoryEntryProductSchema).min(1)
        .max(MAX_ENTRY_ITEMS, maxItemsMessage).optional(),
    /** Una llave por captura, reenviada sin cambios en cada reintento. */
    idempotencyKey: idempotencyKeySchema.optional(),
}).refine(
    (data) => Boolean(data.products?.length || data.items?.length),
    { message: 'Debe incluir al menos un producto' },
).transform((data) => ({
    invoiceId: data.invoiceId,
    products: data.products ?? data.items ?? [],
    idempotencyKey: data.idempotencyKey,
}));

export const directInventoryEntryItemSchema = z
    .object({
        productId: z.string().min(1).optional(),
        product: createProductSchema.optional(),
        expiryDate: expiryDateSchema,
        quantity: qty,
        lotNumber: lotNumberSchema,
        costPrice: money.optional(),
    })
    .refine(
        (data) => Boolean(data.productId) !== Boolean(data.product),
        { message: 'Cada ítem debe incluir productId o product, no ambos' },
    );

export const directInventoryEntrySchema = z.object({
    supplierId: z.string().min(1),
    notes: z.string().optional(),
    items: z.array(directInventoryEntryItemSchema).min(1).max(MAX_ENTRY_ITEMS, maxItemsMessage),
    idempotencyKey: idempotencyKeySchema.optional(),
});

export const inventoryExitSchema = z.object({
    productId: z.string().min(1),
    batchId: z.string().min(1),
    quantity: qty,
    reason: z.enum(['waste', 'expiry']),
    notes: z.string().optional(),
    /** Una llave por captura, reenviada sin cambios en cada reintento. */
    idempotencyKey: idempotencyKeySchema.optional(),
});

export const listBatchesQuerySchema = z.object({
    productId: z.string().min(1),
    ...paginationFields,
});

export const listMovementsQuerySchema = z.object({
    productId: z.string().optional(),
    type: z
        .enum([
            'entry',
            'exit_waste',
            'exit_expiry',
            'sale_adjustment',
            'return_in',
            'adjustment_count',
            'entry_cancel',
        ])
        .optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    ...paginationFields,
    ...cursorField,
});

export const listEntriesQuerySchema = z.object({
    supplierId: z.string().optional(),
    invoiceId: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    ...paginationFields,
});

export const createInvoiceSchema = z.object({
    supplierId: z.string().min(1, 'El proveedor es obligatorio'),
    invoiceNumber: z.string().trim()
        .min(1, 'El folio es obligatorio')
        .max(60, 'El folio no puede superar 60 caracteres'),
    invoiceDate: isoDate,
    /** Vencimiento pactado. Opcional: no todo proveedor da plazo. */
    dueDate: isoDate.optional(),
    totalAmount: positiveMoney,
    /**
     * Desglose de impuestos, para el IVA acreditable. Opcional —se registra la
     * factura aunque el desglose se capture después— pero si viene, los tres
     * campos viajan juntos y tienen que sumar el total: un desglose que no cuadra
     * con la factura da un IVA acreditable que Hacienda no reconocería.
     */
    taxes: z.object({
        subtotal: positiveMoney,
        ivaAmount: money,
        iepsAmount: money,
    }).optional(),
    hasInvoice: z.boolean(),
    /**
     * Opcional: se registra la factura aunque el comprobante llegue después (o
     * nunca, cuando el proveedor solo dejó ticket). Lo que sí se valida es la
     * ruta cuando viene, para que no entre un path arbitrario al Storage.
     */
    /**
     * `facturas/` es Cloudflare R2 (los comprobantes nuevos); `uploads/` es
     * Firebase Storage, donde siguen los de antes de la migración. Se aceptan
     * los dos y **solo** esos dos: `fileUrl` es una ruta que propone el cliente,
     * y sin este ancla nombraría cualquier objeto del bucket.
     */
    fileUrl: z
        .string()
        .refine(
            (ruta) => ruta.startsWith('facturas/') || ruta.startsWith('uploads/'),
            'La ruta del comprobante no es válida',
        )
        .optional(),
    /**
     * Factura que nace pagada por su total (SPEC 72), en la misma transacción
     * que el alta. Con `cashSessionId` el efectivo sale del turno.
     */
    payment: z.object({
        paymentMethod: z.enum(['cash', 'transfer', 'card']),
        cashSessionId: z.string().trim().min(1).optional(),
        reference: z.string().trim().max(120).optional(),
        bankAccountId: z.string().min(1).optional(),
    }).refine(
        (data) => !data.cashSessionId || data.paymentMethod === 'cash',
        { message: 'Solo un pago en efectivo sale del cajón', path: ['cashSessionId'] },
    ).optional(),
}).refine(
    (data) => data.dueDate === undefined || data.dueDate >= data.invoiceDate,
    { message: 'El vencimiento no puede ser anterior a la factura', path: ['dueDate'] },
).refine(
    (data) => {
        if (!data.taxes) {
            return true;
        }
        const suma = data.taxes.subtotal + data.taxes.ivaAmount + data.taxes.iepsAmount;
        // Un centavo de tolerancia: el redondeo de la factura del proveedor no
        // tiene por qué coincidir al céntimo con la suma de sus renglones.
        return Math.abs(suma - data.totalAmount) <= 0.01;
    },
    {
        message: 'El desglose de impuestos no suma el total de la factura',
        path: ['taxes'],
    },
);

export const listInvoicesQuerySchema = z.object({
    supplierId: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    hasInvoice: z.enum(['true', 'false']).optional(),
    /** Filtro de cuentas por pagar; `legacy` son las anteriores al módulo. */
    paymentStatus: z.enum(['legacy', 'pending', 'partial', 'paid', 'overdue']).optional(),
    ...paginationFields,
});

/**
 * Corrección contable de una factura ya registrada: **solo** vencimiento y
 * desglose. El folio, el proveedor y el importe quedan fuera a propósito —son el
 * documento que la factura representa, no captura pendiente—. Al menos un campo
 * debe venir: un PATCH vacío es una llamada perdida.
 */
export const updateInvoiceAccountingSchema = z.object({
    dueDate: isoDate.nullable().optional(),
    taxes: z.object({
        subtotal: positiveMoney,
        ivaAmount: money,
        iepsAmount: money,
    }).nullable().optional(),
}).refine(
    (data) => data.dueDate !== undefined || data.taxes !== undefined,
    { message: 'No hay nada que corregir' },
);

/**
 * Cancelación de una entrada de mercancía (SPEC 58): el motivo queda en la
 * entrada, en cada contramovimiento y en la bitácora.
 */
export const cancelInventoryEntrySchema = z.object({
    reason: z.string().trim()
        .min(5, 'El motivo debe tener al menos 5 caracteres')
        .max(300, 'El motivo admite como máximo 300 caracteres'),
});

/** Cancelación de un abono: exige motivo, porque queda en la bitácora. */
export const voidSupplierPaymentSchema = z.object({
    reason: z.string().trim().min(1, 'El motivo es requerido').max(300),
});

/**
 * Abono a una factura de proveedor. No admite `invoiceId` en el cuerpo: viaja en
 * la ruta, y aceptarlo en los dos lados permitiría abonar a una factura distinta
 * de la que se está viendo.
 */
export const createSupplierPaymentSchema = z.object({
    amount: positiveMoney,
    paymentMethod: z.enum(['cash', 'transfer', 'card']),
    /** Ausente = hoy. No se admite futuro: un pago que no ocurrió no es pago. */
    paidAt: isoDate
        .refine((value) => value <= localToday(), {
            message: 'La fecha del pago no puede estar en el futuro',
        })
        .optional(),
    reference: z.string().trim().max(120).optional(),
    notes: z.string().trim().max(300).optional(),
    /** Cuenta de la que sale el pago; solo aplica si no fue en efectivo. */
    bankAccountId: z.string().min(1).optional(),
    /** Llave por captura; el header `Idempotency-Key` es la alternativa. */
    idempotencyKey: idempotencyKeySchema.optional(),
    /** Turno del que sale el efectivo (SPEC 72); solo con `cash`. */
    cashSessionId: z.string().trim().min(1).optional(),
    /**
     * Viene de la cola del POS (SPEC 72): si ya excede el saldo, se guarda como
     * no conciliado en vez de rechazarse, porque el dinero ya salió.
     */
    offline: z.boolean().optional(),
    /** Caja que lo capturó: la llave pasa a ser `<deviceId>:<llave>` (como SPEC 54). */
    deviceId: posDeviceIdSchema.optional(),
}).refine(
    (data) => !data.cashSessionId || data.paymentMethod === 'cash',
    { message: 'Solo un pago en efectivo sale del cajón', path: ['cashSessionId'] },
);

/**
 * Regularización en lote (SPEC 72): un abono por el saldo de cada factura, con
 * su fecha de factura y su propia llave, sin turno.
 */
export const bulkSupplierPaymentsSchema = z.object({
    paymentMethod: z.enum(['cash', 'transfer', 'card']),
    bankAccountId: z.string().min(1).optional(),
    items: z.array(z.object({
        invoiceId: z.string().min(1),
        idempotencyKey: idempotencyKeySchema,
    })).min(1).max(200),
});

/** Resolución de un abono no conciliado (SPEC 72). */
export const resolveSupplierPaymentSchema = z.discriminatedUnion('action', [
    z.object({
        action: z.literal('apply'),
        invoiceId: z.string().min(1),
        reason: z.string().trim().min(5, 'El motivo debe tener al menos 5 caracteres').max(300),
    }),
    z.object({
        action: z.literal('discard'),
        reason: z.string().trim().min(5, 'El motivo debe tener al menos 5 caracteres').max(300),
    }),
]);
