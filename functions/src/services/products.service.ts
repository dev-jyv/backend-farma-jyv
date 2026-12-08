import {
    Batch,
    BulkCreateProductsResult,
    ControlledGroup,
    InvoiceSummary,
    Product,
    ProductDetail,
    ProductInvoiceHistoryItem,
    ProductPurchaseHistoryItem,
    ProductSaleHistoryItem,
    ProductWithCategory,
    Supplier,
    SupplierSummary,
    isSaleProductItem,
} from '../types';
import { AppError, badRequest, conflict, notFound } from '../utils/errors';
import {
    buildListMeta,
    buildListResult,
    ListMeta,
    paginate,
    parsePagination,
} from '../utils/pagination';
import { matchesProductSearch } from '../utils/product-search';
import { productNameKey } from '../utils/product-match';
import { boxConfigProblem, boxPriceExceedsPieces } from '../utils/box-sale';
import { getFileUrl } from '../utils/storage';
import { Timestamp } from 'firebase-admin/firestore';
import * as productsRepo from '../repositories/products.repository';
import * as categoriesRepo from '../repositories/categories.repository';
import * as batchesRepo from '../repositories/batches.repository';
import * as suppliersRepo from '../repositories/suppliers.repository';
import * as entriesRepo from '../repositories/inventory-entries.repository';
import * as salesRepo from '../repositories/sales.repository';
import * as invoicesRepo from '../repositories/invoices.repository';
import { AuditActor, diffFields, recordAudit } from './audit.service';
import { retirePromotionsBrokenByPrice } from './promotions.service';
import * as catalogSnapshot from './catalog-snapshot.service';

const loadSuppliersSummary = async (
    supplierIds: string[],
    lastCostPriceBySupplier: Record<string, number> = {},
): Promise<SupplierSummary[]> => {
    if (!supplierIds.length) {
        return [];
    }

    const suppliers = await suppliersRepo.getSuppliersByIds(supplierIds);
    return supplierIds
        .map((id) => suppliers.get(id))
        .filter((supplier): supplier is Supplier => Boolean(supplier))
        .map(({ id, name }) => ({
            id,
            name,
            ...(lastCostPriceBySupplier[id] !== undefined
                ? { lastCostPrice: lastCostPriceBySupplier[id] }
                : {}),
        }));
};

const loadInvoiceSummary = async (
    invoiceId: string,
    supplier: Pick<Supplier, 'id' | 'name'>,
    invoiceCache: Map<string, InvoiceSummary | null>,
): Promise<InvoiceSummary | null> => {
    let cached = invoiceCache.get(invoiceId);
    if (cached === undefined) {
        const invoiceDoc = await invoicesRepo.getInvoiceById(invoiceId);
        cached = invoiceDoc
            ? {
                id: invoiceDoc.id,
                invoiceNumber: invoiceDoc.invoiceNumber,
                invoiceDate: invoiceDoc.invoiceDate,
                supplier: { id: supplier.id, name: supplier.name },
            }
            : null;
        invoiceCache.set(invoiceId, cached);
    }
    return cached;
};

const loadPurchaseHistory = async (
    productId: string,
): Promise<ProductPurchaseHistoryItem[]> => {
    // Las entradas canceladas (SPEC 58) no son compras ni mercancía recibida.
    const entries = (await entriesRepo.listInventoryEntries({ productId }))
        .filter((entry) => !entry.cancelledAt);
    const supplierCache = new Map<string, Supplier | null>();
    const invoiceCache = new Map<string, InvoiceSummary | null>();
    const history: ProductPurchaseHistoryItem[] = [];

    for (const entry of entries) {
        let supplier = supplierCache.get(entry.supplierId);
        if (supplier === undefined) {
            supplier = await suppliersRepo.getSupplierById(entry.supplierId);
            supplierCache.set(entry.supplierId, supplier);
        }
        if (!supplier) {
            throw notFound('Proveedor');
        }

        const supplierSummary = { id: supplier.id, name: supplier.name };
        const invoice = entry.invoiceId
            ? await loadInvoiceSummary(entry.invoiceId, supplierSummary, invoiceCache)
            : null;

        for (const item of entry.items) {
            if (item.productId !== productId) {
                continue;
            }
            history.push({
                entryId: entry.id,
                supplier: supplierSummary,
                invoice,
                lotNumber: item.lotNumber,
                expiryDate: item.expiryDate,
                quantity: item.quantity,
                ...(item.costPrice !== undefined ? { costPrice: item.costPrice } : {}),
                batchId: item.batchId,
                createdAt: entry.createdAt,
            });
        }
    }

    return history.sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
};

const loadSalesHistory = async (productId: string): Promise<ProductSaleHistoryItem[]> => {
    const { items: sales } = await salesRepo.listSales({ productId });
    const history: ProductSaleHistoryItem[] = [];

    for (const sale of sales) {
        for (const item of sale.items) {
            // Una venta mixta trae partidas de servicio: no tienen `productId`
            // ni historial de inventario que mostrar.
            if (!isSaleProductItem(item) || item.productId !== productId) {
                continue;
            }
            history.push({
                saleId: sale.id,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                subtotal: item.subtotal,
                paymentMethod: sale.paymentMethod,
                createdAt: sale.createdAt,
            });
        }
    }

    return history.sort((a, b) => b.createdAt.toMillis() - a.createdAt.toMillis());
};

const loadInvoiceHistory = async (
    productId: string,
): Promise<ProductInvoiceHistoryItem[]> => {
    // Las entradas canceladas (SPEC 58) no son compras ni mercancía recibida.
    const entries = (await entriesRepo.listInventoryEntries({ productId }))
        .filter((entry) => !entry.cancelledAt);
    const grouped = new Map<string, { quantityReceived: number; lastReceivedAt: number }>();

    for (const entry of entries) {
        if (!entry.invoiceId) {
            continue;
        }
        const productQuantity = entry.items
            .filter((item) => item.productId === productId)
            .reduce((sum, item) => sum + item.quantity, 0);
        const entryMs = entry.createdAt.toMillis();
        const existing = grouped.get(entry.invoiceId);

        if (existing) {
            existing.quantityReceived += productQuantity;
            existing.lastReceivedAt = Math.max(existing.lastReceivedAt, entryMs);
        } else {
            grouped.set(entry.invoiceId, {
                quantityReceived: productQuantity,
                lastReceivedAt: entryMs,
            });
        }
    }

    const supplierCache = new Map<string, Supplier | null>();
    const history = await Promise.all(
        [...grouped.entries()].map(async ([invoiceId, aggregate]) => {
            const invoice = await invoicesRepo.getInvoiceById(invoiceId);
            if (!invoice) {
                return null;
            }

            let supplier = supplierCache.get(invoice.supplierId);
            if (supplier === undefined) {
                supplier = await suppliersRepo.getSupplierById(invoice.supplierId);
                supplierCache.set(invoice.supplierId, supplier);
            }
            if (!supplier) {
                throw notFound('Proveedor');
            }

            const fileUrl = invoice.storagePath
                ? await getFileUrl(invoice.storagePath)
                : undefined;

            return {
                id: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                invoiceDate: invoice.invoiceDate,
                totalAmount: invoice.totalAmount,
                hasInvoice: invoice.hasInvoice,
                ...(fileUrl ? { fileUrl } : {}),
                supplier: { id: supplier.id, name: supplier.name },
                quantityReceived: aggregate.quantityReceived,
                lastReceivedAt: Timestamp.fromMillis(aggregate.lastReceivedAt),
            };
        }),
    );

    return history
        .filter((item): item is ProductInvoiceHistoryItem => item !== null)
        .sort((a, b) => b.invoiceDate.toMillis() - a.invoiceDate.toMillis());
};

const attachStockAndCategory = async (
    products: Product[],
): Promise<Array<ProductWithCategory & { stock: number }>> => {
    const categoryIds = [...new Set(products.map((product) => product.categoryId))];
    const categories = await categoriesRepo.getCategoriesByIds(categoryIds);

    return Promise.all(
        products.map(async (product) => {
            const category = categories.get(product.categoryId);
            if (!category) {
                throw notFound('Categoría');
            }
            const stock = Math.max(
                0,
                product.totalStock ?? await batchesRepo.getTotalStock(product.id),
            );
            return {
                ...product,
                stock,
                category,
            };
        }),
    );
};

/**
 * Producto tal como lo guarda el SQLite local del POS. **Es exactamente lo que
 * persiste `electron/db/products.js`, ni un campo más**: el pull completo viaja
 * por la red de la farmacia y se guarda entero, así que mandar el documento de
 * Firestore tal cual (categoría embebida, costos por proveedor, timestamps de
 * auditoría) es peso que nadie lee.
 */
export interface SyncProduct {
    id: string;
    sku: string;
    barcode?: string;
    name: string;
    activeIngredient?: string;
    concentration?: string;
    categoryId: string;
    unit: string;
    salePrice: number;
    minStock: number;
    hasIva: boolean;
    hasIvaZero: boolean;
    hasIeps: boolean;
    iepsRate?: number;
    controlledGroup?: ControlledGroup;
    requiresPrescription: boolean;
    /** Venta por caja (SPEC 46); ausentes si el producto no se vende por caja. */
    boxQuantity?: number;
    boxPrice?: number;
    boxBarcode?: string;
    isActive: boolean;
    /** Existencia total; el local la usa como foto hasta el siguiente pull. */
    stock: number;
    /** Cursor del pull incremental (`updatedSince` de la siguiente corrida). */
    updatedAt: Timestamp;
    batches: SyncBatch[];
}

/** Lote reducido a lo que el local necesita para FEFO y caducidad. */
export interface SyncBatch {
    id: string;
    lotNumber: string;
    expiryDate: Timestamp;
    quantity: number;
}

const toSyncBatch = (batch: Batch): SyncBatch => ({
    id: batch.id,
    lotNumber: batch.lotNumber,
    expiryDate: batch.expiryDate,
    quantity: batch.quantity,
});

const toSyncProduct = (product: Product, batches: Batch[]): SyncProduct => {
    const sumFromBatches = batches.reduce((total, batch) => total + batch.quantity, 0);
    return {
        id: product.id,
        sku: product.sku,
        ...(product.barcode ? { barcode: product.barcode } : {}),
        name: product.name,
        ...(product.activeIngredient ? { activeIngredient: product.activeIngredient } : {}),
        ...(product.concentration ? { concentration: product.concentration } : {}),
        categoryId: product.categoryId,
        unit: product.unit,
        salePrice: product.salePrice,
        minStock: product.minStock,
        hasIva: product.hasIva,
        hasIvaZero: product.hasIvaZero,
        hasIeps: product.hasIeps,
        ...(product.iepsRate === undefined ? {} : { iepsRate: product.iepsRate }),
        ...(product.controlledGroup ? { controlledGroup: product.controlledGroup } : {}),
        requiresPrescription: Boolean(product.requiresPrescription),
        ...(product.boxQuantity && product.boxPrice
            ? { boxQuantity: product.boxQuantity, boxPrice: product.boxPrice }
            : {}),
        ...(product.boxBarcode ? { boxBarcode: product.boxBarcode } : {}),
        isActive: product.isActive,
        // `totalStock` es el denormalizado que mantienen ventas y entradas; si el
        // producto es anterior a la denormalización se suma de los lotes que ya
        // se leyeron, en vez de pagar una consulta extra por producto.
        stock: Math.max(0, product.totalStock ?? sumFromBatches),
        updatedAt: product.updatedAt,
        batches: batches.map(toSyncBatch),
    };
};

/**
 * Catálogo para el pull local-first del POS: una sola llamada trae todo (o todo
 * lo cambiado desde `updatedSince`) en vez de recorrer `listProducts` página por
 * página. Incluye inactivos a propósito — el catálogo local necesita reflejar
 * bajas, no solo altas.
 *
 * Costo: 1 consulta de productos + N/30 de lotes. No lee categorías (el local
 * solo guarda `categoryId`) ni cae a `getTotalStock` por producto, que eran
 * lecturas por producto en cada sync.
 */
/**
 * Respuesta del pull. `serverTime` (SPEC 56) es la hora del servidor tomada
 * **antes** de leer: lo que cambie durante la lectura cae después de ella, así
 * que la caja nunca se salta un cambio si la usa como cursor (menos su margen).
 * El `updatedAt` máximo recibido no sirve: una venta toma su hora antes de
 * confirmar y puede aparecer con una hora anterior a la de otro cambio ya leído.
 */
export interface ProductsSyncResult {
    items: SyncProduct[];
    serverTime: string;
}

const readProductsForSync = async (updatedSince?: string): Promise<ProductsSyncResult> => {
    const serverTime = new Date().toISOString();
    const products = await productsRepo.listProducts({
        activeOnly: false,
        updatedSince,
    });
    // El SQLite local necesita los lotes (caducidad, FEFO) para no pegarle a
    // `GET /inventory/batches` al agregar al carrito: sin red eso no existe.
    const batchesByProduct = await batchesRepo.listBatchesWithStockByProductIds(
        products.map((product) => product.id),
    );

    return {
        items: products.map((product) =>
            toSyncProduct(product, batchesByProduct.get(product.id) ?? []),
        ),
        serverTime,
    };
};

/**
 * La carga completa se lee una vez por instancia y después solo se le aplica el
 * delta. Un cliente que abre pantallas en ráfaga (o varias pestañas a la vez)
 * pedía el catálogo entero en cada una: 17–43 cargas completas al día, y los dos
 * días que pasaron de la cuota gratis de lecturas fueron los de más cargas.
 *
 * No es una caché con TTL de datos: cada request lee lo cambiado desde el último
 * corte y lo mezcla, así que ve sus propios cambios al instante. Cualquier cambio
 * de producto o stock sube `products.updatedAt`, que es lo que el delta consulta.
 * La recarga completa periódica acota cualquier desfase que el delta no vea.
 */
const SYNC_FULL_REFRESH_MS = 5 * 60_000;
/** Traslape del corte: absorbe el desfase de relojes entre instancias. Mezclar es idempotente. */
const SYNC_DELTA_OVERLAP_MS = 10_000;

interface SyncCatalogCache {
    byId: Map<string, SyncProduct>;
    cursorMs: number;
    fullAt: number;
}

let syncCache: SyncCatalogCache | null = null;
let syncInflight: Promise<ProductsSyncResult> | null = null;

export const clearProductsSyncCache = (): void => {
    syncCache = null;
    syncInflight = null;
};

const loadFullCatalogForSync = async (): Promise<ProductsSyncResult> => {
    // El corte se toma ANTES de leer: un cambio durante la lectura se vuelve a
    // traer en el siguiente delta en lugar de perderse.
    const startedAt = Date.now();
    const cache = syncCache;

    if (cache && startedAt - cache.fullAt < SYNC_FULL_REFRESH_MS) {
        const { items } = await readProductsForSync(
            new Date(cache.cursorMs - SYNC_DELTA_OVERLAP_MS).toISOString(),
        );
        for (const item of items) {
            cache.byId.set(item.id, item);
        }
        cache.cursorMs = startedAt;
    } else {
        const { items } = await readProductsForSync();
        syncCache = {
            byId: new Map(items.map((item) => [item.id, item])),
            cursorMs: startedAt,
            fullAt: startedAt,
        };
    }

    const items = [...syncCache!.byId.values()].sort((a, b) => a.name.localeCompare(b.name));
    // El corte de esta carga (tomado antes de leer) es lo más reciente que el
    // catálogo mezclado garantiza: quien se sumó a la lectura en curso recibe un
    // cursor anterior a su petición, nunca uno posterior.
    return { items, serverTime: new Date(startedAt).toISOString() };
};

export const listProductsForSync = async (filters: {
    updatedSince?: string;
}): Promise<ProductsSyncResult> => {
    if (filters.updatedSince) {
        return readProductsForSync(filters.updatedSince);
    }
    // Las cargas completas concurrentes comparten una sola lectura.
    if (!syncInflight) {
        syncInflight = loadFullCatalogForSync().finally(() => {
            syncInflight = null;
        });
    }
    return syncInflight;
};

/** Existencia fresca de un producto para la caja (SPEC 57). */
export interface ProductStockSnapshot {
    id: string;
    totalStock: number;
    updatedAt: Timestamp;
    /** Solo lotes con piezas, por caducidad ascendente (orden FEFO). */
    batches: SyncBatch[];
}

/**
 * `GET /products/:id/stock`: la caja la llama antes de negar una venta por stock
 * local insuficiente, para no rechazar mercancía que otra caja ya recibió y que
 * su copia aún no tiene. Cuesta 1 lectura del producto + 1 consulta de lotes
 * vendibles (`quantity > 0`, índice `productId + quantity`); nunca el catálogo.
 *
 * Los lotes y el total salen con la misma forma que en `/products/sync`, así la
 * caja los guarda con el mismo código que el pull.
 */
export const getProductStock = async (id: string): Promise<ProductStockSnapshot> => {
    const [product, batches] = await Promise.all([
        productsRepo.getProductById(id),
        batchesRepo.listBatchesByProduct(id, { onlyAvailable: true }),
    ]);
    if (!product) {
        throw notFound('Producto');
    }
    const sumFromBatches = batches.reduce((total, batch) => total + batch.quantity, 0);
    return {
        id: product.id,
        // Mismo criterio que el pull: el denormalizado manda; si el producto es
        // anterior a él, la suma de los lotes ya leídos.
        totalStock: Math.max(0, product.totalStock ?? sumFromBatches),
        updatedAt: product.updatedAt,
        batches: batches.map(toSyncBatch),
    };
};

export const listProducts = async (filters: {
    categoryId?: string;
    search?: string;
    /** SKU exacto (1 lectura). Con prioridad sobre `search`: nunca recorre la colección. */
    sku?: string;
    activeOnly?: boolean;
    page?: number;
    limit?: number;
    /** Cursor opaco de la página anterior (SPEC 08); solo aplica sin búsqueda. */
    after?: string;
    /** Solo productos con `updatedAt` posterior (sync incremental del catálogo local del POS). */
    updatedSince?: string;
}): Promise<{
    items: Array<ProductWithCategory & { stock: number }>;
    /** `serverTime` solo con `updatedSince` (SPEC 56): el cursor seguro del pull. */
    meta: ListMeta & { serverTime?: string };
}> => {
    // Antes de cualquier lectura, igual que en `/products/sync`.
    const serverTime = filters.updatedSince ? new Date().toISOString() : undefined;
    const { page, limit } = parsePagination(filters.page, filters.limit);
    const search = filters.search?.trim();

    if (filters.sku?.trim()) {
        const found = await productsRepo.findProductBySku(filters.sku);
        const visible = found && (filters.activeOnly === false || found.isActive) ? [found] : [];
        return {
            items: await attachStockAndCategory(visible),
            meta: buildListMeta(1, Math.max(visible.length, 1), visible.length),
        };
    }

    /**
     * Camino normal de la pantalla de catálogo: sin término de búsqueda,
     * Firestore resuelve orden y página. Antes se leía la colección completa
     * para devolver 20 productos.
     *
     * `updatedSince` (sync incremental del POS) no entra aquí: ese flujo quiere
     * todo lo cambiado, no una página, y su propio filtro ya acota la lectura.
     */
    if (!search && !filters.updatedSince) {
        const { items: pageItems, total, nextCursor } = await productsRepo.listProductsPage({
            categoryId: filters.categoryId,
            activeOnly: filters.activeOnly,
            page,
            limit,
            after: filters.after,
        });

        return {
            items: await attachStockAndCategory(pageItems),
            meta: buildListMeta(page, limit, total, nextCursor),
        };
    }

    let items: Product[];

    if (search) {
        const exact = await productsRepo.findProductBySkuOrBarcode(search);
        if (exact) {
            items = [exact];
        } else {
            // La búsqueda de texto corre sobre el catálogo compartido (una lectura
            // por instancia y minuto) y no sobre los primeros 500 documentos: ese
            // corte perdía coincidencias más allá del 500 y costaba 500 lecturas
            // por tecleo. Las altas y ediciones invalidan el snapshot.
            const catalog = await catalogSnapshot.listProducts({ activeOnly: filters.activeOnly });
            items = catalog.filter(
                (product) =>
                    (!filters.categoryId || product.categoryId === filters.categoryId) &&
                    matchesProductSearch(product, search),
            );
        }
    } else {
        items = await productsRepo.listProducts({
            categoryId: filters.categoryId,
            activeOnly: filters.activeOnly,
            updatedSince: filters.updatedSince,
        });
    }

    const { items: paginated, total } = paginate(items, page, limit);
    const withDetails = await attachStockAndCategory(paginated);

    return {
        items: withDetails,
        meta: {
            ...buildListMeta(page, limit, total),
            ...(serverTime ? { serverTime } : {}),
        },
    };
};

const ensureProductExists = async (id: string): Promise<void> => {
    const product = await productsRepo.getProductById(id);
    if (!product) {
        throw notFound('Producto');
    }
};

export const getProduct = async (id: string): Promise<ProductDetail> => {
    const product = await productsRepo.getProductById(id);
    if (!product) {
        throw notFound('Producto');
    }

    const [stockRaw, suppliers, category] = await Promise.all([
        product.totalStock !== undefined
            ? Promise.resolve(product.totalStock)
            : batchesRepo.getTotalStock(id),
        loadSuppliersSummary(product.suppliers ?? [], product.lastCostPriceBySupplier ?? {}),
        categoriesRepo.getCategoryById(product.categoryId),
    ]);

    if (!category) {
        throw notFound('Categoría');
    }

    const stock = Math.max(0, stockRaw);

    const { lastCostPriceBySupplier: _, ...productData } = product;
    return {
        ...productData,
        stock,
        suppliers,
        category,
    };
};

export const getProductPurchaseHistory = async (
    id: string,
    filters: { search?: string; page?: number; limit?: number },
): Promise<{ items: ProductPurchaseHistoryItem[]; meta: ListMeta }> => {
    await ensureProductExists(id);
    const { page, limit } = parsePagination(filters.page, filters.limit);
    let history = await loadPurchaseHistory(id);

    if (filters.search) {
        const term = filters.search.toLowerCase();
        history = history.filter(
            (item) =>
                item.supplier.name.toLowerCase().includes(term) ||
                (item.invoice?.invoiceNumber.toLowerCase().includes(term) ?? false) ||
                item.lotNumber.toLowerCase().includes(term) ||
                item.entryId.toLowerCase().includes(term) ||
                item.batchId.toLowerCase().includes(term),
        );
    }

    return buildListResult(history, page, limit);
};

export const getProductSalesHistory = async (
    id: string,
    filters: { search?: string; page?: number; limit?: number },
): Promise<{ items: ProductSaleHistoryItem[]; meta: ListMeta }> => {
    await ensureProductExists(id);
    const { page, limit } = parsePagination(filters.page, filters.limit);
    let history = await loadSalesHistory(id);

    if (filters.search) {
        const term = filters.search.toLowerCase();
        history = history.filter(
            (item) =>
                item.saleId.toLowerCase().includes(term) ||
                item.paymentMethod.toLowerCase().includes(term),
        );
    }

    return buildListResult(history, page, limit);
};

export const getProductInvoiceHistory = async (
    id: string,
    filters: { search?: string; page?: number; limit?: number },
): Promise<{ items: ProductInvoiceHistoryItem[]; meta: ListMeta }> => {
    await ensureProductExists(id);
    const { page, limit } = parsePagination(filters.page, filters.limit);
    let history = await loadInvoiceHistory(id);

    if (filters.search) {
        const term = filters.search.toLowerCase();
        history = history.filter(
            (item) =>
                item.invoiceNumber.toLowerCase().includes(term) ||
                item.supplier.name.toLowerCase().includes(term),
        );
    }

    return buildListResult(history, page, limit);
};

/** Campos de producto que se vigilan en la bitácora (precio, impuestos, control). */
const AUDITED_PRODUCT_FIELDS: Array<keyof Product> = [
    'name',
    'sku',
    'barcode',
    'salePrice',
    'minStock',
    'hasIva',
    'hasIvaZero',
    'hasIeps',
    'iepsRate',
    // `controlledGroup` va en su propia entrada (`product.controlled_group_changed`).
    'requiresPrescription',
    'isActive',
    'boxQuantity',
    'boxPrice',
    'boxBarcode',
    'preferredSupplierId',
];

/**
 * La caja quedó más cara que sus piezas tras un cambio de `salePrice`: el
 * precio ya se guardó (no se rechaza, ver `products.repository`) y aquí solo se
 * deja constancia para que alguien ajuste la caja. Mismo criterio que
 * `retirePromotionsBrokenByPrice`.
 */
const auditBoxPriceReview = async (
    before: Product | undefined,
    after: Product,
    actor?: AuditActor,
): Promise<void> => {
    if (!before || before.salePrice === after.salePrice || !boxPriceExceedsPieces(after)) {
        return;
    }
    await recordAudit({
        action: 'product.box_price_review',
        entity: 'product',
        entityId: after.id,
        summary: `La caja de ${after.name} (${formatBoxPrice(after)}) quedó más cara que ` +
            `${after.boxQuantity} piezas sueltas a ${after.salePrice.toFixed(2)}; revisa el ` +
            'precio de caja',
        userId: actor?.userId ?? 'system',
        roleSlug: actor?.roleSlug ?? null,
        metadata: {
            salePrice: after.salePrice,
            boxQuantity: after.boxQuantity,
            boxPrice: after.boxPrice,
        },
    });
};

const controlledGroupLabel = (group: ControlledGroup | null): string =>
    (group ? `grupo ${group}` : 'sin grupo');

/**
 * Cambio de grupo COFEPRIS (SPEC 64), en su propia entrada y siempre que el
 * valor cambie, **incluida la desclasificación** (`null`): quitarle el grupo a
 * un producto es dejar de exigir receta y libro de control, y la caja puede
 * hacerlo. `diffFields` no sirve aquí porque ignora los campos ausentes, y un
 * grupo quitado queda ausente en el documento.
 */
const auditControlledGroupChange = async (
    before: Product,
    after: Product,
    actor?: AuditActor,
): Promise<void> => {
    const previous = before.controlledGroup ?? null;
    const next = after.controlledGroup ?? null;
    if (previous === next) {
        return;
    }
    await recordAudit({
        action: 'product.controlled_group_changed',
        entity: 'product',
        entityId: after.id,
        summary: `Grupo controlado de ${after.name}: de ${controlledGroupLabel(previous)} a ` +
            controlledGroupLabel(next),
        userId: actor?.userId ?? 'system',
        roleSlug: actor?.roleSlug ?? null,
        changes: { controlledGroup: { before: previous, after: next } },
        metadata: { productName: after.name },
    });
};

const formatBoxPrice = (product: Product): string => (product.boxPrice === undefined
    ? 'sin caja'
    : `${product.boxPrice.toFixed(2)} (${product.boxQuantity} pzas)`);

const auditProductUpdate = async (
    before: Product,
    after: Product,
    actor?: AuditActor,
): Promise<void> => {
    const changes = diffFields(
        before as unknown as Record<string, unknown>,
        after as unknown as Record<string, unknown>,
        AUDITED_PRODUCT_FIELDS as unknown as string[],
    );
    if (!changes) {
        return;
    }

    // El precio de caja es precio: se audita igual que `salePrice` (SPEC 46).
    const priceChanged = Boolean(changes.salePrice);
    const boxPriceChanged = Boolean(changes.boxPrice || changes.boxQuantity);
    const summaries: string[] = [];
    if (priceChanged) {
        summaries.push(`Precio de ${after.name} de ${before.salePrice.toFixed(2)} a ` +
            `${after.salePrice.toFixed(2)}`);
    }
    if (boxPriceChanged) {
        summaries.push(`Precio de caja de ${after.name} de ${formatBoxPrice(before)} a ` +
            `${formatBoxPrice(after)}`);
    }
    await recordAudit({
        action: priceChanged || boxPriceChanged ? 'product.price_changed' : 'product.updated',
        entity: 'product',
        entityId: after.id,
        summary: summaries.length
            ? summaries.join('; ')
            : `Producto ${after.name} actualizado (${Object.keys(changes).join(', ')})`,
        userId: actor?.userId ?? 'system',
        roleSlug: actor?.roleSlug ?? null,
        changes,
    });
};

export const createProduct = async (input: {
    name: string;
    sku: string;
    barcode?: string;
    activeIngredient?: string;
    categoryId: string;
    unit: string;
    salePrice: number;
    minStock: number;
    hasIva: boolean;
    hasIvaZero: boolean;
    hasIeps: boolean;
    concentration?: string;
    controlledGroup?: ControlledGroup;
    iepsRate?: number;
    requiresPrescription?: boolean;
    boxQuantity?: number;
    boxPrice?: number;
    boxBarcode?: string;
    /** Actor para la bitácora; opcional para no romper llamadas internas. */
    actor?: AuditActor;
}): Promise<Product> => {
    const name = input.name.trim();
    const sku = input.sku.trim();
    const barcode = input.barcode?.trim();

    if (!name || !sku) {
        throw badRequest('Nombre y SKU son requeridos');
    }

    if (input.salePrice < 0 || input.minStock < 0) {
        throw badRequest('Precio y stock mínimo deben ser positivos');
    }

    const category = await categoriesRepo.getCategoryById(input.categoryId);
    if (!category || !category.isActive) {
        throw notFound('Categoría');
    }

    const created = await productsRepo.createProduct({
        name,
        sku,
        barcode,
        activeIngredient: input.activeIngredient?.trim(),
        categoryId: input.categoryId,
        unit: input.unit.trim(),
        salePrice: input.salePrice,
        minStock: input.minStock,
        totalStock: 0,
        hasIva: input.hasIva,
        hasIvaZero: input.hasIvaZero,
        hasIeps: input.hasIeps,
        concentration: input.concentration?.trim(),
        controlledGroup: input.controlledGroup,
        iepsRate: input.iepsRate,
        requiresPrescription: input.requiresPrescription ?? false,
        boxQuantity: input.boxQuantity,
        boxPrice: input.boxPrice,
        boxBarcode: input.boxBarcode?.trim() || undefined,
        isActive: true,
        suppliers: [],
    });

    await recordAudit({
        action: 'product.created',
        entity: 'product',
        entityId: created.id,
        summary: `Producto ${created.name} (${created.sku}) creado a ` +
            `${created.salePrice.toFixed(2)}` +
            (created.boxPrice === undefined ? '' : `, caja ${formatBoxPrice(created)}`),
        userId: input.actor?.userId ?? 'system',
        roleSlug: input.actor?.roleSlug ?? null,
    });

    catalogSnapshot.clearCatalogSnapshot();
    return created;
};

/**
 * Revisa, **sin escribir nada**, que cada alta se pueda crear: lo mismo que
 * `createProduct` rechazaría (nombre/SKU, precios, categoría, caja, unicidad
 * contra el catálogo) y además que no choquen entre sí.
 *
 * Existe para las entradas con productos en línea (SPEC 55): se corre antes de
 * dar de alta el primero, porque un rechazo después deja un producto huérfano y
 * cada reintento choca por SKU. No cierra la carrera con otra alta simultánea;
 * eso lo sigue haciendo la transacción de `createProduct`.
 */
export const assertProductsCreatable = async (
    inputs: Array<Omit<Parameters<typeof createProduct>[0], 'actor'>>,
): Promise<void> => {
    const seen = new Map<string, string>();
    const claim = (value: string | undefined, namespace: string, label: string): void => {
        if (!value) {
            return;
        }
        const key = `${namespace}:${value}`;
        if (seen.has(key)) {
            throw conflict(`Dos productos nuevos de la entrada tienen el mismo ${label}`);
        }
        seen.set(key, label);
    };

    const categoryIds = new Set<string>();
    for (const input of inputs) {
        const name = input.name.trim();
        const sku = input.sku.trim();
        const barcode = input.barcode?.trim() || undefined;
        const boxBarcode = input.boxBarcode?.trim() || undefined;
        if (!name || !sku) {
            throw badRequest('Nombre y SKU son requeridos');
        }
        if (input.salePrice < 0 || input.minStock < 0) {
            throw badRequest('Precio y stock mínimo deben ser positivos');
        }
        const boxProblem = boxConfigProblem({ ...input, boxBarcode });
        if (boxProblem) {
            throw badRequest(boxProblem);
        }
        // Los códigos de barras comparten espacio con el SKU de caja, igual que
        // en `assertNoDuplicate` del repositorio.
        claim(sku, 'sku', 'SKU');
        // Mismo nombre normalizado (SPEC 60), no el texto exacto.
        claim(productNameKey(name, input.concentration?.trim()), 'name', 'nombre');
        claim(barcode, 'code', 'código de barras');
        claim(boxBarcode, 'code', 'código de barras');
        categoryIds.add(input.categoryId);
    }

    for (const categoryId of categoryIds) {
        const category = await categoriesRepo.getCategoryById(categoryId);
        if (!category || !category.isActive) {
            throw notFound('Categoría');
        }
    }

    for (const input of inputs) {
        await productsRepo.assertUniqueOutsideTransaction({
            sku: input.sku.trim(),
            name: input.name.trim(),
            concentration: input.concentration?.trim(),
            barcode: input.barcode?.trim() || undefined,
            boxBarcode: input.boxBarcode?.trim() || undefined,
        });
    }
};

type CreateProductInput = {
    name: string;
    sku: string;
    barcode?: string;
    activeIngredient?: string;
    categoryId: string;
    unit: string;
    salePrice: number;
    minStock: number;
    hasIva: boolean;
    hasIvaZero: boolean;
    hasIeps: boolean;
    concentration?: string;
    requiresPrescription?: boolean;
    boxQuantity?: number;
    boxPrice?: number;
    boxBarcode?: string;
};

export const bulkCreateProducts = async (
    items: CreateProductInput[],
): Promise<BulkCreateProductsResult> => {
    const created: Product[] = [];
    const errors: BulkCreateProductsResult['errors'] = [];

    const seen: { name: Set<string>; sku: Set<string>; barcode: Set<string> } = {
        name: new Set(),
        sku: new Set(),
        barcode: new Set(),
    };

    for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const name = item.name.trim().toLowerCase();
        const sku = item.sku.trim().toLowerCase();
        const barcode = item.barcode?.trim().toLowerCase();
        // El código de caja comparte espacio con los de pieza (ver el repositorio).
        const boxBarcode = item.boxBarcode?.trim().toLowerCase();

        if (seen.name.has(name) || seen.sku.has(sku) ||
            (barcode && seen.barcode.has(barcode)) ||
            (boxBarcode && (seen.barcode.has(boxBarcode) || boxBarcode === barcode))) {
            errors.push({
                index,
                sku: item.sku,
                message: 'Duplicado en el archivo (nombre, SKU o código de barras repetido)',
            });
            continue;
        }

        try {
            const product = await createProduct(item);
            seen.name.add(name);
            seen.sku.add(sku);
            if (barcode) {
                seen.barcode.add(barcode);
            }
            if (boxBarcode) {
                seen.barcode.add(boxBarcode);
            }
            created.push(product);
        } catch (error) {
            errors.push({
                index,
                sku: item.sku,
                message: error instanceof Error ? error.message : 'No se pudo crear el producto',
            });
        }
    }

    catalogSnapshot.clearCatalogSnapshot();
    return { created, errors };
};

export const updateProduct = async (
    id: string,
    input: Partial<{
        name: string;
        sku: string;
        barcode: string;
        activeIngredient: string;
        categoryId: string;
        unit: string;
        salePrice: number;
        minStock: number;
        hasIva: boolean;
        hasIvaZero: boolean;
        hasIeps: boolean;
        concentration: string;
        /** `null` desclasifica el producto (SPEC 64). */
        controlledGroup: ControlledGroup | null;
        iepsRate: number;
        requiresPrescription: boolean;
        isActive: boolean;
        /** `null` quita la venta por caja (las ventas viejas conservan su `saleUnit`). */
        boxQuantity: number | null;
        boxPrice: number | null;
        boxBarcode: string | null;
        /** Proveedor por omisión del pedido sugerido (SPEC 75); `null` lo quita. */
        preferredSupplierId: string | null;
    }>,
    actor?: AuditActor,
    options: {
        /**
         * `updatedAt` de la copia con la que editó la caja (SPEC 56). Si el panel
         * cambió precio o estado después y el PATCH los toca, esos dos no se
         * escriben, el resto sí, y se responde 409 `CATALOG_CONFLICT`.
         */
        baseUpdatedAt?: string;
    } = {},
): Promise<Product> => {
    const existing = await productsRepo.getProductById(id);
    if (!existing) {
        throw notFound('Producto');
    }

    const hasIva = input.hasIva ?? existing.hasIva;
    const hasIvaZero = input.hasIvaZero ?? existing.hasIvaZero;
    if (hasIva && hasIvaZero) {
        throw badRequest('Un producto no puede tener IVA e IVA cero al mismo tiempo');
    }

    if (input.categoryId) {
        const category = await categoriesRepo.getCategoryById(input.categoryId);
        if (!category || !category.isActive) {
            throw notFound('Categoría');
        }
    }

    if (input.preferredSupplierId) {
        const supplier = await suppliersRepo.getSupplierById(input.preferredSupplierId);
        if (!supplier || !supplier.isActive) {
            throw notFound('Proveedor');
        }
    }

    const name = input.name?.trim();
    const sku = input.sku?.trim();
    const barcode = input.barcode?.trim();

    const result = await productsRepo.updateProductChecked(id, {
        name,
        sku,
        barcode,
        activeIngredient: input.activeIngredient?.trim(),
        categoryId: input.categoryId,
        unit: input.unit?.trim(),
        salePrice: input.salePrice,
        minStock: input.minStock,
        hasIva: input.hasIva,
        hasIvaZero: input.hasIvaZero,
        hasIeps: input.hasIeps,
        concentration: input.concentration?.trim(),
        controlledGroup: input.controlledGroup,
        iepsRate: input.iepsRate,
        requiresPrescription: input.requiresPrescription,
        isActive: input.isActive,
        boxQuantity: input.boxQuantity,
        boxPrice: input.boxPrice,
        boxBarcode: input.boxBarcode === null ? null : input.boxBarcode?.trim(),
        preferredSupplierId: input.preferredSupplierId,
    }, { baseUpdatedAt: options.baseUpdatedAt });
    const { product: updated, conflict: catalogConflict } = result;

    await auditProductUpdate(existing, updated, actor);
    await auditControlledGroupChange(existing, updated, actor);
    await auditBoxPriceReview(existing, updated, actor);
    if (updated.salePrice !== existing.salePrice) {
        await retirePromotionsBrokenByPrice(updated, actor);
    }
    catalogSnapshot.clearCatalogSnapshot();
    if (catalogConflict) {
        // Lo demás ya se guardó; la caja decide entre el valor del panel y el suyo
        // (reenviar sin `baseUpdatedAt` fuerza el suyo).
        throw new AppError(
            409,
            'CONFLICT',
            'El precio o el estado del producto cambió en el panel después de la ' +
                'última sincronización de la caja',
            {
                syncCode: 'CATALOG_CONFLICT',
                details: { current: catalogConflict.current },
            },
        );
    }
    return updated;
};

export const updateProductPrices = async (
    items: Array<{ productId: string; salePrice: number }>,
    actor?: AuditActor,
): Promise<Product[]> => {
    const uniqueIds = [...new Set(items.map((item) => item.productId))];
    if (uniqueIds.length !== items.length) {
        throw badRequest('No se permiten productos duplicados');
    }

    const products = await Promise.all(
        uniqueIds.map((productId) => productsRepo.getProductById(productId)),
    );

    for (let index = 0; index < uniqueIds.length; index++) {
        if (!products[index]) {
            throw notFound(`Producto ${uniqueIds[index]}`);
        }
    }

    const existingById = new Map(
        (products as Product[]).map((product) => [product.id, product]),
    );

    const updated = await Promise.all(
        items.map((item) =>
            productsRepo.updateProduct(item.productId, { salePrice: item.salePrice })),
    );

    // Cambio masivo de precios: una bitácora por producto que realmente cambió.
    await Promise.all(updated.map((product) => {
        const before = existingById.get(product.id);
        if (!before || before.salePrice === product.salePrice) {
            return Promise.resolve();
        }
        return recordAudit({
            action: 'product.price_changed',
            entity: 'product',
            entityId: product.id,
            summary: `Precio de ${product.name} de ${before.salePrice.toFixed(2)} a ` +
                `${product.salePrice.toFixed(2)} (actualización masiva)`,
            userId: actor?.userId ?? 'system',
            roleSlug: actor?.roleSlug ?? null,
            changes: { salePrice: { before: before.salePrice, after: product.salePrice } },
        });
    }));
    for (const product of updated) {
        await auditBoxPriceReview(existingById.get(product.id), product, actor);
        if (existingById.get(product.id)?.salePrice !== product.salePrice) {
            await retirePromotionsBrokenByPrice(product, actor);
        }
    }

    catalogSnapshot.clearCatalogSnapshot();
    return updated;
};

export const deleteProduct = async (id: string, actor?: AuditActor): Promise<Product> => {
    const existing = await productsRepo.getProductById(id);
    if (!existing) {
        throw notFound('Producto');
    }

    const updated = await productsRepo.updateProduct(id, { isActive: false });
    await recordAudit({
        action: 'product.deactivated',
        entity: 'product',
        entityId: id,
        summary: `Producto ${existing.name} (${existing.sku}) dado de baja`,
        userId: actor?.userId ?? 'system',
        roleSlug: actor?.roleSlug ?? null,
    });
    catalogSnapshot.clearCatalogSnapshot();
    return updated;
};
