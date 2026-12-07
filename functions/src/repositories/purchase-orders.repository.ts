import { Timestamp } from 'firebase-admin/firestore';
import { db, toTimestamp } from '../utils/firestore';
import { PaginatedResult, paginateQuery } from '../utils/firestore-pagination';

export type PurchaseOrderStatus = 'draft' | 'sent' | 'cancelled';

export interface PurchaseOrderItem {
    productId: string;
    productName: string;
    sku: string;
    /** Piezas (SPEC 75: no se redondea a cajas). */
    quantity: number;
    /** Costo por pieza que leyó el servidor; `null` si el producto no tiene costo. */
    estimatedUnitCost: number | null;
    /** Lo que sugería la pantalla; `null` si el renglón se agregó a mano. */
    suggestedQuantity: number | null;
    stockAtCreation: number;
}

export interface PurchaseOrder {
    id: string;
    folio: string;
    supplierId: string;
    supplierName: string;
    status: PurchaseOrderStatus;
    params: { windowDays: number; coverDays: number };
    notes: string | null;
    items: PurchaseOrderItem[];
    /** Suma de `quantity × estimatedUnitCost` de los renglones con costo. */
    estimatedTotal: number;
    itemsWithoutCost: number;
    createdBy: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    sentAt: Timestamp | null;
    cancelledAt: Timestamp | null;
    cancelledBy: string | null;
    cancelReason: string | null;
}

export const purchaseOrdersCollection = () => db().collection('purchaseOrders');

export const mapPurchaseOrder = (
    id: string,
    data: FirebaseFirestore.DocumentData,
): PurchaseOrder => ({
    id,
    folio: data.folio as string,
    supplierId: data.supplierId as string,
    supplierName: (data.supplierName as string | undefined) ?? '',
    status: data.status as PurchaseOrderStatus,
    params: data.params as PurchaseOrder['params'],
    notes: (data.notes as string | null | undefined) ?? null,
    items: (data.items as PurchaseOrderItem[] | undefined) ?? [],
    estimatedTotal: (data.estimatedTotal as number | undefined) ?? 0,
    itemsWithoutCost: (data.itemsWithoutCost as number | undefined) ?? 0,
    createdBy: data.createdBy as string,
    createdAt: data.createdAt as Timestamp,
    updatedAt: data.updatedAt as Timestamp,
    sentAt: (data.sentAt as Timestamp | null | undefined) ?? null,
    cancelledAt: (data.cancelledAt as Timestamp | null | undefined) ?? null,
    cancelledBy: (data.cancelledBy as string | null | undefined) ?? null,
    cancelReason: (data.cancelReason as string | null | undefined) ?? null,
});

export const getPurchaseOrderById = async (id: string): Promise<PurchaseOrder | null> => {
    const doc = await purchaseOrdersCollection().doc(id).get();
    return doc.exists ? mapPurchaseOrder(doc.id, doc.data()!) : null;
};

export interface PurchaseOrderFilters {
    status?: PurchaseOrderStatus;
    supplierId?: string;
    from?: string;
    to?: string;
}

/**
 * Una sola igualdad llega a Firestore (`supplierId`, si no `status`), con los
 * índices `[supplierId, createdAt]` / `[status, createdAt]`; con las dos, el
 * estado se filtra en memoria (`keep`) y no hace falta un índice de tres campos.
 */
export const listPurchaseOrdersPage = async (
    filters: PurchaseOrderFilters & { page: number; limit: number; after?: string },
): Promise<PaginatedResult<PurchaseOrder>> => {
    let query: FirebaseFirestore.Query = purchaseOrdersCollection();
    if (filters.supplierId) {
        query = query.where('supplierId', '==', filters.supplierId);
    } else if (filters.status) {
        query = query.where('status', '==', filters.status);
    }
    if (filters.from) {
        query = query.where('createdAt', '>=', toTimestamp(filters.from));
    }
    if (filters.to) {
        query = query.where('createdAt', '<=', toTimestamp(filters.to));
    }
    const statusInMemory = filters.supplierId && filters.status ? filters.status : undefined;
    return paginateQuery(
        query.orderBy('createdAt', 'desc'),
        (doc) => mapPurchaseOrder(doc.id, doc.data()),
        filters.page,
        filters.limit,
        {
            after: filters.after,
            order: [{ field: 'createdAt', direction: 'desc' }],
            ...(statusInMemory ? { keep: (order) => order.status === statusInMemory } : {}),
        },
    );
};
