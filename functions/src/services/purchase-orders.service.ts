import { Batch, Product, Supplier } from '../types';
import { badRequest, conflict, notFound } from '../utils/errors';
import { db, now } from '../utils/firestore';
import { buildListMeta, ListMeta, parsePagination } from '../utils/pagination';
import { fromCents, toCents } from '../utils/taxes';
import * as batchesRepo from '../repositories/batches.repository';
import * as productsRepo from '../repositories/products.repository';
import * as suppliersRepo from '../repositories/suppliers.repository';
import * as ordersRepo from '../repositories/purchase-orders.repository';
import {
    PurchaseOrder,
    PurchaseOrderFilters,
    PurchaseOrderItem,
} from '../repositories/purchase-orders.repository';
import { loadReorderLines, ReorderLine } from './insights.service';

/**
 * Pedido sugerido por proveedor (SPEC 75): la sugerencia de resurtido de
 * `insights.service` agrupada por proveedor y con costo estimado, y el pedido
 * que el admin guarda a partir de ella. Las reglas de asignación son funciones
 * puras para fijarlas con casos cerrados.
 */

const ORDERS_COUNTER_ID = 'purchaseOrders';

export const buildPurchaseOrderFolio = (sequence: number): string =>
    `OC-${String(sequence).padStart(6, '0')}`;

/* -------------------------------------------------------------------------- */
/*  Reglas puras                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Proveedor del último costo capturado. Las entradas nuevas lo dejan en
 * `lastCostSupplierId`; para productos anteriores se deduce: un solo costo es
 * ese; con varios, el del lote con existencia más reciente que tenga costo de
 * ese proveedor y, si no, el último de `suppliers[]` con costo (`arrayUnion`
 * agrega al final).
 */
export const lastCostSupplierOf = (product: Product, batches: readonly Batch[]): string | null => {
    const costs = product.lastCostPriceBySupplier ?? {};
    if (product.lastCostSupplierId && costs[product.lastCostSupplierId] !== undefined) {
        return product.lastCostSupplierId;
    }
    const withCost = Object.keys(costs);
    if (withCost.length <= 1) {
        return withCost[0] ?? null;
    }
    const newestBatch = batches
        .filter((batch) => batch.supplierId && costs[batch.supplierId] !== undefined)
        .sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis())[0];
    if (newestBatch?.supplierId) {
        return newestBatch.supplierId;
    }
    const listed = (product.suppliers ?? []).filter((id) => costs[id] !== undefined);
    return listed[listed.length - 1] ?? withCost.sort()[0];
};

/**
 * Preferido si está activo; si no, el del último costo; si no hay, `null`
 * («Sin proveedor»). `supplierInactive` avisa que el preferido (o el del último
 * costo, a falta de otro) está dado de baja.
 */
export const assignSupplier = (
    product: Product,
    batches: readonly Batch[],
    suppliers: ReadonlyMap<string, Supplier>,
): { supplierId: string | null; supplierInactive: boolean } => {
    const isActive = (id: string) => suppliers.get(id)?.isActive === true;
    const lastCost = lastCostSupplierOf(product, batches);
    const preferred = product.preferredSupplierId;
    if (preferred && isActive(preferred)) {
        return { supplierId: preferred, supplierInactive: false };
    }
    if (!lastCost) {
        return { supplierId: null, supplierInactive: Boolean(preferred) };
    }
    return { supplierId: lastCost, supplierInactive: Boolean(preferred) || !isActive(lastCost) };
};

/**
 * Último costo de ese proveedor; si no hay, el costo promedio (ponderado por
 * piezas) de los lotes con existencia que tienen costo; si tampoco, `null`.
 */
export const estimateUnitCost = (
    product: Product,
    supplierId: string | null,
    batches: readonly Batch[],
): number | null => {
    const last = supplierId ? product.lastCostPriceBySupplier?.[supplierId] : undefined;
    if (last !== undefined) {
        return last;
    }
    let pieces = 0;
    let cents = 0;
    for (const batch of batches) {
        if (batch.quantity > 0 && typeof batch.costPrice === 'number') {
            pieces += batch.quantity;
            cents += toCents(batch.costPrice) * batch.quantity;
        }
    }
    return pieces > 0 ? fromCents(Math.round(cents / pieces)) : null;
};

/** `quantity × costo` en centavos, solo de los renglones con costo. */
export const summarizeOrderItems = (
    items: ReadonlyArray<{ quantity: number; estimatedUnitCost: number | null }>,
): { estimatedTotal: number; itemsWithoutCost: number } => ({
    estimatedTotal: fromCents(items.reduce((sum, item) => sum +
        (item.estimatedUnitCost === null ? 0 : toCents(item.estimatedUnitCost) * item.quantity),
    0)),
    itemsWithoutCost: items.filter((item) => item.estimatedUnitCost === null).length,
});

export interface SuggestionLine extends ReorderLine {
    estimatedUnitCost: number | null;
    estimatedLineTotal: number | null;
    supplierInactive: boolean;
    /** Proveedores de `suppliers[]` a los que se puede pasar el renglón, con su último costo. */
    supplierOptions: Array<{ supplierId: string; supplierName: string; lastCost: number | null }>;
}

export interface SupplierSuggestion {
    supplierId: string | null;
    supplierName: string;
    items: SuggestionLine[];
    estimatedTotal: number;
    itemsWithoutCost: number;
}

export const NO_SUPPLIER_NAME = 'Sin proveedor';

export const groupSuggestionsBySupplier = (input: {
    lines: readonly ReorderLine[];
    products: ReadonlyMap<string, Product>;
    batchesByProduct: ReadonlyMap<string, Batch[]>;
    suppliers: ReadonlyMap<string, Supplier>;
}): SupplierSuggestion[] => {
    const groups = new Map<string | null, SuggestionLine[]>();
    for (const line of input.lines) {
        const product = input.products.get(line.productId);
        if (!product) {
            continue;
        }
        const batches = input.batchesByProduct.get(line.productId) ?? [];
        const { supplierId, supplierInactive } = assignSupplier(product, batches, input.suppliers);
        const estimatedUnitCost = estimateUnitCost(product, supplierId, batches);
        const suggestion: SuggestionLine = {
            ...line,
            estimatedUnitCost,
            estimatedLineTotal: estimatedUnitCost === null
                ? null
                : fromCents(toCents(estimatedUnitCost) * line.suggestedQuantity),
            supplierInactive,
            supplierOptions: (product.suppliers ?? [])
                .filter((id) => input.suppliers.get(id)?.isActive)
                .map((id) => ({
                    supplierId: id,
                    supplierName: input.suppliers.get(id)!.name,
                    lastCost: product.lastCostPriceBySupplier?.[id] ?? null,
                })),
        };
        groups.set(supplierId, [...(groups.get(supplierId) ?? []), suggestion]);
    }

    return [...groups.entries()]
        .map(([supplierId, items]) => ({
            supplierId,
            supplierName: supplierId === null
                ? NO_SUPPLIER_NAME
                : input.suppliers.get(supplierId)?.name ?? supplierId,
            items,
            ...summarizeOrderItems(items.map((item) => ({
                quantity: item.suggestedQuantity,
                estimatedUnitCost: item.estimatedUnitCost,
            }))),
        }))
        .sort((a, b) => Number(a.supplierId === null) - Number(b.supplierId === null) ||
            a.supplierName.localeCompare(b.supplierName));
};

/* -------------------------------------------------------------------------- */
/*  Sugerencia                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Lee lo mismo que `getReorderSuggestions` (catálogo, lotes con existencia y
 * ventas de la ventana) más los proveedores de los productos sugeridos.
 */
export const getSupplierSuggestions = async (params: {
    windowDays: number;
    coverDays: number;
}): Promise<{
    data: SupplierSuggestion[];
    meta: { windowDays: number; coverDays: number; generatedAt: string };
}> => {
    const generatedAt = new Date().toISOString();
    const report = await loadReorderLines(params);
    const products = new Map(report.products.map((product) => [product.id, product]));
    const batchesByProduct = new Map<string, Batch[]>();
    for (const batch of report.batches) {
        batchesByProduct.set(batch.productId, [
            ...(batchesByProduct.get(batch.productId) ?? []),
            batch,
        ]);
    }
    const supplierIds = new Set<string>();
    for (const line of report.items) {
        const product = products.get(line.productId);
        for (const id of [
            product?.preferredSupplierId,
            ...Object.keys(product?.lastCostPriceBySupplier ?? {}),
            ...(product?.suppliers ?? []),
        ]) {
            if (id) {
                supplierIds.add(id);
            }
        }
    }
    const suppliers = await suppliersRepo.getSuppliersByIds([...supplierIds]);
    return {
        data: groupSuggestionsBySupplier({
            lines: report.items,
            products,
            batchesByProduct,
            suppliers,
        }),
        meta: { windowDays: report.windowDays, coverDays: report.coverDays, generatedAt },
    };
};

/* -------------------------------------------------------------------------- */
/*  Pedido guardado                                                           */
/* -------------------------------------------------------------------------- */

export interface PurchaseOrderItemInput {
    productId: string;
    quantity: number;
    suggestedQuantity?: number | null;
}

export interface PurchaseOrderDto extends Omit<
    PurchaseOrder,
    'createdAt' | 'updatedAt' | 'sentAt' | 'cancelledAt'
> {
    createdAt: string;
    updatedAt: string;
    sentAt: string | null;
    cancelledAt: string | null;
}

export const toPurchaseOrderDto = (order: PurchaseOrder): PurchaseOrderDto => ({
    ...order,
    createdAt: order.createdAt.toDate().toISOString(),
    updatedAt: order.updatedAt.toDate().toISOString(),
    sentAt: order.sentAt?.toDate().toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toDate().toISOString() ?? null,
});

/**
 * Nombre, SKU, existencia y costo salen del catálogo, nunca del cliente. Solo
 * lee lotes de los productos sin último costo de ese proveedor.
 */
const buildOrderItems = async (
    supplierId: string,
    inputs: readonly PurchaseOrderItemInput[],
    previous: readonly PurchaseOrderItem[] = [],
): Promise<PurchaseOrderItem[]> => {
    const products = await productsRepo.getProductsByIds(inputs.map((item) => item.productId));
    for (const item of inputs) {
        const product = products.get(item.productId);
        if (!product) {
            throw notFound(`Producto ${item.productId}`);
        }
        if (!product.isActive) {
            throw badRequest(`El producto ${product.name} no está activo`);
        }
    }
    const withoutCost = inputs
        .filter((item) =>
            products.get(item.productId)!.lastCostPriceBySupplier?.[supplierId] === undefined)
        .map((item) => item.productId);
    const batchesByProduct = await batchesRepo.listBatchesWithStockByProductIds(withoutCost);
    const previousSuggested = new Map(
        previous.map((item) => [item.productId, item.suggestedQuantity]),
    );

    return inputs.map((item) => {
        const product = products.get(item.productId)!;
        return {
            productId: product.id,
            productName: product.name,
            sku: product.sku,
            quantity: item.quantity,
            estimatedUnitCost: estimateUnitCost(
                product,
                supplierId,
                batchesByProduct.get(product.id) ?? [],
            ),
            suggestedQuantity: item.suggestedQuantity !== undefined
                ? item.suggestedQuantity
                : previousSuggested.get(product.id) ?? null,
            stockAtCreation: product.totalStock ?? 0,
        };
    });
};

const assertOrderSupplier = async (supplierId: string): Promise<Supplier> => {
    const supplier = await suppliersRepo.getSupplierById(supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    if (!supplier.isActive) {
        throw badRequest('El proveedor no está activo');
    }
    return supplier;
};

export const createPurchaseOrder = async (input: {
    supplierId: string;
    items: PurchaseOrderItemInput[];
    params: { windowDays: number; coverDays: number };
    notes?: string;
    userId: string;
}): Promise<PurchaseOrderDto> => {
    const supplier = await assertOrderSupplier(input.supplierId);
    const items = await buildOrderItems(supplier.id, input.items);

    const firestore = db();
    const orderRef = ordersRepo.purchaseOrdersCollection().doc();
    const counterRef = firestore.collection('counters').doc(ORDERS_COUNTER_ID);

    const order = await firestore.runTransaction(async (transaction) => {
        const counterDoc = await transaction.get(counterRef);
        const sequence = ((counterDoc.data()?.value as number | undefined) ?? 0) + 1;
        const timestamp = now();
        const data: Omit<PurchaseOrder, 'id'> = {
            folio: buildPurchaseOrderFolio(sequence),
            supplierId: supplier.id,
            supplierName: supplier.name,
            status: 'draft',
            params: input.params,
            notes: input.notes?.trim() || null,
            items,
            ...summarizeOrderItems(items),
            createdBy: input.userId,
            createdAt: timestamp,
            updatedAt: timestamp,
            sentAt: null,
            cancelledAt: null,
            cancelledBy: null,
            cancelReason: null,
        };
        transaction.set(counterRef, { value: sequence }, { merge: true });
        transaction.set(orderRef, data);
        return { id: orderRef.id, ...data };
    });
    return toPurchaseOrderDto(order);
};

/**
 * Cambia un pedido leyendo su estado **dentro** de la transacción: un PATCH que
 * corre a la par de un "enviar" no puede escribir sobre un pedido ya congelado.
 */
const transitionOrder = async (
    id: string,
    decide: (order: PurchaseOrder) => Partial<Omit<PurchaseOrder, 'id'>>,
): Promise<PurchaseOrderDto> => {
    const ref = ordersRepo.purchaseOrdersCollection().doc(id);
    const updated = await db().runTransaction(async (transaction) => {
        const doc = await transaction.get(ref);
        if (!doc.exists) {
            throw notFound('Pedido');
        }
        const current = ordersRepo.mapPurchaseOrder(doc.id, doc.data()!);
        const changes = { ...decide(current), updatedAt: now() };
        transaction.update(ref, changes);
        return { ...current, ...changes };
    });
    return toPurchaseOrderDto(updated);
};

const assertDraft = (order: PurchaseOrder): void => {
    if (order.status !== 'draft') {
        throw conflict(order.status === 'sent'
            ? 'El pedido ya se envió; para cambiarlo cancélalo y crea otro'
            : 'El pedido está cancelado');
    }
};

export const updatePurchaseOrder = async (
    id: string,
    input: { items?: PurchaseOrderItemInput[]; notes?: string },
): Promise<PurchaseOrderDto> => {
    const existing = await ordersRepo.getPurchaseOrderById(id);
    if (!existing) {
        throw notFound('Pedido');
    }
    assertDraft(existing);
    const items = input.items
        ? await buildOrderItems(existing.supplierId, input.items, existing.items)
        : undefined;
    return transitionOrder(id, (order) => {
        assertDraft(order);
        return {
            ...(items ? { items, ...summarizeOrderItems(items) } : {}),
            ...(input.notes !== undefined ? { notes: input.notes.trim() || null } : {}),
        };
    });
};

export const sendPurchaseOrder = (id: string): Promise<PurchaseOrderDto> =>
    transitionOrder(id, (order) => {
        assertDraft(order);
        return { status: 'sent', sentAt: now() };
    });

export const cancelPurchaseOrder = (
    id: string,
    input: { reason: string; userId: string },
): Promise<PurchaseOrderDto> =>
    transitionOrder(id, (order) => {
        if (order.status === 'cancelled') {
            throw conflict('El pedido ya está cancelado');
        }
        return {
            status: 'cancelled',
            cancelledAt: now(),
            cancelledBy: input.userId,
            cancelReason: input.reason.trim(),
        };
    });

export const getPurchaseOrder = async (id: string): Promise<PurchaseOrder> => {
    const order = await ordersRepo.getPurchaseOrderById(id);
    if (!order) {
        throw notFound('Pedido');
    }
    return order;
};

export const listPurchaseOrders = async (
    filters: PurchaseOrderFilters & { page?: number; limit?: number; after?: string },
): Promise<{ items: PurchaseOrderDto[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const result = await ordersRepo.listPurchaseOrdersPage({ ...filters, page, limit });
    return {
        items: result.items.map(toPurchaseOrderDto),
        meta: buildListMeta(page, limit, result.total, result.nextCursor),
    };
};
