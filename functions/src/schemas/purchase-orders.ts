import { z } from 'zod';
import { cursorField, MAX_QTY, paginationFields, parseableDate } from './common';

/** Tope de renglones por pedido: una compra real a un proveedor cabe holgada. */
export const MAX_PURCHASE_ORDER_ITEMS = 300;

/** Ventana de venta (7–90 días) y días a cubrir (1–60) del pedido sugerido (SPEC 75). */
const orderParamsFields = {
    windowDays: z.coerce.number().int().min(7).max(90),
    coverDays: z.coerce.number().int().min(1).max(60),
};

export const purchaseOrderSuggestionsQuerySchema = z.object({
    windowDays: orderParamsFields.windowDays.default(30),
    coverDays: orderParamsFields.coverDays.default(7),
});

const orderItemSchema = z.object({
    productId: z.string().trim().min(1).max(128),
    quantity: z.number().int().positive().max(MAX_QTY),
    /** Lo que sugería la pantalla al armar el pedido; solo informativo. */
    suggestedQuantity: z.number().int().nonnegative().max(MAX_QTY).nullable().optional(),
});

const orderItemsSchema = z.array(orderItemSchema)
    .min(1, 'El pedido debe tener al menos un producto')
    .max(MAX_PURCHASE_ORDER_ITEMS, `El pedido no puede tener más de ${MAX_PURCHASE_ORDER_ITEMS} ` +
        'productos')
    .refine((items) => new Set(items.map((item) => item.productId)).size === items.length, {
        message: 'Un producto aparece dos veces en el pedido',
    });

const notesSchema = z.string().trim().max(500);

export const createPurchaseOrderSchema = z.object({
    supplierId: z.string().trim().min(1).max(128),
    items: orderItemsSchema,
    params: z.object({
        windowDays: z.number().int().min(7).max(90),
        coverDays: z.number().int().min(1).max(60),
    }),
    notes: notesSchema.optional(),
});

export const updatePurchaseOrderSchema = z.object({
    items: orderItemsSchema.optional(),
    notes: notesSchema.optional(),
}).strict().refine((data) => data.items !== undefined || data.notes !== undefined, {
    message: 'Nada que actualizar',
});

export const cancelPurchaseOrderSchema = z.object({
    reason: z.string().trim().min(5, 'El motivo debe tener al menos 5 caracteres').max(300),
});

export const PURCHASE_ORDER_STATUSES = ['draft', 'sent', 'cancelled'] as const;

export const listPurchaseOrdersQuerySchema = z.object({
    status: z.enum(PURCHASE_ORDER_STATUSES).optional(),
    supplierId: z.string().trim().min(1).max(128).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    page: paginationFields.page,
    limit: paginationFields.limit,
    ...cursorField,
});
