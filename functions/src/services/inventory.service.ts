import { FieldValue } from 'firebase-admin/firestore';
import {
    Batch,
    BatchWithDetails,
    BulkCreateEntriesResult,
    ExitReason,
    InventoryEntry,
    InventoryEntryItem,
    InventoryEntrySource,
    InventoryEntryWithDetails,
    InvoiceSummary,
    Product,
    ProductWithCategory,
    StockMovement,
    StockMovementWithDetails,
    Supplier,
} from '../types';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors';
import { writeAuditInTransaction } from './audit.service';
import {
    ledgerGroupOf,
    readEntryLedgerRowsInTransaction,
    writeStockLedgerEntryInTransaction,
} from './controlled.service';
import { matchesProductSearch } from '../utils/product-search';
import {
    buildListMeta,
    DEFAULT_HISTORY_WINDOW_DAYS,
    ListMeta,
    paginate,
    parsePagination,
} from '../utils/pagination';
import { db, now } from '../utils/firestore';
import { calendarDayOf, toCalendarTimestamp } from '../utils/calendar-date';
import { deterministicBatchId, normalizeLotKey, weightedBatchCost } from '../utils/batch-lot';
import * as productsRepo from '../repositories/products.repository';
import * as batchesRepo from '../repositories/batches.repository';
import * as movementsRepo from '../repositories/stock-movements.repository';
import * as suppliersRepo from '../repositories/suppliers.repository';
import * as entriesRepo from '../repositories/inventory-entries.repository';
import * as invoicesRepo from '../repositories/invoices.repository';
import * as categoriesRepo from '../repositories/categories.repository';
import * as productsService from './products.service';

export const listBatches = async (
    productId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
): Promise<{ items: BatchWithDetails[]; meta: ListMeta }> => {
    const product = await productsRepo.getProductById(productId);
    if (!product) {
        throw notFound('Producto');
    }

    const { page, limit } = parsePagination(filters.page, filters.limit);
    const productWithCategory = await loadProductWithCategory(product);
    const batches = await batchesRepo.listBatchesByProduct(productId);

    const supplierIds = [
        ...new Set(
            batches
                .map((batch) => batch.supplierId)
                .filter((id): id is string => Boolean(id)),
        ),
    ];
    const suppliers = await suppliersRepo.getSuppliersByIds(supplierIds);

    const legacyBatches = batches.filter((batch) => !batch.supplierId);
    const legacySupplierByBatch = new Map<string, Supplier | null>();
    await Promise.all(
        legacyBatches.map(async (batch) => {
            const referenceId = await movementsRepo.findEntryReferenceByBatchId(batch.id);
            if (!referenceId) {
                legacySupplierByBatch.set(batch.id, null);
                return;
            }
            const entry = await entriesRepo.getInventoryEntryById(referenceId);
            if (!entry?.supplierId) {
                legacySupplierByBatch.set(batch.id, null);
                return;
            }
            legacySupplierByBatch.set(
                batch.id,
                await suppliersRepo.getSupplierById(entry.supplierId),
            );
        }),
    );

    let items: BatchWithDetails[] = batches.map((batch) => ({
        ...batch,
        product: productWithCategory,
        supplier: batch.supplierId
            ? suppliers.get(batch.supplierId) ?? null
            : legacySupplierByBatch.get(batch.id) ?? null,
    }));

    if (filters.search) {
        const term = filters.search.toLowerCase();
        items = items.filter(
            (batch) =>
                batch.lotNumber.toLowerCase().includes(term) ||
                matchesProductSearch(batch.product, term) ||
                (batch.supplier?.name.toLowerCase().includes(term) ?? false),
        );
    }

    const paginated = paginate(items, page, limit);
    return {
        items: paginated.items,
        meta: buildListMeta(page, limit, paginated.total),
    };
};

type EntryItemInput = {
    productId: string;
    lotNumber?: string;
    expiryDate: string;
    quantity: number;
    costPrice?: number;
};

const normalizeExpiryDate = (expiryDate: string): string =>
    new Date(expiryDate).toISOString().slice(0, 10);

const defaultLotNumber = (productId: string, expiryDate: string) =>
    `${productId.slice(0, 8)}-${expiryDate.replace(/\D/g, '').slice(0, 8)}`;

/** Lote dentro de una entrada: producto + lote normalizado + caducidad (SPEC 59). */
const batchKey = (productId: string, lotNumber: string, expiryDate: string) =>
    `${productId}::${normalizeLotKey(lotNumber)}::${normalizeExpiryDate(expiryDate)}`;

const productLotKey = (productId: string, lotNumber: string) =>
    `${productId}::${normalizeLotKey(lotNumber)}`;

/**
 * Advertencias que no rechazan una entrada (SPEC 59). `LOT_EXPIRY_MISMATCH`: el
 * mismo lote del producto ya existe con otra caducidad. Se acepta —la factura
 * puede tener razón— y la caja lo muestra para que alguien la revise.
 */
export type EntryWarning = 'LOT_EXPIRY_MISMATCH';

/** Entrada registrada, con las advertencias de la captura (no se guardan). */
export type RecordedEntry = InventoryEntryWithDetails & { warnings?: EntryWarning[] };

const loadProductWithCategory = async (product: Product): Promise<ProductWithCategory> => {
    const category = await categoriesRepo.getCategoryById(product.categoryId);
    if (!category) {
        throw notFound('Categoría');
    }
    return { ...product, category };
};

/**
 * Los enriquecidos se ejecutan con `Promise.all`, así que guardar el valor ya
 * resuelto no evita nada: todas las llamadas concurrentes fallan la caché a la
 * vez y leen el mismo documento N veces. Guardando la *promesa* la primera
 * llamada gana y el resto se cuelga de ella, con una sola lectura por id.
 */
type PromiseCache<T> = Map<string, Promise<T>>;

const cached = <T>(cache: PromiseCache<T>, key: string, load: () => Promise<T>): Promise<T> => {
    const pending = cache.get(key);
    if (pending) {
        return pending;
    }
    const promise = load();
    cache.set(key, promise);
    return promise;
};

/** Caches compartidos por una operación de listado; ver `PromiseCache`. */
export interface EnrichCaches {
    suppliers: PromiseCache<Supplier | null>;
    /** Producto sin categoría: lo que basta para filtrar por `search` antes de enriquecer. */
    baseProducts: PromiseCache<Product | null>;
    products: PromiseCache<ProductWithCategory | null>;
    invoices: PromiseCache<InvoiceSummary | null>;
}

const createEnrichCaches = (): EnrichCaches => ({
    suppliers: new Map(),
    baseProducts: new Map(),
    products: new Map(),
    invoices: new Map(),
});

const loadCachedBaseProduct = (
    productId: string,
    caches: EnrichCaches,
): Promise<Product | null> =>
    cached(caches.baseProducts, productId, () => productsRepo.getProductById(productId));

/**
 * Sin `from` el listado lee solo los últimos 30 días; un `from` explícito se
 * respeta tal cual. `window` viaja en `meta` para que el front muestre qué vio.
 */
export const resolveHistoryWindow = (
    from?: string,
    to?: string,
): { from: string; to: string | null } => ({
    from: from ?? new Date(Date.now() - DEFAULT_HISTORY_WINDOW_DAYS * 86_400_000).toISOString(),
    to: to ?? null,
});

const loadCachedProduct = (
    productId: string,
    caches: EnrichCaches,
): Promise<ProductWithCategory | null> =>
    cached(caches.products, productId, async () => {
        const baseProduct = await loadCachedBaseProduct(productId, caches);
        return baseProduct ? loadProductWithCategory(baseProduct) : null;
    });

const enrichEntry = async (
    entry: InventoryEntry,
    caches: EnrichCaches = createEnrichCaches(),
): Promise<InventoryEntryWithDetails> => {
    const supplier = await cached(caches.suppliers, entry.supplierId, () =>
        suppliersRepo.getSupplierById(entry.supplierId),
    );
    if (!supplier) {
        throw notFound('Proveedor');
    }

    let invoice: InvoiceSummary | null = null;
    if (entry.invoiceId) {
        const invoiceId = entry.invoiceId;
        invoice = await cached(caches.invoices, invoiceId, async () => {
            const invoiceDoc = await invoicesRepo.getInvoiceById(invoiceId);
            return invoiceDoc
                ? {
                    id: invoiceDoc.id,
                    invoiceNumber: invoiceDoc.invoiceNumber,
                    invoiceDate: invoiceDoc.invoiceDate,
                    supplier: { id: supplier.id, name: supplier.name },
                }
                : null;
        });
    }

    const items = await Promise.all(
        entry.items.map(async (item) => {
            const product = await loadCachedProduct(item.productId, caches);
            if (!product) {
                throw notFound('Producto');
            }
            return { ...item, product };
        }),
    );

    return { ...entry, supplier, invoice, items };
};

const enrichMovement = async (
    movement: StockMovement,
    caches: EnrichCaches = createEnrichCaches(),
): Promise<StockMovementWithDetails> => {
    const product = await loadCachedProduct(movement.productId, caches);
    if (!product) {
        throw notFound('Producto');
    }
    return { ...movement, product };
};

export const listEntries = async (filters: {
    supplierId?: string;
    invoiceId?: string;
    from?: string;
    to?: string;
    search?: string;
    page?: number;
    limit?: number;
}): Promise<{ items: InventoryEntryWithDetails[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const window = resolveHistoryWindow(filters.from, filters.to);
    // Las entradas de **una** factura se leen todas (son pocas): el detalle suma
    // "Capturado: $X de $Y" (SPEC 58) y una ventana de 30 días dejaba fuera las
    // partidas de una factura vieja.
    const from = filters.invoiceId && !filters.from ? undefined : window.from;
    let entries = await entriesRepo.listInventoryEntries({ ...filters, from });

    const caches = createEnrichCaches();

    if (filters.search) {
        // Filtra antes de enriquecer: solo se lee proveedor y producto base (sin
        // categoría ni factura); la fila completa se arma solo para la página.
        const term = filters.search.toLowerCase();
        const matches = await Promise.all(
            entries.map(async (entry) => {
                const supplier = await cached(caches.suppliers, entry.supplierId, () =>
                    suppliersRepo.getSupplierById(entry.supplierId),
                );
                if (supplier?.name.toLowerCase().includes(term)) {
                    return true;
                }
                const products = await Promise.all(
                    entry.items.map((item) => loadCachedBaseProduct(item.productId, caches)),
                );
                return products.some((product) => product && matchesProductSearch(product, term));
            }),
        );
        entries = entries.filter((_, index) => matches[index]);
    }

    const paginated = paginate(entries, page, limit);
    const items = await Promise.all(
        paginated.items.map((entry) => enrichEntry(entry, caches)),
    );
    return {
        items,
        meta: { ...buildListMeta(page, limit, paginated.total), window },
    };
};

export const getEntry = async (id: string): Promise<InventoryEntryWithDetails> => {
    const entry = await entriesRepo.getInventoryEntryById(id);
    if (!entry) {
        throw notFound('Entrada de inventario');
    }
    return enrichEntry(entry);
};

type NormalizedEntryItem = {
    productId: string;
    lotNumber: string;
    expiryDate: string;
    quantity: number;
    costPrice?: number;
};

const normalizeAndValidateItems = async (
    items: EntryItemInput[],
): Promise<NormalizedEntryItem[]> => {
    if (!items.length) {
        throw badRequest('Debe incluir al menos un producto');
    }

    type CachedProduct = Awaited<ReturnType<typeof productsRepo.getProductById>>;
    const productCache = new Map<string, CachedProduct>();
    const normalizedItems = items.map((item) => {
        const expiry = new Date(item.expiryDate);
        if (Number.isNaN(expiry.getTime())) {
            throw badRequest('Fecha de caducidad inválida');
        }

        const expiryDate = normalizeExpiryDate(item.expiryDate);
        return {
            ...item,
            expiryDate,
            lotNumber: item.lotNumber?.trim() || defaultLotNumber(item.productId, expiryDate),
        };
    });

    const expiryByProductLot = new Map<string, string>();

    for (const item of normalizedItems) {
        if (item.quantity <= 0) {
            throw badRequest('La cantidad debe ser mayor a cero');
        }

        const lotKey = productLotKey(item.productId, item.lotNumber);
        const existingExpiry = expiryByProductLot.get(lotKey);
        if (existingExpiry && existingExpiry !== item.expiryDate) {
            throw badRequest(
                `El lote ${item.lotNumber} ya tiene otra fecha de caducidad en esta entrada`,
            );
        }
        expiryByProductLot.set(lotKey, item.expiryDate);

        let product = productCache.get(item.productId);
        if (!product) {
            product = await productsRepo.getProductById(item.productId);
            productCache.set(item.productId, product);
        }

        if (!product || !product.isActive) {
            throw notFound(`Producto ${item.productId}`);
        }
    }

    return normalizedItems;
};

// Corre antes de crear cualquier producto inline en recordDirectEntry: si un
// ítem posterior tiene datos inválidos, falla aquí y no deja productos huérfanos
// sin lote/entrada asociada (ver normalizeAndValidateItems para el resto).
export const assertValidExpiryAndQuantity = (
    items: Array<{ expiryDate: string; quantity: number }>,
): void => {
    for (const item of items) {
        if (Number.isNaN(new Date(item.expiryDate).getTime())) {
            throw badRequest('Fecha de caducidad inválida');
        }
        if (item.quantity <= 0) {
            throw badRequest('La cantidad debe ser mayor a cero');
        }
    }
};

const persistEntryItems = async (input: {
    supplierId: string;
    items: NormalizedEntryItem[];
    userId: string;
    source: InventoryEntrySource;
    invoiceId?: string;
    notes?: string;
    /** Llave con la que la caja registró la partida (SPEC 55). */
    idempotencyKey?: string;
    /** Para el libro de controlados (SPEC 61). */
    supplierName?: string;
    invoiceFolio?: string;
}): Promise<{ entry: InventoryEntry; warnings: EntryWarning[] }> => {
    const firestore = db();
    const batches = firestore.collection('batches');
    const entryRef = firestore.collection('inventoryEntries').doc();
    const timestamp = now();
    type BatchTarget = {
        productId: string;
        lotNumber: string;
        lotKey: string;
        expiryDate: string;
    };
    const uniqueBatches = new Map<string, BatchTarget>();
    // Por producto + lote normalizado: las formas en que llegó escrito, para
    // encontrar los lotes anteriores (sin `lotKey`) por su texto.
    type LotGroup = { productId: string; lotKey: string; spellings: Set<string> };
    const lotGroups = new Map<string, LotGroup>();

    for (const item of input.items) {
        const lotKey = normalizeLotKey(item.lotNumber);
        uniqueBatches.set(batchKey(item.productId, item.lotNumber, item.expiryDate), {
            productId: item.productId,
            lotNumber: item.lotNumber,
            lotKey,
            expiryDate: item.expiryDate,
        });
        const groupKey = productLotKey(item.productId, item.lotNumber);
        const group = lotGroups.get(groupKey) ??
            { productId: item.productId, lotKey, spellings: new Set<string>([lotKey]) };
        group.spellings.add(item.lotNumber);
        lotGroups.set(groupKey, group);
    }

    const stockDeltaByProduct = new Map<string, number>();
    for (const item of input.items) {
        stockDeltaByProduct.set(
            item.productId,
            (stockDeltaByProduct.get(item.productId) ?? 0) + item.quantity,
        );
    }

    return firestore.runTransaction(async (transaction) => {
        // --- Lecturas (todas antes de cualquier escritura) -----------------------
        // El lote existente se decide **dentro** de la transacción (SPEC 59): fuera
        // de ella, dos entradas simultáneas del mismo lote nuevo creaban dos lotes.
        const lotsByGroup = new Map<string, Batch[]>();
        await Promise.all([...lotGroups.entries()].map(async ([groupKey, group]) => {
            const [byKey, byText] = await Promise.all([
                transaction.get(batches
                    .where('productId', '==', group.productId)
                    .where('lotKey', '==', group.lotKey)),
                // Lotes anteriores a `lotKey`: se buscan por las formas en que llegó
                // escrito el lote (Firestore admite hasta 30 valores en `in`).
                transaction.get(batches
                    .where('productId', '==', group.productId)
                    .where('lotNumber', 'in', [...group.spellings].slice(0, 30))),
            ]);
            const found = new Map<string, Batch>();
            for (const doc of [...byKey.docs, ...byText.docs]) {
                const batch = { id: doc.id, ...doc.data() } as Batch;
                if ((batch.lotKey ?? normalizeLotKey(batch.lotNumber)) === group.lotKey) {
                    found.set(batch.id, batch);
                }
            }
            lotsByGroup.set(groupKey, [...found.values()]);
        }));

        const batchState = new Map<string, Batch>();
        const newBatchIds = new Map<string, string>();
        const warnings = new Set<EntryWarning>();
        await Promise.all([...uniqueBatches.entries()].map(async ([key, target]) => {
            const sameLot = lotsByGroup.get(productLotKey(target.productId, target.lotNumber))
                ?? [];
            if (sameLot.some((batch) => calendarDayOf(batch.expiryDate) !== target.expiryDate)) {
                warnings.add('LOT_EXPIRY_MISMATCH');
            }
            // El documento determinista se lee siempre: es el que hace chocar a dos
            // entradas simultáneas del mismo lote nuevo.
            const id = deterministicBatchId(target.productId, target.lotKey, target.expiryDate);
            const doc = await transaction.get(batches.doc(id));
            const existing = doc.exists
                ? ({ id: doc.id, ...doc.data() } as Batch)
                : sameLot.find((batch) => calendarDayOf(batch.expiryDate) === target.expiryDate);
            if (existing) {
                batchState.set(key, existing);
            } else {
                newBatchIds.set(key, id);
            }
        }));

        // Productos de la entrada, leídos aquí para asentar en el libro de
        // controlados con el grupo vigente al recibir (SPEC 61).
        const uniqueProductIds = [...new Set(input.items.map((item) => item.productId))];
        const productDocs = await transaction.getAll(
            ...uniqueProductIds.map((id) => firestore.collection('products').doc(id)),
        );
        const productById = new Map(productDocs.map((doc) =>
            [doc.id, doc.exists ? ({ id: doc.id, ...doc.data() } as Product) : null]));

        // --- Escrituras -----------------------------------------------------------
        const entryItems: InventoryEntryItem[] = [];

        for (const item of input.items) {
            const key = batchKey(item.productId, item.lotNumber, item.expiryDate);
            const lotKey = normalizeLotKey(item.lotNumber);
            const existingBatch = batchState.get(key);
            const movementRef = firestore.collection('stockMovements').doc();
            let batch: Batch;

            if (existingBatch) {
                const batchRef = batches.doc(existingBatch.id);
                const newQuantity = existingBatch.quantity + item.quantity;
                batch = {
                    ...existingBatch,
                    lotKey,
                    quantity: newQuantity,
                    // Promedio ponderado (SPEC 59): antes ganaba el último costo y
                    // las piezas que ya estaban quedaban valuadas a otro precio.
                    costPrice: weightedBatchCost(
                        existingBatch.quantity,
                        existingBatch.costPrice,
                        item.quantity,
                        item.costPrice,
                    ),
                    supplierId: existingBatch.supplierId ?? input.supplierId,
                    updatedAt: timestamp,
                };
                transaction.update(batchRef, {
                    lotKey,
                    quantity: newQuantity,
                    costPrice: batch.costPrice,
                    supplierId: batch.supplierId,
                    updatedAt: timestamp,
                });
            } else {
                const batchRef = batches.doc(newBatchIds.get(key)!);
                const batchData = {
                    productId: item.productId,
                    lotNumber: item.lotNumber,
                    lotKey,
                    expiryDate: toCalendarTimestamp(item.expiryDate),
                    quantity: item.quantity,
                    costPrice: item.costPrice,
                    supplierId: input.supplierId,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                };
                transaction.set(batchRef, batchData);
                batch = { id: batchRef.id, ...batchData };
            }

            batchState.set(key, batch);

            const movementData = {
                type: 'entry' as const,
                productId: item.productId,
                batchId: batch.id,
                quantity: item.quantity,
                referenceId: entryRef.id,
                userId: input.userId,
                createdAt: timestamp,
            };
            transaction.set(movementRef, movementData);

            // Libro de control (SPEC 61): un renglón por partida de un grupo que
            // lo lleva, en la misma transacción que la entrada.
            const product = productById.get(item.productId);
            const ledgerGroup = ledgerGroupOf(product);
            if (product && ledgerGroup) {
                writeStockLedgerEntryInTransaction(transaction, {
                    type: 'entry',
                    productId: item.productId,
                    productName: product.name,
                    controlledGroup: ledgerGroup,
                    quantity: item.quantity,
                    lotNumber: item.lotNumber,
                    batchId: batch.id,
                    expiryDate: item.expiryDate,
                    supplierId: input.supplierId,
                    supplierName: input.supplierName ?? null,
                    invoiceId: input.invoiceId ?? null,
                    invoiceFolio: input.invoiceFolio ?? null,
                    entryId: entryRef.id,
                    userId: input.userId,
                    createdAt: timestamp,
                });
            }

            entryItems.push({
                productId: item.productId,
                lotNumber: item.lotNumber,
                expiryDate: toCalendarTimestamp(item.expiryDate),
                quantity: item.quantity,
                costPrice: item.costPrice,
                batchId: batch.id,
            });
        }

        const entryData: Omit<InventoryEntry, 'id'> = {
            supplierId: input.supplierId,
            source: input.source,
            productIds: uniqueProductIds,
            items: entryItems,
            createdAt: timestamp,
            createdBy: input.userId,
            updatedAt: timestamp,
            updatedBy: input.userId,
            ...(input.invoiceId ? { invoiceId: input.invoiceId } : {}),
            ...(input.notes?.trim() ? { notes: input.notes.trim() } : {}),
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        };
        transaction.set(entryRef, entryData);

        const lastCostByProduct = new Map<string, number>();
        for (const item of input.items) {
            if (item.costPrice !== undefined) {
                lastCostByProduct.set(item.productId, item.costPrice);
            }
        }

        for (const productId of uniqueProductIds) {
            const lastCostPrice = lastCostByProduct.get(productId);
            transaction.update(firestore.collection('products').doc(productId), {
                suppliers: FieldValue.arrayUnion(input.supplierId),
                totalStock: FieldValue.increment(stockDeltaByProduct.get(productId) ?? 0),
                updatedAt: timestamp,
                ...(lastCostPrice !== undefined
                    ? {
                        [`lastCostPriceBySupplier.${input.supplierId}`]: lastCostPrice,
                        lastCostSupplierId: input.supplierId,
                    }
                    : {}),
            });
        }

        return { entry: { id: entryRef.id, ...entryData }, warnings: [...warnings] };
    });
};

/** La entrada enriquecida, con sus advertencias solo si hubo alguna. */
const withWarnings = async (
    recorded: { entry: InventoryEntry; warnings: EntryWarning[] },
): Promise<RecordedEntry> => {
    const entry = await enrichEntry(recorded.entry);
    return recorded.warnings.length ? { ...entry, warnings: recorded.warnings } : entry;
};

export const assertActiveSupplier = async (supplierId: string): Promise<Supplier> => {
    const supplier = await suppliersRepo.getSupplierById(supplierId);
    if (!supplier) {
        throw notFound('Proveedor');
    }
    if (!supplier.isActive) {
        throw badRequest('El proveedor no está activo');
    }
    return supplier;
};

export const recordEntry = async (input: {
    invoiceId: string;
    items: EntryItemInput[];
    userId: string;
    /** Se guarda en la entrada para emparejar reintentos (SPEC 55). */
    idempotencyKey?: string;
}): Promise<RecordedEntry> => {
    const invoice = await invoicesRepo.getInvoiceById(input.invoiceId);
    if (!invoice) {
        throw notFound('Factura');
    }

    const supplier = await assertActiveSupplier(invoice.supplierId);
    const normalizedItems = await normalizeAndValidateItems(input.items);
    const recorded = await persistEntryItems({
        supplierId: invoice.supplierId,
        items: normalizedItems,
        userId: input.userId,
        source: 'invoice',
        invoiceId: input.invoiceId,
        idempotencyKey: input.idempotencyKey,
        supplierName: supplier.name,
        invoiceFolio: invoice.invoiceNumber,
    });

    return withWarnings(recorded);
};

type DirectEntryItemInput = {
    productId?: string;
    product?: Parameters<typeof productsService.createProduct>[0];
    lotNumber?: string;
    expiryDate: string;
    quantity: number;
    costPrice?: number;
};

export const recordDirectEntry = async (input: {
    supplierId: string;
    notes?: string;
    items: DirectEntryItemInput[];
    userId: string;
}): Promise<RecordedEntry> => {
    if (!input.items.length) {
        throw badRequest('Debe incluir al menos un producto');
    }

    assertValidExpiryAndQuantity(input.items);
    const supplier = await assertActiveSupplier(input.supplierId);

    // Todas las altas se revisan antes de crear la primera: si la segunda choca
    // por SKU, la primera ya no queda huérfana en el catálogo (SPEC 55).
    const inlineProducts = input.items.flatMap((item) => (item.product ? [item.product] : []));
    if (inlineProducts.length > 0) {
        await productsService.assertProductsCreatable(inlineProducts);
    }

    const resolvedItems: EntryItemInput[] = [];
    for (const item of input.items) {
        let productId = item.productId;

        if (item.product) {
            const created = await productsService.createProduct(item.product);
            productId = created.id;
        }

        if (!productId) {
            throw badRequest('Cada ítem debe incluir productId o product');
        }

        resolvedItems.push({
            productId,
            expiryDate: item.expiryDate,
            quantity: item.quantity,
            ...(item.lotNumber !== undefined ? { lotNumber: item.lotNumber } : {}),
            ...(item.costPrice !== undefined ? { costPrice: item.costPrice } : {}),
        });
    }

    const normalizedItems = await normalizeAndValidateItems(resolvedItems);
    const recorded = await persistEntryItems({
        supplierId: input.supplierId,
        items: normalizedItems,
        userId: input.userId,
        source: 'direct',
        notes: input.notes,
        supplierName: supplier.name,
    });

    return withWarnings(recorded);
};

export const bulkCreateEntries = async (
    entries: Array<{
        invoiceId?: string;
        supplierId?: string;
        notes?: string;
        items: EntryItemInput[];
    }>,
    userId: string,
): Promise<BulkCreateEntriesResult> => {
    const created: InventoryEntryWithDetails[] = [];
    const errors: BulkCreateEntriesResult['errors'] = [];

    for (let index = 0; index < entries.length; index++) {
        const group = entries[index];
        try {
            const entry = group.invoiceId
                ? await recordEntry({ invoiceId: group.invoiceId, items: group.items, userId })
                : await recordDirectEntry({
                    supplierId: group.supplierId!,
                    notes: group.notes,
                    items: group.items,
                    userId,
                });
            created.push(entry);
        } catch (error) {
            errors.push({
                index,
                message: error instanceof Error ? error.message : 'No se pudo registrar la entrada',
            });
        }
    }

    return { created, errors };
};

export const recordExit = async (input: {
    productId: string;
    batchId: string;
    quantity: number;
    reason: ExitReason;
    notes?: string;
    userId: string;
}): Promise<{ batch: Batch; movement: StockMovement }> => {
    if (input.quantity <= 0) {
        throw badRequest('La cantidad debe ser mayor a cero');
    }

    const product = await productsRepo.getProductById(input.productId);
    if (!product) {
        throw notFound('Producto');
    }

    const batch = await batchesRepo.getBatchById(input.batchId);
    if (!batch || batch.productId !== input.productId) {
        throw notFound('Lote');
    }

    const movementType = input.reason === 'waste' ? 'exit_waste' : 'exit_expiry';
    const firestore = db();
    const batchRef = firestore.collection('batches').doc(batch.id);
    const movementRef = firestore.collection('stockMovements').doc();
    const timestamp = now();

    const productRef = firestore.collection('products').doc(input.productId);

    const result = await firestore.runTransaction(async (transaction) => {
        const [batchDoc, productDoc] = await transaction.getAll(batchRef, productRef);
        if (!batchDoc.exists) {
            throw notFound('Lote');
        }

        const current = batchDoc.data() as Omit<Batch, 'id'>;
        if (current.productId !== input.productId) {
            throw notFound('Lote');
        }
        if (current.quantity < input.quantity) {
            throw badRequest('Cantidad superior al stock del lote');
        }

        const newQuantity = current.quantity - input.quantity;
        transaction.update(batchRef, {
            quantity: newQuantity,
            updatedAt: timestamp,
        });

        transaction.update(firestore.collection('products').doc(input.productId), {
            totalStock: FieldValue.increment(-input.quantity),
            updatedAt: timestamp,
        });

        const movementData: Omit<StockMovement, 'id'> = {
            type: movementType,
            productId: input.productId,
            batchId: batch.id,
            quantity: input.quantity,
            reason: input.notes?.trim() ?? input.reason,
            userId: input.userId,
            createdAt: timestamp,
        };
        transaction.set(movementRef, movementData);

        // Libro de control (SPEC 61): la merma o caducidad de un controlado se
        // asienta con cantidad negativa en la misma transacción.
        const ledgerProduct = productDoc.exists
            ? ({ id: productDoc.id, ...productDoc.data() } as Product)
            : product;
        const ledgerGroup = ledgerGroupOf(ledgerProduct);
        if (ledgerGroup) {
            writeStockLedgerEntryInTransaction(transaction, {
                type: movementType,
                productId: input.productId,
                productName: ledgerProduct.name,
                controlledGroup: ledgerGroup,
                quantity: -input.quantity,
                lotNumber: current.lotNumber,
                batchId: batch.id,
                expiryDate: current.expiryDate ? calendarDayOf(current.expiryDate) : null,
                userId: input.userId,
                createdAt: timestamp,
            });
        }

        return {
            batch: {
                id: batch.id,
                ...current,
                quantity: newQuantity,
                updatedAt: timestamp,
            },
            movement: { id: movementRef.id, ...movementData },
        };
    });

    return result;
};

/** Cancelar una entrada mueve existencias ya recibidas: solo admin o gerente (SPEC 58). */
export const assertCanCancelEntry = (roleSlug: string | null | undefined): void => {
    if (roleSlug !== 'admin' && roleSlug !== 'manager') {
        throw forbidden('Solo un administrador o gerente puede cancelar una entrada');
    }
};

/**
 * Cancela una entrada con **contramovimiento** (SPEC 58): a cada lote se le restan
 * las piezas que esa entrada le sumó, con un movimiento `entry_cancel` negativo por
 * partida, se baja `products.totalStock`, se marca la entrada `cancelledAt` y se
 * audita `inventory.entry_cancelled`, todo en una transacción. Nada se borra.
 *
 * Si algún lote ya no tiene esas piezas (se vendieron o salieron), no se cancela
 * nada: 400 con el detalle. Eso se resuelve con un conteo, no restando a ciegas.
 *
 * El costo del lote no se recalcula: el promedio ponderado (SPEC 59) no se puede
 * deshacer sin saber qué piezas salieron, y la spec no lo pide.
 */
export const cancelEntry = async (input: {
    entryId: string;
    reason: string;
    userId: string;
    roleSlug?: string | null;
}): Promise<InventoryEntryWithDetails> => {
    assertCanCancelEntry(input.roleSlug);
    const reason = input.reason.trim();
    const firestore = db();
    const entryRef = firestore.collection('inventoryEntries').doc(input.entryId);
    const timestamp = now();

    const cancelled = await firestore.runTransaction(async (transaction) => {
        // --- Lecturas -----------------------------------------------------------
        const entryDoc = await transaction.get(entryRef);
        if (!entryDoc.exists) {
            throw notFound('Entrada de inventario');
        }
        const entry = { id: entryDoc.id, ...entryDoc.data() } as InventoryEntry;
        if (entry.cancelledAt) {
            throw conflict('Esta entrada ya fue cancelada');
        }
        if (entry.items.some((item) => !item.batchId)) {
            throw badRequest(
                'La entrada no registra el lote de cada partida; corrígela con un conteo',
            );
        }

        const toRemoveByBatch = new Map<string, number>();
        for (const item of entry.items) {
            toRemoveByBatch.set(
                item.batchId,
                (toRemoveByBatch.get(item.batchId) ?? 0) + item.quantity,
            );
        }
        const batchIds = [...toRemoveByBatch.keys()];
        const batchDocs = await transaction.getAll(
            ...batchIds.map((id) => firestore.collection('batches').doc(id)),
        );

        const shortages: string[] = [];
        batchDocs.forEach((doc, index) => {
            const batchId = batchIds[index];
            const needed = toRemoveByBatch.get(batchId)!;
            const lot = entry.items.find((item) => item.batchId === batchId)!.lotNumber;
            const available = doc.exists ? (doc.data()!.quantity as number) : 0;
            if (available < needed) {
                shortages.push(
                    `lote ${lot}: la entrada sumó ${needed} y quedan ${Math.max(available, 0)}`,
                );
            }
        });
        if (shortages.length) {
            throw badRequest(
                'No se puede cancelar: ya salieron piezas de esta entrada ' +
                `(${shortages.join('; ')}). Corrige las existencias con un conteo.`,
            );
        }

        // Renglones que la entrada asentó en el libro de controlados (SPEC 61): se
        // contra-asientan tal cual, aunque el producto haya cambiado de grupo. Una
        // entrada anterior al libro de entradas no tiene renglones que cancelar.
        const ledgerRows = await readEntryLedgerRowsInTransaction(transaction, entry.id);

        // --- Escrituras ---------------------------------------------------------
        batchDocs.forEach((doc, index) => {
            transaction.update(doc.ref, {
                quantity: FieldValue.increment(-toRemoveByBatch.get(batchIds[index])!),
                updatedAt: timestamp,
            });
        });

        const removedByProduct = new Map<string, number>();
        for (const item of entry.items) {
            removedByProduct.set(
                item.productId,
                (removedByProduct.get(item.productId) ?? 0) + item.quantity,
            );
            const movement: Omit<StockMovement, 'id'> = {
                type: 'entry_cancel',
                productId: item.productId,
                batchId: item.batchId,
                quantity: -item.quantity,
                reason,
                referenceId: entry.id,
                userId: input.userId,
                createdAt: timestamp,
            };
            transaction.set(firestore.collection('stockMovements').doc(), movement);
        }
        for (const [productId, removed] of removedByProduct) {
            transaction.update(firestore.collection('products').doc(productId), {
                totalStock: FieldValue.increment(-removed),
                updatedAt: timestamp,
            });
        }

        for (const row of ledgerRows) {
            writeStockLedgerEntryInTransaction(transaction, {
                type: 'entry_cancel',
                productId: row.productId,
                productName: row.productName,
                controlledGroup: row.controlledGroup,
                quantity: -row.quantity,
                lotNumber: row.lotNumbers[0] ?? '',
                batchId: row.batchId ?? '',
                expiryDate: row.expiryDate ?? null,
                supplierId: row.supplierId ?? null,
                supplierName: row.supplierName ?? null,
                invoiceId: row.invoiceId ?? null,
                invoiceFolio: row.invoiceFolio ?? null,
                entryId: entry.id,
                userId: input.userId,
                createdAt: timestamp,
            });
        }

        const cancellation = {
            cancelledAt: timestamp,
            cancelledBy: input.userId,
            cancelReason: reason,
            updatedAt: timestamp,
            updatedBy: input.userId,
        };
        transaction.update(entryRef, cancellation);

        writeAuditInTransaction(transaction, {
            action: 'inventory.entry_cancelled',
            entity: 'inventoryEntry',
            entityId: entry.id,
            summary: `Entrada cancelada: ${reason}`,
            userId: input.userId,
            roleSlug: input.roleSlug ?? null,
            metadata: {
                invoiceId: entry.invoiceId ?? null,
                supplierId: entry.supplierId,
                items: entry.items.map((item) => ({
                    productId: item.productId,
                    batchId: item.batchId,
                    lotNumber: item.lotNumber,
                    quantity: item.quantity,
                })),
            },
        });

        return { ...entry, ...cancellation };
    });

    return enrichEntry(cancelled);
};

export const listMovements = async (filters: {
    productId?: string;
    type?: StockMovement['type'];
    from?: string;
    to?: string;
    search?: string;
    page?: number;
    limit?: number;
    /** Cursor opaco de la página anterior (SPEC 08); no aplica con `search`. */
    after?: string;
}): Promise<{ items: StockMovementWithDetails[]; meta: ListMeta }> => {
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const window = resolveHistoryWindow(filters.from, filters.to);

    if (!filters.search) {
        // Sin búsqueda la página se resuelve en Firestore, con cursor (SPEC 08) y
        // sobre la ventana por defecto (SPEC 11).
        const result = await movementsRepo.listStockMovementsPage({
            productId: filters.productId,
            type: filters.type,
            from: window.from,
            to: filters.to,
            page,
            limit,
            after: filters.after,
        });
        const caches = createEnrichCaches();
        const items = await Promise.all(
            result.items.map((movement) => enrichMovement(movement, caches)),
        );
        return {
            items,
            meta: { ...buildListMeta(page, limit, result.total, result.nextCursor), window },
        };
    }

    let movements = await movementsRepo.listStockMovements({
        productId: filters.productId,
        type: filters.type,
        from: window.from,
        to: filters.to,
    });

    const caches = createEnrichCaches();

    // Filtra antes de enriquecer: tipo y motivo no cuestan lecturas; el producto
    // base (sin categoría) solo se lee para lo que no coincidió.
    const term = filters.search.toLowerCase();
    const matches = await Promise.all(
        movements.map(async (movement) => {
            if (
                movement.type.toLowerCase().includes(term) ||
                (movement.reason?.toLowerCase().includes(term) ?? false)
            ) {
                return true;
            }
            const product = await loadCachedBaseProduct(movement.productId, caches);
            return !!product && matchesProductSearch(product, term);
        }),
    );
    movements = movements.filter((_, index) => matches[index]);

    const paginated = paginate(movements, page, limit);
    const items = await Promise.all(
        paginated.items.map((movement) => enrichMovement(movement, caches)),
    );
    return {
        items,
        meta: { ...buildListMeta(page, limit, paginated.total), window },
    };
};
