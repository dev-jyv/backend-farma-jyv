import { PaymentMethod, Sale, isSaleProductItem, saleBusinessAt } from '../types';
import { Timestamp } from 'firebase-admin/firestore';
import { db, now, toTimestamp } from '../utils/firestore';
import { PaginatedResult, paginateQuery } from '../utils/firestore-pagination';

const collection = () => db().collection('sales');

const DEFAULT_LIST_DAYS = 30;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Margen de la consulta por fecha de negocio (SPEC 51). Una venta offline se
 * registra como mucho 7 días después de cobrada (un `soldAt` más viejo no se
 * cree), así que basta extender el fin del rango de `createdAt` una semana. El
 * inicio se adelanta 10 min: un `soldAt` puede ir hasta 10 min por delante del
 * servidor (`SOLD_AT_MAX_CLOCK_AHEAD_MS`) y seguir siendo confiable.
 */
export const BUSINESS_DATE_LATE_MARGIN_MS = 7 * MS_PER_DAY;
export const BUSINESS_DATE_EARLY_MARGIN_MS = 10 * 60 * 1000;

/**
 * ¿La venta cae en `[from, to]` por su fecha de negocio? `to` es inclusivo,
 * igual que el rango de `createdAt` de `buildSalesQuery`.
 */
const inBusinessRange = (sale: Sale, fromMs: number, toMs: number | null): boolean => {
    const at = saleBusinessAt(sale).toMillis();
    return at >= fromMs && (toMs === null || at <= toMs);
};

const mapSale = (id: string, data: FirebaseFirestore.DocumentData): Sale => {
    const total = data.total as number;
    const cashAmount = (data.cashAmount as number | null | undefined) ?? null;
    return {
        id,
        folio: data.folio as string,
        productIds: data.productIds as string[] | undefined,
        items: data.items as Sale['items'],
        subtotal: data.subtotal as number,
        discountTotal: data.discountTotal as number,
        total,
        // Ausentes en ventas anteriores al desglose de impuestos / devoluciones.
        taxSummary: (data.taxSummary as Sale['taxSummary']) ?? null,
        refundedTotal: (data.refundedTotal as number | undefined) ?? 0,
        costTotal: (data.costTotal as number | null | undefined) ?? null,
        // Solo en ventas con promoción: se copian tal cual y, si faltan, no se
        // inventan ceros (los reportes ya tratan la ausencia como 0).
        ...(data.promotionDiscountTotal === undefined
            ? {}
            : { promotionDiscountTotal: data.promotionDiscountTotal as number }),
        ...(data.promotionIds === undefined
            ? {}
            : { promotionIds: data.promotionIds as string[] }),
        ...(data.promotionReview === true ? { promotionReview: true as const } : {}),
        // Cupón (SPEC 47): mismo criterio, solo si la venta lo trae.
        ...(data.coupon ? { coupon: data.coupon as Sale['coupon'] } : {}),
        ...(data.couponDiscountTotal === undefined
            ? {}
            : { couponDiscountTotal: data.couponDiscountTotal as number }),
        ...(data.couponReview ? { couponReview: data.couponReview as Sale['couponReview'] } : {}),
        // Marcas de revisión de la venta offline (SPEC 52): solo si la venta las trae.
        ...(data.stockReview ? { stockReview: data.stockReview as Sale['stockReview'] } : {}),
        ...(data.catalogReview
            ? { catalogReview: data.catalogReview as Sale['catalogReview'] }
            : {}),
        ...(data.lateSync === true ? { lateSync: true as const } : {}),
        paymentMethod: data.paymentMethod as Sale['paymentMethod'],
        amountReceived: (data.amountReceived as number | null) ?? null,
        change: (data.change as number | null) ?? null,
        cashAmount,
        cardAmount: (data.cardAmount as number | null | undefined) ?? null,
        cardPaymentReference: (data.cardPaymentReference as string | null) ?? null,
        pointPayment: (data.pointPayment as Sale['pointPayment']) ?? null,
        cashSessionId: (data.cashSessionId as string | null) ?? null,
        cashierId: data.cashierId as string,
        // Autor original (SPEC 54): solo si la venta los trae.
        ...(typeof data.syncedBy === 'string' ? { syncedBy: data.syncedBy } : {}),
        ...(typeof data.discountAuthorizedBy === 'string'
            ? { discountAuthorizedBy: data.discountAuthorizedBy }
            : {}),
        customerId: (data.customerId as string | null) ?? null,
        customerName: (data.customerName as string | null) ?? null,
        prescription: (data.prescription as Sale['prescription']) ?? null,
        prescriptionRetained: Boolean(data.prescriptionRetained),
        prescriptionCommission:
            (data.prescriptionCommission as Sale['prescriptionCommission']) ?? null,
        controlledGroups: (data.controlledGroups as Sale['controlledGroups']) ?? [],
        // Partición farmacia/servicios con **defaults de compatibilidad**, los
        // mismos que usa `listSalesForSession` para el corte: una venta anterior
        // a los servicios no trae estos campos y se lee como 100 % farmacia.
        // Sin esto los reportes verían `undefined` y una venta histórica
        // desaparecería del desglose por rama.
        hasServices: (data.hasServices as boolean | undefined) ?? false,
        serviceIds: (data.serviceIds as string[] | undefined) ?? [],
        providerIds: (data.providerIds as string[] | undefined) ?? [],
        commissionTotal: (data.commissionTotal as number | undefined) ?? 0,
        commissionByProvider:
            (data.commissionByProvider as Record<string, number> | undefined) ?? {},
        pharmacyTotal: (data.pharmacyTotal as number | undefined) ?? total,
        servicesTotal: (data.servicesTotal as number | undefined) ?? 0,
        pharmacyCashAmount: (data.pharmacyCashAmount as number | undefined) ??
            (cashAmount ??
                ((data.amountReceived as number | null ?? 0) -
                    (data.change as number | null ?? 0))),
        servicesCashAmount: (data.servicesCashAmount as number | undefined) ?? 0,
        billing: (data.billing as Sale['billing']) ?? null,
        invoiceStatus: (data.invoiceStatus as Sale['invoiceStatus']) ?? null,
        voidedAt: (data.voidedAt as Sale['voidedAt']) ?? null,
        voidedBy: (data.voidedBy as string | null) ?? null,
        // Motivo de la anulación (SPEC 62): solo si la venta lo trae.
        ...(typeof data.voidReason === 'string' ? { voidReason: data.voidReason } : {}),
        createdAt: data.createdAt as Sale['createdAt'],
        // Fecha de negocio (SPEC 51). Las ventas anteriores no la traen: su
        // fecha de negocio es la de recepción y nunca tuvieron `soldAt` creído.
        businessAt: (data.businessAt as Sale['businessAt']) ??
            (data.createdAt as Sale['createdAt']),
        soldAt: (data.soldAt as Sale['soldAt']) ?? null,
        soldAtTrusted: data.soldAtTrusted === true,
        // Desfase del reloj de la caja (SPEC 65): solo si la venta lo trae.
        ...(typeof data.clockSkewMs === 'number' ? { clockSkewMs: data.clockSkewMs } : {}),
    };
};

export const createSale = async (
    data: Omit<Sale, 'id' | 'createdAt'>,
): Promise<Sale> => {
    const timestamp = now();
    const payload = {
        ...data,
        createdAt: timestamp,
    };
    const ref = await collection().add(payload);
    return { id: ref.id, ...payload };
};

export const getSaleById = async (id: string): Promise<Sale | null> => {
    const doc = await collection().doc(id).get();
    if (!doc.exists) {
        return null;
    }
    return mapSale(doc.id, doc.data()!);
};

/**
 * Refresca la foto del cobro Point de una venta ya registrada (cambios que
 * ocurren del lado de Mercado Pago: reembolso, contracargo, cancelación).
 */
export const updateSalePointPayment = async (
    saleId: string,
    pointPayment: Sale['pointPayment'],
): Promise<void> => {
    await collection().doc(saleId).update({ pointPayment });
};

/**
 * Venta ligada a una order de Mercado Pago. Con `limit(1)` bastaba que la primera
 * coincidencia fuera una venta anulada para ocultar otra venta viva sobre la misma
 * order: se leen unas cuantas y se prefiere la que no está anulada.
 */
const MAX_SALES_PER_ORDER = 10;

const pickLiveSale = (docs: FirebaseFirestore.QueryDocumentSnapshot[]): Sale | null => {
    if (docs.length === 0) {
        return null;
    }
    const live = docs.find((doc) => !doc.data().voidedAt) ?? docs[0];
    return mapSale(live.id, live.data());
};

export const findSaleByPointOrderId = async (orderId: string): Promise<Sale | null> => {
    const byNested = await collection()
        .where('pointPayment.orderId', '==', orderId)
        .limit(MAX_SALES_PER_ORDER)
        .get();
    const nested = pickLiveSale(byNested.docs);
    if (nested && !nested.voidedAt) {
        return nested;
    }

    const byReference = await collection()
        .where('cardPaymentReference', '==', orderId)
        .limit(MAX_SALES_PER_ORDER)
        .get();
    const reference = pickLiveSale(byReference.docs);
    if (reference && !reference.voidedAt) {
        return reference;
    }
    return nested ?? reference;
};

/**
 * Ventas del periodo en las que un doctor tiene comisión, por la consulta
 * indexada `providerIds array-contains` + rango de `createdAt`
 * (índice `[providerIds CONTAINS, createdAt ASC]`).
 *
 * Las anuladas se descartan **en memoria**, igual que hace el corte: agregar
 * `voidedAt` a la consulta obligaría a un índice más por cada combinación, y el
 * volumen de anuladas de un periodo es despreciable.
 */
export const listSalesByProvider = async (filters: {
    providerId: string;
    from?: string;
    to?: string;
    includeVoided?: boolean;
    /** Periodo por fecha de negocio (SPEC 51), ver `listSales`. */
    byBusinessDate?: boolean;
}): Promise<Sale[]> => {
    const from = filters.from ??
        new Date(Date.now() - DEFAULT_LIST_DAYS * MS_PER_DAY).toISOString();
    const range = queryRange(from, filters.to, filters.byBusinessDate);

    let query: FirebaseFirestore.Query = collection()
        .where('providerIds', 'array-contains', filters.providerId)
        .where('createdAt', '>=', range.from);

    if (range.to) {
        query = query.where('createdAt', '<=', range.to);
    }

    const snapshot = await query.get();
    let sales = snapshot.docs.map((doc) => mapSale(doc.id, doc.data()));
    if (filters.byBusinessDate) {
        sales = sales.filter((sale) =>
            inBusinessRange(sale, range.businessFromMs, range.businessToMs));
    }
    return filters.includeVoided ? sales : sales.filter((sale) => sale.voidedAt === null);
};

/**
 * Ventas que cobró un usuario (`cashierId`, SPEC 71), por la consulta indexada
 * `cashierId ==` + rango de `createdAt` (índice `[cashierId ASC, createdAt ASC]`).
 * Misma forma que `listSalesByProvider`: periodo por fecha de negocio y
 * anuladas descartadas en memoria salvo `includeVoided`.
 */
export const listSalesByCashier = async (filters: {
    cashierId: string;
    from: string;
    to?: string;
    includeVoided?: boolean;
    byBusinessDate?: boolean;
}): Promise<Sale[]> => {
    const range = queryRange(filters.from, filters.to, filters.byBusinessDate);
    let query: FirebaseFirestore.Query = collection()
        .where('cashierId', '==', filters.cashierId)
        .where('createdAt', '>=', range.from);
    if (range.to) {
        query = query.where('createdAt', '<=', range.to);
    }
    const snapshot = await query.get();
    let sales = snapshot.docs.map((doc) => mapSale(doc.id, doc.data()));
    if (filters.byBusinessDate) {
        sales = sales.filter((sale) =>
            inBusinessRange(sale, range.businessFromMs, range.businessToMs));
    }
    return filters.includeVoided ? sales : sales.filter((sale) => sale.voidedAt === null);
};

/** Varias ventas por id en un solo `getAll`; las que no existen se omiten. */
export const getSalesByIds = async (ids: string[]): Promise<Sale[]> => {
    if (ids.length === 0) {
        return [];
    }
    const docs = await db().getAll(...ids.map((id) => collection().doc(id)));
    return docs.filter((doc) => doc.exists).map((doc) => mapSale(doc.id, doc.data()!));
};

/**
 * Rango de `createdAt` que se consulta. Con `byBusinessDate` se ensancha con los
 * márgenes de arriba y el periodo exacto se decide en memoria con `businessAt`.
 */
const queryRange = (
    from: string,
    to: string | undefined,
    byBusinessDate: boolean | undefined,
): {
    from: FirebaseFirestore.Timestamp;
    to: FirebaseFirestore.Timestamp | null;
    businessFromMs: number;
    businessToMs: number | null;
} => {
    const fromTs = toTimestamp(from);
    const toTs = to ? toTimestamp(to) : null;
    if (!byBusinessDate) {
        return {
            from: fromTs,
            to: toTs,
            businessFromMs: fromTs.toMillis(),
            businessToMs: toTs?.toMillis() ?? null,
        };
    }
    return {
        from: Timestamp.fromMillis(fromTs.toMillis() - BUSINESS_DATE_EARLY_MARGIN_MS),
        to: toTs ? Timestamp.fromMillis(toTs.toMillis() + BUSINESS_DATE_LATE_MARGIN_MS) : null,
        businessFromMs: fromTs.toMillis(),
        businessToMs: toTs?.toMillis() ?? null,
    };
};

/**
 * Ventas que aplicaron la promoción, anuladas incluidas (quien agrega decide).
 * `array-contains` sobre un solo campo lo resuelve el índice automático; no se
 * acota por fecha a propósito: una venta offline cobrada en vigencia puede
 * registrarse días después de la baja y sigue siendo venta de la promo.
 */
export const listSalesByPromotion = async (promotionId: string): Promise<Sale[]> => {
    const snapshot = await collection().where('promotionIds', 'array-contains', promotionId).get();
    return snapshot.docs.map((doc) => mapSale(doc.id, doc.data()));
};

/** Tope de valores de `array-contains-any` en Firestore. */
const ARRAY_CONTAINS_ANY_LIMIT = 30;

/**
 * Ventas en `[from, to)` que llevan alguno de los productos, anuladas
 * incluidas. `array-contains-any` admite 30 valores, así que se consulta por
 * bloques y se deduplica (una venta con productos de dos bloques sale dos
 * veces). Índice `[productIds CONTAINS, createdAt ASC]`.
 */
export const listSalesByProductsBetween = async (
    productIds: string[],
    from: FirebaseFirestore.Timestamp,
    to: FirebaseFirestore.Timestamp,
): Promise<Sale[]> => {
    const unique = [...new Set(productIds)];
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += ARRAY_CONTAINS_ANY_LIMIT) {
        chunks.push(unique.slice(i, i + ARRAY_CONTAINS_ANY_LIMIT));
    }
    const snapshots = await Promise.all(chunks.map((chunk) => collection()
        .where('productIds', 'array-contains-any', chunk)
        .where('createdAt', '>=', from)
        .where('createdAt', '<', to)
        .get()));
    const byId = new Map<string, Sale>();
    for (const snapshot of snapshots) {
        for (const doc of snapshot.docs) {
            if (!byId.has(doc.id)) {
                byId.set(doc.id, mapSale(doc.id, doc.data()));
            }
        }
    }
    return [...byId.values()];
};

/**
 * Ventas en `[from, to)` que cobraron el servicio, anuladas incluidas (quien
 * agrega decide). Índice `[serviceIds CONTAINS, createdAt ASC]`.
 */
export const listSalesByServiceBetween = async (
    serviceId: string,
    from: FirebaseFirestore.Timestamp,
    to: FirebaseFirestore.Timestamp,
): Promise<Sale[]> => {
    const snapshot = await collection()
        .where('serviceIds', 'array-contains', serviceId)
        .where('createdAt', '>=', from)
        .where('createdAt', '<', to)
        .get();
    return snapshot.docs.map((doc) => mapSale(doc.id, doc.data()));
};

/** Solo fecha e importe de las ventas no anuladas: para series largas sin leer partidas. */
export const listSaleTotalsBetween = async (
    from: Date,
    to: Date,
): Promise<Array<{ createdAt: Date; total: number }>> => {
    const snapshot = await collection()
        .where('createdAt', '>=', from)
        .where('createdAt', '<', to)
        .select('createdAt', 'total', 'voidedAt')
        .get();
    return snapshot.docs
        .map((doc) => doc.data())
        .filter((data) => !data.voidedAt)
        .map((data) => ({ createdAt: data.createdAt.toDate(), total: Number(data.total ?? 0) }));
};

/** Filtros comunes a `listSales` y `listSalesPage`. */
const buildSalesQuery = (filters: {
    productId?: string;
    from?: string;
    to?: string;
    cashSessionId?: string;
    /** Ensancha el rango de `createdAt` para filtrar después por fecha de negocio. */
    byBusinessDate?: boolean;
    /**
     * Filtros que se resuelven en la consulta (SPEC 19). Solo los aplica quien
     * llama sin `cashSessionId` ni `productId`, que son los que tienen índice
     * con `voidedAt`; ver `serverSideFilters`.
     */
    excludeVoided?: boolean;
    paymentMethod?: PaymentMethod;
    promotionReview?: boolean;
}): FirebaseFirestore.Query => {
    let query: FirebaseFirestore.Query = collection();

    // Igualdades primero, luego el rango de `createdAt` y el orden: es el orden de
    // campos de los índices `[voidedAt, paymentMethod, promotionReview, createdAt]`.
    if (filters.excludeVoided) {
        // Todas las ventas llevan `voidedAt` (`null` mientras están vigentes).
        query = query.where('voidedAt', '==', null);
    }
    if (filters.paymentMethod) {
        query = query.where('paymentMethod', '==', filters.paymentMethod);
    }
    if (filters.promotionReview) {
        // Solo se guarda cuando es `true`: ausente significa "no requiere revisión".
        query = query.where('promotionReview', '==', true);
    }

    if (filters.cashSessionId) {
        query = query.where('cashSessionId', '==', filters.cashSessionId);
    } else {
        const from = filters.from ??
            new Date(Date.now() - DEFAULT_LIST_DAYS * MS_PER_DAY).toISOString();
        const range = queryRange(from, filters.to, filters.byBusinessDate);
        query = query.where('createdAt', '>=', range.from);

        if (range.to) {
            query = query.where('createdAt', '<=', range.to);
        }
    }

    // Índice `[productIds CONTAINS, createdAt]`: lee solo las ventas del producto
    // en la ventana, no todas las de los últimos días.
    if (filters.productId && !filters.cashSessionId) {
        query = query.where('productIds', 'array-contains', filters.productId);
    }

    return query.orderBy('createdAt', 'desc');
};

/**
 * ¿Los filtros de la lista corren en la consulta o en memoria? (SPEC 19)
 *
 * En la consulta cuando no hay `cashSessionId` ni `productId` (sus consultas ya
 * tienen su propio índice y agregar `voidedAt` pediría otro por combinación) y
 * mientras no se pidan anuladas: los índices de `sales` con `paymentMethod` o
 * `promotionReview` llevan `voidedAt` por delante. Con `includeVoided` o con
 * turno/producto, `paymentMethod` y `promotionReview` se aplican en memoria.
 */
export const serverSideFilters = (filters: {
    productId?: string;
    cashSessionId?: string;
    includeVoided?: boolean;
    paymentMethod?: PaymentMethod;
    promotionReview?: boolean;
}): { excludeVoided?: boolean; paymentMethod?: PaymentMethod; promotionReview?: boolean } => {
    const independent = !filters.cashSessionId && !filters.productId;
    if (!independent) {
        return {};
    }
    if (filters.includeVoided) {
        // Sin `voidedAt` en la consulta no hay índice para los otros dos filtros.
        return {};
    }
    return {
        excludeVoided: true,
        ...(filters.paymentMethod ? { paymentMethod: filters.paymentMethod } : {}),
        ...(filters.promotionReview ? { promotionReview: true } : {}),
    };
};

/**
 * Página de ventas por cursor (SPEC 08): lee ~`limit` documentos sin importar la
 * profundidad. Sin turno ni producto y sin `includeVoided`, las anuladas y los
 * filtros de forma de pago y revisión corren en la consulta (SPEC 19, ver
 * `serverSideFilters`), así que `total` es exacto. En los demás casos las
 * anuladas se descartan en memoria y `total` cuenta la ventana completa.
 * Ventana por defecto: `DEFAULT_LIST_DAYS`, igual que `listSales`.
 */
export const listSalesPage = async (filters: {
    productId?: string;
    from?: string;
    to?: string;
    cashSessionId?: string;
    includeVoided?: boolean;
    paymentMethod?: PaymentMethod;
    promotionReview?: boolean;
    page: number;
    limit: number;
    after?: string;
}): Promise<PaginatedResult<Sale>> => {
    const serverSide = serverSideFilters(filters);
    const query = buildSalesQuery({ ...filters, ...serverSide });
    const countCacheKey = [
        'sales',
        filters.cashSessionId ?? '',
        // Sin `from` la ventana por defecto se mueve con el reloj: no es parte de la clave.
        filters.from ?? 'default',
        filters.to ?? '',
        filters.productId ?? '',
        serverSide.excludeVoided ? 'vigentes' : 'todas',
        serverSide.paymentMethod ?? '',
        serverSide.promotionReview ? 'revision' : '',
    ].join(':');

    return paginateQuery(
        query,
        (doc) => mapSale(doc.id, doc.data()),
        filters.page,
        filters.limit,
        {
            after: filters.after,
            order: [{ field: 'createdAt', direction: 'desc' }],
            countCacheKey,
            keep: (sale) =>
                (filters.includeVoided || sale.voidedAt === null) &&
                (!filters.productId ||
                    !!sale.productIds?.includes(filters.productId) ||
                    sale.items.some(
                        (item) => isSaleProductItem(item) && item.productId === filters.productId,
                    )),
        },
    );
};

export const listSales = async (filters: {
    productId?: string;
    from?: string;
    to?: string;
    cashSessionId?: string;
    includeVoided?: boolean;
    /**
     * Acota la lectura de Firestore a los `maxDocs` documentos más recientes
     * (ordenados por `createdAt desc`) en vez de traer toda la ventana de
     * fechas. Solo es seguro pasarlo cuando ningún filtro posterior en
     * memoria (búsqueda de texto) necesita ver el rango completo para no
     * perder coincidencias fuera del recorte.
     */
    maxDocs?: number;
    /**
     * Periodo por **fecha de negocio** (SPEC 51): la consulta sigue sobre
     * `createdAt` con el margen de una semana y el periodo exacto se decide en
     * memoria con `businessAt` (o `createdAt` en ventas anteriores). Para los
     * reportes de periodo; no aplica con `cashSessionId`, que no filtra fechas.
     */
    byBusinessDate?: boolean;
}): Promise<{ items: Sale[]; total: number }> => {
    const byBusinessDate = Boolean(filters.byBusinessDate) && !filters.cashSessionId;
    // Un solo "ahora" para la ventana por defecto: la consulta y el filtro en
    // memoria tienen que ver el mismo inicio.
    const from = filters.from ??
        new Date(Date.now() - DEFAULT_LIST_DAYS * MS_PER_DAY).toISOString();
    let query = buildSalesQuery({ ...filters, from, byBusinessDate });

    if (filters.maxDocs !== undefined) {
        query = query.limit(filters.maxDocs);
    }

    const snapshot = await query.get();
    let sales = snapshot.docs.map((doc) => mapSale(doc.id, doc.data()));

    if (!filters.includeVoided) {
        sales = sales.filter((sale) => sale.voidedAt === null);
    }

    if (byBusinessDate) {
        const range = queryRange(from, filters.to, true);
        sales = sales.filter((sale) =>
            inBusinessRange(sale, range.businessFromMs, range.businessToMs));
    }

    if (filters.productId) {
        sales = sales.filter((sale) =>
            sale.productIds?.includes(filters.productId!) ||
            sale.items.some(
                (item) => isSaleProductItem(item) && item.productId === filters.productId,
            ),
        );
    }

    return { items: sales, total: sales.length };
};
