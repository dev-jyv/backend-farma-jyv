import { z } from 'zod';
import {
    cursorField,
    money,
    paginationFields,
    parseableDate,
    phoneMx,
    positiveMoney,
    qty,
    rfc,
    signedMoney,
    usoCfdiSchema,
} from './common';
import { withMaxSpan } from '../utils/report-range';
import { couponCodeSchema } from './coupons';
import { posDeviceIdSchema } from './pos-health';

const nullable = <T extends z.ZodTypeAny>(schema: T) =>
    schema.nullish().transform((value): z.infer<T> | undefined => value ?? undefined);

export const salePrescriptionSchema = z.object({
    doctorName: z.string().trim().min(1).max(120),
    /** Cédula profesional mexicana: 6 a 8 dígitos. */
    doctorLicense: z
        .string()
        .trim()
        .regex(/^\d{6,8}$/, 'La cédula profesional debe tener de 6 a 8 dígitos'),
    folio: z.string().trim().min(1).max(40).optional(),
    providerId: z.string().trim().min(1).max(128).optional(),
    complete: z.boolean().optional(),
});

export const saleBillingSchema = z.object({
    rfc,
    name: z.string().trim().min(1).max(150),
    usoCfdi: usoCfdiSchema.optional(),
    email: z.string().trim().email().optional(),
});

/**
 * Llave de idempotencia de venta: la genera el cliente (uuid v4 o similar) y la
 * reenvía sin cambios en cada retry del mismo cobro. Ver `idempotencyKey` en
 * `sales.service.ts`.
 */
export const idempotencyKeySchema = z.string()
    .trim()
    .min(8)
    .max(64)
    .regex(/^[A-Za-z0-9_:-]+$/, 'La llave de idempotencia solo admite [A-Za-z0-9_:-]');

/**
 * Motivo con el que se registra la anulación de un POS anterior a SPEC 62, que no
 * manda `reason`. El POS nuevo usa el mismo texto para sus anulaciones locales
 * hechas antes del motivo obligatorio, así el reporte no distingue los caminos.
 */
export const LEGACY_VOID_REASON = 'Sin motivo (POS anterior)';

const VOID_REASON_MESSAGE = 'El motivo de la anulación debe tener de 5 a 300 caracteres';

/**
 * Cuerpo de la anulación. `reason` es obligatorio desde SPEC 62 (5 a 300
 * caracteres). Durante la transición, un cuerpo **sin la clave** `reason` (POS
 * anterior: cuerpo vacío en línea o solo `voidedAt`/`voidedBy` al cerrar una
 * anulación sin red) recibe `LEGACY_VOID_REASON`; una clave presente pero vacía,
 * corta o `null` es un payload nuevo sin motivo y responde 400.
 *
 * `voidedAt`/`voidedBy` solo los manda el POS cuando cierra una anulación que
 * ocurrió sin red: el instante y el cajero reales son los de entonces, no los
 * del momento en que se logró sincronizar.
 */
export const voidSaleSchema = z.preprocess(
    (value) => value ?? {},
    z.object({
        reason: z.string({ invalid_type_error: VOID_REASON_MESSAGE })
            .trim()
            .min(5, VOID_REASON_MESSAGE)
            .max(300, VOID_REASON_MESSAGE)
            .optional(),
        voidedAt: parseableDate.optional(),
        /**
         * Uid del cajero que anuló en la caja. Se guarda como autor de la
         * anulación, pero **no** sustituye la identidad de la petición: la
         * bitácora de auditoría sigue registrando al usuario del token.
         */
        voidedBy: z.string().min(1).max(128).optional(),
    }).transform((data) => ({
        ...data,
        reason: data.reason ?? LEGACY_VOID_REASON,
        /** `true` si el motivo lo puso el servidor (POS anterior sin `reason`). */
        reasonDefaulted: data.reason === undefined,
    })),
);

/**
 * Venta cobrada en caja que el backend no pudo registrar (stock, producto,
 * turno). La manda el POS para que el movimiento no se pierda; se guarda en
 * `unreconciledSales`, no en `sales`.
 */
export const createUnreconciledSaleSchema = z.object({
    /**
     * Id de la venta en el SQLite de la caja: liga las dos bases y evita
     * duplicados. Forma parte del id del documento (`<caja>:<localId>`), así que
     * solo admite caracteres seguros: un `/` lo volvería una subcolección (500).
     */
    localId: z.string().regex(
        /^[A-Za-z0-9_-]{1,128}$/,
        'localId solo admite letras, números, "_" y "-" (máximo 128)',
    ),
    /**
     * Caja que la cobró (`posDiagnostics/{deviceId}`). Opcional para POS viejos:
     * sin ella el id del documento se arma con el cajero (SPEC 53).
     */
    deviceId: posDeviceIdSchema.optional(),
    localFolio: z.string().max(80).optional(),
    reason: z.string().trim().min(1).max(500),
    total: money,
    occurredAt: parseableDate.optional(),
    cashSessionId: z.string().min(1).optional(),
    /** `CreateSalePayload` tal como se intentó registrar; se guarda íntegro. */
    payload: z.record(z.string(), z.unknown()),
});

/**
 * Resolver una venta no conciliada (SPEC 53): registrarla como venta con el
 * payload guardado, o descartarla. Descartar exige un motivo de al menos 5
 * caracteres: es dinero cobrado que no va a aparecer en ningún reporte.
 */
export const resolveUnreconciledSaleSchema = z.object({
    action: z.enum(['register', 'discard']),
    reason: z.string().trim().max(500).optional(),
}).superRefine((data, ctx) => {
    if (data.action === 'discard' && (data.reason ?? '').length < 5) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Para descartar la venta escribe un motivo de al menos 5 caracteres',
            path: ['reason'],
        });
    }
});

export const listUnreconciledSalesQuerySchema = z.object({
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    includeResolved: z.enum(['true', 'false']).optional(),
    ...paginationFields,
});

const saleProductItemSchema = z.object({
    kind: z.literal('product'),
    productId: z.string().min(1),
    quantity: qty,
    discountAmount: money.optional(),
    /**
     * Precio cobrado por unidad. Lo manda el POS para que una venta sin conexión
     * se registre con el precio del momento y no con el de catálogo al
     * sincronizar. Ausente en clientes viejos: entonces manda el catálogo.
     */
    unitPrice: positiveMoney.optional(),
    /** Promoción aplicada; el servidor recalcula el monto con su regla. */
    promotionId: z.string().min(1).optional(),
    /**
     * Venta por caja completa (SPEC 46). Con `'box'`, `quantity` cuenta cajas y
     * `unitPrice` es el precio por caja; el servidor baja `cajas × boxQuantity`
     * piezas. Sin el campo la partida es por pieza, como siempre.
     */
    saleUnit: z.literal('box').optional(),
});

const saleServiceItemSchema = z.object({
    kind: z.literal('service'),
    serviceId: z.string().min(1),
    quantity: qty,
    discountAmount: money.optional(),
    /**
     * Precio cobrado por unidad, igual que en las partidas de mercancía. Lo manda
     * el POS para que una consulta cobrada sin conexión se registre con el precio
     * del momento y no con el del catálogo al sincronizar: si el admin subía el
     * precio entre el cobro y el sync, la venta se rechazaba con "el monto
     * recibido es menor al total" y quedaba bloqueada con el dinero ya cobrado.
     * Ausente en clientes viejos: entonces manda el catálogo.
     */
    unitPrice: positiveMoney.optional(),
    /**
     * Doctor al que se le acredita la comisión. Opcional aquí porque solo los
     * servicios con `requiresPerformer` lo exigen, y eso lo sabe el catálogo, no
     * el payload: quien lo valida es `createSale`.
     */
    providerId: nullable(z.string().min(1)),
});

/**
 * Partida de venta: mercancía o servicio, discriminadas por `kind`.
 *
 * El `preprocess` es **compatibilidad, no azúcar**: el POS ya instalado manda
 * partidas sin `kind` y hay ventas encoladas offline con ese formato. Sin `kind`
 * la partida es mercancía, como lo fue siempre.
 */
export const saleLineItemSchema = z.preprocess(
    (value) => {
        if (
            value !== null &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            (value as { kind?: unknown }).kind === undefined
        ) {
            return { ...(value as Record<string, unknown>), kind: 'product' };
        }
        return value;
    },
    z.discriminatedUnion('kind', [saleProductItemSchema, saleServiceItemSchema]),
);

const createSaleFields = z.object({
    idempotencyKey: nullable(idempotencyKeySchema),
    items: z.array(saleLineItemSchema).min(1).max(100),
    saleDiscountAmount: money.optional(),
    paymentMethod: z.enum(['cash', 'card', 'transfer', 'mixed']),
    amountReceived: nullable(money),
    cardPaymentReference: nullable(z.string().min(1)),
    /**
     * Parte cobrada con tarjeta en pago mixto **sin** terminal Point. Cuando hay
     * order, manda el monto de la order y este campo se ignora: la terminal es la
     * fuente de verdad siempre que exista.
     */
    cardAmount: nullable(money),
    cashSessionId: z.string().min(1),
    customerId: nullable(z.string().min(1)),
    customerName: nullable(z.string().trim().min(1).max(150)),
    prescription: nullable(salePrescriptionSchema),
    /** Confirmación de que la receta se retuvo (obligatorio en grupos I a III). */
    prescriptionRetained: nullable(z.boolean()),
    billing: nullable(saleBillingSchema),
    /**
     * Hora local del cobro según la caja. Solo cuenta en `/sales/bulk`: si es
     * creíble es la fecha de negocio de la venta (`businessAt`, SPEC 51) y la hora
     * a la que se mide la vigencia de promociones y cupones. `createdAt` sigue
     * siendo la de recepción en el servidor.
     */
    soldAt: nullable(parseableDate),
    /**
     * Cupón aplicado (SPEC 47), uno por venta. El servidor recalcula su monto:
     * en alcance producto viene dentro de `discountAmount` de cada partida, en
     * alcance venta dentro de `saleDiscountAmount`.
     */
    couponCode: nullable(couponCodeSchema),
    /**
     * Desfase del reloj de la caja contra el servidor al cobrar, en ms
     * (`servidor − local`, SPEC 65). Informativo: se guarda en la venta tal cual
     * (redondeado) y nunca la rechaza; `soldAt` ya viene corregido.
     */
    clockSkewMs: nullable(z.number().finite()),
    /**
     * Uid de quien **cobró** (SPEC 54). Solo cuenta en `/sales/bulk`: si es quien
     * abrió el turno, la venta queda a su nombre aunque la suba otro usuario.
     */
    soldBy: nullable(z.string().trim().min(1).max(128)),
    /** Uid de quien autorizó el descuento en la caja; informativo (SPEC 54). */
    discountAuthorizedBy: nullable(z.string().trim().min(1).max(128)),
});

/** Reglas de cobro que dependen de varios campos; las comparten la venta y su reintento. */
const refineSaleTender = (
    data: Pick<
        z.infer<typeof createSaleFields>,
        'paymentMethod' | 'amountReceived' | 'cardPaymentReference' | 'cardAmount'
    >,
    ctx: z.RefinementCtx,
): void => {
    if (
        (data.paymentMethod === 'cash' || data.paymentMethod === 'mixed') &&
        data.amountReceived === undefined
    ) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'El monto recibido es requerido para este método de pago',
            path: ['amountReceived'],
        });
    }
    if (
        data.paymentMethod === 'mixed' &&
        data.amountReceived !== undefined &&
        data.amountReceived <= 0
    ) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'El pago mixto requiere el efectivo recibido (mayor a cero)',
            path: ['amountReceived'],
        });
    }
    /**
     * La order de Point **no** es obligatoria: con la terminal desactivada, tarjeta
     * y mixto se registran igual que el efectivo (`resolveTender` lo documenta y lo
     * implementa). Exigirla aquí rechazaba con 400 toda venta con tarjeta hecha sin
     * terminal, y el POS las dejaba atoradas en la cola.
     *
     * Cuando la order sí viene, `resolvePointPayment` la verifica contra Mercado
     * Pago: monto, estado `processed` y que no se haya reutilizado.
     *
     * Lo que el mixto necesita siempre es el **reparto**: sin order que lo diga,
     * tiene que venir `cardAmount`, o no hay forma de saber cuánto entró al cajón.
     */
    if (
        data.paymentMethod === 'mixed' &&
        !data.cardPaymentReference &&
        (data.cardAmount === undefined || data.cardAmount === null)
    ) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
                'El pago mixto requiere el monto cobrado con tarjeta ' +
                '(o la order de Mercado Pago Point)',
            path: ['cardAmount'],
        });
    }
};

export const createSaleSchema = createSaleFields.superRefine(refineSaleTender);

/**
 * Payload guardado de una venta no conciliada, al registrarla (SPEC 53). Es el
 * mismo `CreateSalePayload` que la caja intentó subir, con una diferencia: el
 * turno puede faltar (la venta se registra sin turno).
 */
export const unreconciledSalePayloadSchema = createSaleFields
    .extend({ cashSessionId: z.string().min(1).nullish() })
    .superRefine(refineSaleTender);

/** Ventas por lote: el POS trocea su cola en bloques de este tamaño (SPEC 48). */
export const BULK_SALES_MAX_ITEMS = 50;

/**
 * Empuje del sync local-first del POS: todas las ventas pendientes de una caja
 * en una sola llamada, en vez de un `POST /sales` por venta.
 *
 * Cada venta se valida **dentro del loop** con `createSaleSchema.safeParse`
 * (SPEC 48): con `z.array(createSaleSchema)` una sola venta inválida respondía
 * 400 al lote entero y la cola de la caja se atoraba en cada sync. Aquí solo se
 * valida la forma del lote.
 */
export const bulkCreateSalesSchema = z.object({
    items: z.array(z.unknown()).min(1).max(BULK_SALES_MAX_ITEMS),
});

export const createSaleReturnSchema = z.object({
    idempotencyKey: nullable(idempotencyKeySchema),
    saleId: z.string().min(1),
    items: z.array(z.object({
        productId: z.string().min(1),
        quantity: qty,
    })).min(1).max(100),
    /** Por omisión se reembolsa por el mismo método de la venta. */
    refundMethod: nullable(z.enum(['cash', 'card', 'transfer'])),
    reason: z.string().trim().min(1).max(200),
    cashSessionId: z.string().min(1),
});

export const listSaleReturnsQuerySchema = z.object({
    saleId: z.string().min(1).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    cashSessionId: z.string().min(1).optional(),
});

/** Ancho del rollo térmico; 58mm es el estándar de las TPV chicas. */
export const receiptQuerySchema = z.object({
    width: z
        .enum(['58', '80'])
        .optional()
        .transform((value) => (value === '80' ? 80 : 58) as 58 | 80),
});

export const createInventoryCountSchema = z.object({
    items: z.array(z.object({
        batchId: z.string().min(1),
        countedQuantity: z.number().int().nonnegative(),
    })).min(1).max(500),
    notes: z.string().trim().max(300).optional(),
});

export const listInventoryCountsQuerySchema = z.object({
    productId: z.string().min(1).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    ...paginationFields,
});

export const inventoryAlertsQuerySchema = z.object({
    /** Ventanas de caducidad en días, separadas por comas (por omisión 30,60,90). */
    windows: z
        .string()
        .regex(/^\d{1,4}(,\d{1,4})*$/, 'Las ventanas deben ser días separados por comas')
        .optional()
        .transform((value) => value?.split(',').map(Number)),
});

export const listControlledLedgerQuerySchema = z.object({
    saleId: z.string().min(1).optional(),
    productId: z.string().min(1).optional(),
    group: z.enum(['I', 'II', 'III', 'IV', 'V', 'VI']).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    ...paginationFields,
});

export const exportControlledLedgerQuerySchema = z.object({
    productId: z.string().min(1).optional(),
    group: z.enum(['I', 'II', 'III', 'IV', 'V', 'VI']).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
});

export const listAuditLogsQuerySchema = z.object({
    action: z.string().min(1).max(60).optional(),
    entity: z
        .enum([
            'product', 'sale', 'saleReturn', 'cashSession', 'inventoryCount', 'inventoryEntry',
            'role', 'user', 'payrollMember', 'holidayCalendar', 'payrollPayment',
        ])
        .optional(),
    entityId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    ...paginationFields,
});

/** `period` es `YYYY-MM` para días, y el año `YYYY` para meses o el último de los años. */
export const dashboardChartsQuerySchema = z
    .object({
        granularity: z.enum(['day', 'month', 'year']).default('day'),
        period: z.string().optional(),
    })
    .refine(
        ({ granularity, period }) =>
            !period || (granularity === 'day' ? /^\d{4}-(0[1-9]|1[0-2])$/ : /^\d{4}$/).test(period),
        {
            message: 'El periodo debe ser YYYY-MM para días o YYYY para meses y años',
            path: ['period'],
        },
    );

export const reportPeriodQuerySchema = withMaxSpan(z.object({
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    limit: z.coerce.number().int().positive().max(200).optional(),
}));

/** Resumen semanal o mensual; `anchor` es cualquier día del periodo (por defecto hoy). */
export const businessSummaryQuerySchema = z.object({
    period: z.enum(['week', 'fortnight', 'month']).default('week'),
    /** `all` (default) devuelve las dos ramas; `pharmacy`/`services` recortan a una. */
    scope: z.enum(['all', 'pharmacy', 'services']).default('all'),
    anchor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)').optional(),
});

/**
 * Reporte de comisiones. `providerId` es un id de `serviceProviders` —el doctor
 * del catálogo, que no es usuario del sistema—, no un uid. Cuando viene, el
 * servicio resuelve el periodo con la consulta indexada por `providerIds`.
 */
export const commissionsQuerySchema = withMaxSpan(z.object({
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    providerId: z.string().min(1).optional(),
}));

export const deadStockQuerySchema = z.object({
    days: z.coerce.number().int().positive().max(3650).optional(),
    limit: z.coerce.number().int().positive().max(200).optional(),
});

export const expiryQuerySchema = z.object({
    limit: z.coerce.number().int().positive().max(200).optional(),
});

/** Ventana de venta promedio y días de cobertura del resurtido sugerido. */
export const reorderQuerySchema = z.object({
    windowDays: z.coerce.number().int().min(7).max(180).optional(),
    coverDays: z.coerce.number().int().min(1).max(90).optional(),
    limit: z.coerce.number().int().positive().max(200).optional(),
});

export const scanCodeSchema = z.object({
    /** Cadena tal como la entrega el lector (puede traer FNC1 o paréntesis). */
    code: z.string().min(1).max(200),
});

export const listSalesQuerySchema = z.object({
    from: parseableDate.optional(),
    to: parseableDate.optional(),
    cashSessionId: z.string().min(1).optional(),
    includeVoided: z
        .union([z.boolean(), z.enum(['true', 'false'])])
        .optional()
        .transform((value) => {
            if (value === undefined) {
                return undefined;
            }
            return value === true || value === 'true';
        }),
    /** Solo ventas offline aceptadas con una promoción fuera de vigencia. */
    promotionReview: z.enum(['true', 'false']).optional()
        .transform((value) => (value === undefined ? undefined : value === 'true')),
    /** Forma de pago (SPEC 19): se filtra en la consulta, no en memoria. */
    paymentMethod: z.enum(['cash', 'card', 'transfer', 'mixed']).optional(),
    /**
     * Ventas offline marcadas para revisión (SPEC 52): faltante de stock,
     * catálogo inactivo o cobradas con el turno ya cerrado.
     */
    review: z.enum(['stock', 'catalog', 'late']).optional(),
    ...paginationFields,
    ...cursorField,
});

export const openCashSessionSchema = z.object({
    /** Puede ser negativo: hereda el efectivo del corte anterior. Ver `signedMoney`. */
    openingAmount: signedMoney,
    /**
     * Arqueo de apertura (SPEC 63): efectivo que el cajero contó al abrir. Con él
     * es el fondo del turno (el Z parte de aquí). Ausente en un POS anterior.
     */
    openingCounted: nullable(money),
    /**
     * Fondo que dejó el cierre anterior, solo de referencia. Ausente en el primer
     * turno de la caja. Puede ser negativo, igual que el fondo heredado.
     */
    inheritedFloat: nullable(signedMoney),
    /**
     * Nota del cajero cuando lo contado no coincide con lo heredado. Se recorta y
     * se acota; no se rechaza por largo: un 400 atoraría el alta en la cola.
     */
    openingNote: nullable(z.string().trim().max(1000).transform(
        (value) => value.slice(0, 200),
    )),
    /**
     * Hora en que la caja abrió el turno. Una caja sin conexión crea el turno en
     * el servidor al sincronizar, horas o días después; sin esto `openedAt` es la
     * hora de recepción y toda venta del turno parece anterior a la apertura.
     * Una fecha ilegible no es 400 (atoraría la cola): `openSession` la ignora.
     */
    openedAt: z.string().max(64).optional(),
});

/** `true`/`false` como texto de query. */
const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true');

export const closeCashSessionSchema = z.object({
    /**
     * También puede ser negativo. No es "billetes contados a mano": arrastra el
     * fondo heredado, que ya puede venir en rojo, y una caja puede quedar en
     * números rojos si se gastó de más o si un movimiento se registró mal. Un
     * cierre que no se puede capturar tal cual es un cierre que se falsea.
     */
    countedCashAmount: signedMoney,
    /** El POS lo cerró solo por expiración de sesión (24:00 CDMX), sin cajero presente. */
    autoClosedByExpiry: z.boolean().optional(),
});

/** Categorías del módulo de gastos; solo aplican cuando `type === 'expense'`. */
export const expenseCategorySchema = z.enum([
    'salary', 'food', 'rent', 'contingency', 'electricity', 'supplies', 'supplier', 'other',
]);

/** Categorías que exigen descripción de en qué se gastó (no basta el motivo corto). */
import { EXPENSE_CATEGORIES_REQUIRING_DESCRIPTION } from '../constants/expenses';


/**
 * Destino del retiro y origen del depósito (SPEC 73). `destination` no es
 * obligatorio en el esquema: un POS anterior lo omite y el servicio decide por
 * `appVersion` si lo rechaza o lo guarda como `other`.
 */
const movementDestinationFields = {
    destination: z.enum(['owner', 'bank', 'other']).optional(),
    bankAccountId: z.string().trim().min(1).max(128).optional(),
    source: z.enum(['owner', 'other']).optional(),
};

/** Reglas de destino que no dependen de la versión del POS. */
const destinationIsComplete = (data: {
    type: string;
    destination?: string;
    bankAccountId?: string;
    description?: string;
}): boolean => {
    if (data.type !== 'withdrawal' || !data.destination) {
        return true;
    }
    if (data.destination === 'bank') {
        return Boolean(data.bankAccountId);
    }
    if (data.destination === 'other') {
        return Boolean(data.description?.trim());
    }
    return true;
};

const DESTINATION_INCOMPLETE = {
    message: 'Un retiro a banco lleva la cuenta y uno a «otro» lleva descripción',
    path: ['destination'],
};

export const createCashMovementSchema = z.object({
    type: z.enum(['deposit', 'withdrawal', 'expense']),
    amount: positiveMoney,
    reason: z.string().trim().min(1).max(200),
    category: expenseCategorySchema.optional(),
    description: z.string().trim().max(300).optional(),
    /** Versión del POS (SPEC 72); ausente = POS anterior. */
    appVersion: z.string().trim().max(40).optional(),
    ...movementDestinationFields,
}).refine(destinationIsComplete, DESTINATION_INCOMPLETE).refine(
    (data) => data.type !== 'expense' || data.category !== undefined,
    { message: 'La categoría es requerida para gastos', path: ['category'] },
).refine(
    (data) => data.category === undefined ||
        !EXPENSE_CATEGORIES_REQUIRING_DESCRIPTION.has(data.category) ||
        !!data.description?.trim(),
    { message: 'La descripción es requerida para esta categoría', path: ['description'] },
);

/**
 * Caja de la farmacia (solo admin): entrada o salida de efectivo que puede ir
 * sin turno. Deliberadamente sin `expense` —los gastos con categoría viven en
 * `createCashMovementSchema`, que sí exige turno— y con `cashSessionId` en el
 * cuerpo en vez del path, porque puede no haber sesión a la cual colgarlo.
 */
export const createCashBoxMovementSchema = z.object({
    type: z.enum(['deposit', 'withdrawal']),
    amount: positiveMoney,
    reason: z.string().trim().min(1).max(200),
    cashSessionId: z.string().trim().min(1).optional(),
    /** Rama del efectivo (SPEC 70); ausente = farmacia. */
    branch: z.enum(['pharmacy', 'services']).optional(),
    description: z.string().trim().max(300).optional(),
    /** Versión del POS (SPEC 73); el panel no la manda. */
    appVersion: z.string().trim().max(40).optional(),
    /** Fecha del movimiento; ausente = ahora. No puede estar en el futuro. */
    occurredAt: z.string().datetime().refine(
        (value) => new Date(value).getTime() <= Date.now() + 5 * 60 * 1000,
        { message: 'La fecha no puede estar en el futuro' },
    ).optional(),
    ...movementDestinationFields,
}).refine(destinationIsComplete, DESTINATION_INCOMPLETE);

/** Cancelación de un retiro o depósito (SPEC 73): se escribe su reverso. */
export const cancelCashMovementSchema = z.object({
    reason: z.string().trim().min(5, 'El motivo debe tener al menos 5 caracteres').max(300),
});

export const listCashSessionsQuerySchema = z.object({
    /** Solo turnos abiertos (`closedAt == null`, SPEC 70): diálogo de pago de nómina. */
    open: booleanQuery.optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    openedBy: z.string().optional(),
    adjustmentStatus: z.enum(['pending', 'approved', 'rejected']).optional(),
    /**
     * Turnos autocerrados por revisar (SPEC 63). Es el nombre que manda el POS
     * (`needsReview=true`); incluye los autocierres anteriores a la marca.
     */
    needsReview: booleanQuery.optional(),
    ...paginationFields,
});

/**
 * Corrección de un gasto ya registrado. Todos los campos son opcionales —es un
 * parche—, pero al menos uno debe venir: un PATCH vacío es una llamada perdida.
 * `type` y `cashSessionId` quedan fuera a propósito: se corrige la cifra, no se
 * reescribe a qué turno pertenece ni qué clase de movimiento es.
 */
export const updateExpenseSchema = z.object({
    amount: positiveMoney.optional(),
    reason: z.string().trim().min(1).max(200).optional(),
    category: expenseCategorySchema.optional(),
    description: z.string().trim().max(300).optional(),
}).refine(
    (data) => Object.values(data).some((value) => value !== undefined),
    { message: 'No hay nada que corregir' },
);

export const listCashMovementsQuerySchema = z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    type: z.enum(['deposit', 'withdrawal', 'expense']).optional(),
    category: expenseCategorySchema.optional(),
    cashSessionId: z.string().optional(),
    /** Destino del retiro (SPEC 73). */
    destination: z.enum(['owner', 'bank', 'other']).optional(),
    ...paginationFields,
});

export const reviewAdjustmentSchema = z.object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(300).optional(),
});

export const createCustomerSchema = z.object({
    name: z.string().trim().min(1).max(150),
    rfc: rfc.optional(),
    phone: phoneMx.optional(),
    email: z.string().trim().email().optional(),
});

export const updateCustomerSchema = z.object({
    name: z.string().trim().min(1).max(150).optional(),
    rfc: rfc.optional(),
    phone: phoneMx.optional(),
    email: z.string().trim().email().optional(),
});

export const listCustomersQuerySchema = z.object({
    ...paginationFields,
});

/** PDFs del módulo de Reportes. Sin `date`/`month` toman hoy / este mes (hora de la farmacia). */
const exportScope = z.enum(['pharmacy', 'clinic', 'financial']);

const ymdDate = z.string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)')
    // `2026-02-31` pasa el formato y `Date` lo corre a marzo en silencio; `9999-99-99` ni
    // siquiera es una fecha y reventaba el reporte con un 500.
    .refine((value) => {
        const [year, month, day] = value.split('-').map(Number);
        const parsed = new Date(Date.UTC(year, month - 1, day));
        return parsed.getUTCFullYear() === year
            && parsed.getUTCMonth() === month - 1
            && parsed.getUTCDate() === day;
    }, 'La fecha no existe en el calendario');

export const dailySalesExportQuerySchema = z.object({
    scope: exportScope,
    date: ymdDate.optional(),
});

export const monthlyExportQuerySchema = z.object({
    scope: exportScope.default('financial'),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mes inválido (YYYY-MM)').optional(),
});

/**
 * Descarga genérica `GET /reports/exports/:report?format=`. Cada reporte usa solo
 * los parámetros que le tocan: el periodo es un rango libre (`from`/`to`), un día
 * (`date`) o un mes (`month`), en ese orden de prioridad.
 */
export const reportExportQuerySchema = z.object({
    /** `json` es la vista previa del panel (SPEC 45); solo en `api`, nunca en `reportsPdf`. */
    format: z.enum(['pdf', 'xlsx', 'csv', 'json']).default('pdf'),
    from: ymdDate.optional(),
    to: ymdDate.optional(),
    date: ymdDate.optional(),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mes inválido (YYYY-MM)').optional(),
    scope: exportScope.optional(),
    days: z.coerce.number().int().min(1).max(365).optional(),
    /** Recibo de nómina (`recibo-nomina`, SPEC 70). */
    paymentId: z.string().trim().min(1).max(128).optional(),
    /** Pedido a proveedor (`pedido-proveedor`, SPEC 75). */
    orderId: z.string().trim().min(1).max(128).optional(),
});

/**
 * La misma descarga en la función `reportsPdf` (SPEC 38): solo `pdf`. XLSX y CSV
 * no lanzan Chromium y se piden a `api`; aceptarlos aquí los mandaría a la función
 * cara sin necesidad.
 */
export const reportPdfExportQuerySchema = reportExportQuerySchema.extend({
    format: z.literal('pdf', {
        errorMap: () => ({
            message: 'Esta función solo genera PDF; XLSX y CSV se descargan desde la API',
        }),
    }).default('pdf'),
});

/**
 * Totales de cobro del dashboard: días locales inclusivos, sin tope de rango
 * (sale de `dailyStats`, una lectura por día). Sin `from`, desde el inicio; sin
 * `to`, hasta hoy.
 */
export const paymentTotalsQuerySchema = z.object({
    from: ymdDate.optional(),
    to: ymdDate.optional(),
}).refine((data) => !data.from || !data.to || data.from <= data.to, {
    message: 'La fecha inicial no puede ser posterior a la final',
    path: ['from'],
});
