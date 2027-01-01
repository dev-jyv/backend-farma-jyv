import { Timestamp } from 'firebase-admin/firestore';

export type PermissionArea =
    | 'dashboard'
    | 'users'
    | 'sales'
    | 'categories'
    | 'products'
    | 'suppliers'
    | 'inventory'
    | 'invoices'
    | 'uploads'
    | 'doctor'
    | 'patients'
    | 'medicalRecords'
    | 'appointments'
    /**
     * Operación del mostrador: levantar la venta, cobrar con la terminal,
     * abrir/cerrar el turno y dar de alta al cliente en caja.
     *
     * Área propia y no `sales` porque `sales` mezcla dos cosas distintas:
     * vender y administrar lo vendido (anular, devolver, reembolsar en MP,
     * configurar terminales). El cajero necesita lo primero y no debe tener
     * lo segundo — con un área sola, darle de vender le daba también el poder
     * de cancelar y reembolsar sus propias ventas.
     */
    | 'pos'
    /**
     * Cobros con Mercado Pago fuera de una venta. Área propia y no `sales`:
     * mueve dinero sin ticket ni inventario detrás, así que es una atribución de
     * supervisión, no del mostrador —un cajero puede vender sin poder cobrar
     * fuera del ticket.
     */
    | 'directCharges'
    /**
     * Entrada de stock desde la caja: dar de alta mercancía contra una factura ya
     * registrada. Área propia y no `inventory`, porque `inventory:write` abre
     * además conteos, salidas y el libro de control —atribuciones que el
     * mostrador no tiene aunque sí reciba la mercancía.
     */
    | 'stockEntry'
    /**
     * Auditoría de cortes de caja de TODAS las cajas (listado global, aprobar/
     * rechazar ajustes pendientes). Exclusiva de `admin` — el cajero opera su
     * propio turno con `pos:write`, esta área es para supervisión, no para
     * operar el mostrador.
     */
    | 'cashSessions'
    /**
     * Auditoría de gastos de TODAS las cajas (listado global de `CashMovement`
     * con `type: 'expense'`). Exclusiva de `admin` — el cajero registra sus
     * propios gastos con `pos:write`, esta área es solo de supervisión.
     */
    | 'expenses'
    /**
     * Catálogo de servicios de la farmacia (consultas, procedimientos, otros) y
     * el padrón de quienes los realizan. Escritura **exclusiva de `admin`**:
     * el precio y la tasa de comisión de un servicio deciden cuánto se le paga
     * al doctor, así que no es una atribución del mostrador ni de la gerencia.
     *
     * La lectura sí baja hasta el cajero, y se concede **explícitamente** en
     * `cashier` y en `manager`: sin ella la caja no puede sincronizar el
     * catálogo (`GET /pharmacy-services/sync`) ni cobrar un servicio.
     */
    /**
     * Contabilidad (solo admin): estado de resultados, posición financiera y
     * captura de gastos **fuera de caja** (nómina o renta pagadas por
     * transferencia). Área propia y no `expenses`, que es la auditoría de lo que
     * el mostrador gastó de su cajón: aquí se registra dinero que nunca pasó por
     * una caja, y se leen cifras agregadas del negocio completo.
     */
    | 'accounting'
    | 'pharmacyServices'
    /**
     * Promociones por cantidad (precio escalonado, NxM, % con mínimo). Deciden
     * precio, así que la escritura es de gerencia/administración; el cajero la
     * tiene en lectura para bajarlas con `GET /promotions/sync` y aplicarlas sin
     * red.
     */
    | 'promotions'
    /**
     * Salud de cajas: leer el diagnóstico que sube cada POS (ventas bloqueadas,
     * turnos y productos sin subir, bitácora de sincronización) y mandarle
     * comandos remotos (reintentar, mandar a no conciliadas). Es supervisión, no
     * mostrador: la caja *sube* su diagnóstico con `pos:write`, pero ver el de
     * todas las cajas y operarlas a distancia es de gerencia/administración.
     */
    | 'posHealth'
    /**
     * Descarga de reportes contables (ventas de farmacia, ventas de consultorio
     * y compras), sin el resto del tablero. Existe para el contador externo:
     * `dashboard:read` abre utilidad, cortes, bitácora y el asistente, y el
     * contador no debe ver nada de eso. `exportReport` decide qué reportes y
     * qué `scope` abre esta área (ver `REPORT_DOWNLOAD_KEYS`). El gerente no la
     * hereda: hoy no descarga reportes y no debe empezar a hacerlo de lado.
     */
    | 'reportDownloads'
    /**
     * Nómina quincenal (SPEC 68): integrantes, reglas de pago, festivos, cálculo
     * y pago de la quincena. Solo admin: dice cuánto se le paga a cada quien, y
     * el gerente no la hereda.
     */
    | 'payroll';

export type PermissionLevel = 'read' | 'write';

export interface RolePermission {
    area: PermissionArea;
    level: PermissionLevel;
}

export interface Role {
    id: string;
    /** Nombre en minúsculas sin acentos, para búsqueda por prefijo (SPEC 10). */
    searchName?: string;
    name: string;
    slug: string;
    description?: string;
    permissions: RolePermission[];
    /**
     * Se incrementa cada vez que cambia `permissions`. El mismo valor se sella
     * en el perfil del usuario y en sus custom claims: el guard solo confía en
     * los claims cuando ambos coinciden, de modo que un token emitido antes del
     * cambio deja de valer al instante en vez de conservar el acceso viejo
     * hasta que expire. `undefined` en documentos anteriores a la migración.
     */
    permissionsVersion?: number;
    isSystem: boolean;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export type RoleSummary = Pick<Role, 'id' | 'name' | 'slug'>;

export type StockMovementType =
    | 'entry'
    | 'exit_waste'
    | 'exit_expiry'
    | 'sale_adjustment'
    /** Reingreso al lote de origen por devolución parcial de una venta. */
    | 'return_in'
    /**
     * Ajuste por conteo físico. Cantidad **con signo**: positiva si el conteo
     * encontró más de lo registrado, negativa si encontró menos. No usar merma
     * (`exit_waste`) para descuadres: falsea el reporte de mermas.
     */
    | 'adjustment_count'
    /**
     * Contramovimiento de una entrada cancelada (SPEC 58). Cantidad **negativa**:
     * las piezas que esa entrada había sumado al lote.
     */
    | 'entry_cancel';

/** Acciones auditadas en `auditLogs`. Ver `services/audit.service.ts`. */
export type AuditAction =
    | 'product.created'
    | 'product.updated'
    | 'product.price_changed'
    /**
     * Un cambio de `salePrice` dejó la caja más cara que sus piezas sueltas
     * (SPEC 46). Se acepta —el POS sube precios sin red— y queda para revisión.
     */
    | 'product.box_price_review'
    /**
     * Cambió el grupo COFEPRIS del producto, incluida la desclasificación a
     * `null` (SPEC 64). La caja puede hacerlo; queda aparte para el correo diario.
     */
    | 'product.controlled_group_changed'
    | 'product.deactivated'
    /**
     * Una entrada de la caja traía un producto nuevo que ya existía y se usó el
     * existente (SPEC 60): los datos capturados en la caja se ignoraron.
     */
    | 'product.adopted_on_entry'
    | 'sale.voided'
    /** Venta cobrada en caja que el servidor no pudo registrar (stock, producto). */
    | 'sale.unreconciled'
    /** Venta no conciliada registrada como venta o descartada con motivo (SPEC 53). */
    | 'sale.unreconciled_resolved'
    | 'sale.discount_override'
    /** Venta offline aceptada con una promoción fuera de vigencia; pide revisión. */
    | 'sale.promotion_out_of_window'
    /** Venta offline aceptada con un cupón vencido, agotado o desconocido; pide revisión. */
    | 'sale.coupon_review'
    /**
     * `soldAt` de una venta offline descartado por anterior a la apertura del
     * turno o por tener más de 7 días (SPEC 51): la venta queda con la fecha de
     * recepción.
     */
    | 'sale.sold_at_untrusted'
    /**
     * Venta de controlados que llegó en un mes posterior al de su cobro (SPEC 51):
     * el libro del mes del cobro cambió y quizá haya que reexportarlo.
     */
    | 'sale.late_ledger_entry'
    /** Venta offline registrada con faltante de stock (SPEC 52); pide revisión. */
    | 'sale.stock_shortfall'
    /** Venta offline registrada con productos o servicios inactivos (SPEC 52). */
    | 'sale.catalog_review'
    /** Venta offline registrada en un turno ya cerrado (SPEC 52); el turno pide ajuste. */
    | 'sale.late_sync'
    /** Venta cobrada por un cajero y subida por otro usuario (SPEC 54). */
    | 'sale.synced_by_other'
    /**
     * El `soldBy` que mandó la caja no es quien abrió el turno (SPEC 54): se
     * ignoró y la venta quedó a nombre de quien la subió.
     */
    | 'sale.sold_by_ignored'
    | 'sale.returned'
    /** Reembolso hecho directo sobre una order de Mercado Pago, sin pasar por una devolución. */
    | 'pointOrder.refunded'
    /**
     * Al abrir turno el efectivo contado no coincidió con el fondo heredado del
     * cierre anterior (SPEC 63); el turno anterior queda marcado.
     */
    | 'cash.opening_difference'
    | 'cash_session.closed_with_difference'
    | 'cash_session.adjustment_reviewed'
    /** Entrada o salida de efectivo hecha por un admin desde la caja de la farmacia. */
    | 'cashMovement.created'
    /** Corrección de un gasto ya registrado (importe, categoría, fecha, motivo). */
    | 'cashMovement.updated'
    /** Abono a una factura de proveedor: sale dinero de la farmacia. */
    | 'supplierPayment.created'
    /** Cancelación de un abono por contrapartida; el original se conserva. */
    | 'supplierPayment.voided'
    | 'supplierPayment.unreconciled'
    | 'supplierPayment.unreconciled_resolved'
    | 'invoice.payments_bulk'
    | 'cash.supplier_expense_legacy'
    /** Retiro `bank` a una cuenta desactivada (SPEC 73): se aceptó para revisión. */
    | 'cash.withdrawal_review'
    /** Regularización del cajón (SPEC 73): esperado, conteo y desglose. */
    | 'cash.regularized'
    /** Cancelación de un retiro o depósito con su reverso (SPEC 73). */
    | 'cashMovement.cancelled'
    /** Corrección del vencimiento o del desglose de impuestos de una factura. */
    | 'invoice.updated'
    | 'fixedAsset.created'
    | 'fixedAsset.updated'
    | 'fixedAsset.disposed'
    | 'equityMovement.created'
    | 'accruedExpense.created'
    /** Pago de un gasto devengado: mueve efectivo, no vuelve a pegar en resultados. */
    | 'accruedExpense.paid'
    | 'recurringExpense.created'
    | 'recurringExpense.updated'
    /** Generación de los devengados del mes a partir de los gastos fijos. */
    | 'recurringExpense.generated'
    | 'recurringExpense.paid'
    | 'bankAccount.created'
    | 'bankAccount.updated'
    /** Movimiento bancario capturado a mano o traspaso entre caja y banco. */
    | 'bankMovement.created'
    | 'bankMovement.reconciled'
    /** Cambio de saldos de apertura o de la fecha de arranque contable. */
    | 'accountingSettings.updated'
    /** Cierre o reapertura de periodos contables. */
    | 'accountingPeriod.closed'
    | 'inventory.count_adjusted'
    /** Entrada de mercancía cancelada con contramovimiento (SPEC 58). */
    | 'inventory.entry_cancelled'
    | 'role.created'
    | 'role.updated'
    | 'role.permissions_changed'
    | 'user.role_changed'
    | 'user.status_changed'
    /** Preferencias del usuario que deciden a dónde sale información (correo mensual). */
    | 'user.updated'
    /**
     * Expediente clínico: la NOM-004 exige que el expediente sea íntegro y
     * rastreable, así que toda edición de una nota ya guardada se audita
     * (a diferencia de las altas rutinarias del resto del sistema).
     */
    | 'medicalRecord.updated'
    | 'medicalRecord.attachment_added'
    | 'appointment.cancelled'
    | 'appointment.rescheduled'
    /** Cobro con terminal fuera de una venta: mueve dinero sin ticket que lo respalde. */
    | 'directCharge.created'
    | 'directCharge.canceled'
    /** Promociones: deciden precio, así que alta, edición y baja se auditan. */
    | 'promotion.created'
    | 'promotion.updated'
    | 'promotion.deactivated'
    | 'promotion.reactivated'
    /** Cupones: deciden precio; alta y baja se auditan (SPEC 47). */
    | 'coupon.created'
    | 'coupon.deactivated'
    /**
     * Comando remoto a una caja (reintentar venta/turno/producto, mandar una
     * venta a no conciliadas). Se audita porque puede terminar moviendo dinero
     * al servidor o sacando una venta del flujo normal.
     */
    | 'pos.command_created'
    /** Nómina (SPEC 68): alta o cambio de un integrante y de sus reglas de pago. */
    | 'payrollMember.created'
    | 'payrollMember.updated'
    /** Lista de días festivos de un año guardada por el admin (SPEC 68). */
    | 'holidayCalendar.updated'
    /** Pago de una quincena (SPEC 70): retiro de efectivo y gasto de sueldos. */
    | 'payrollPayment.created'
    | 'payrollPayment.voided';

export type AuditEntity =
    | 'pointOrder'
    | 'product'
    | 'sale'
    | 'saleReturn'
    | 'cashSession'
    | 'cashMovement'
    | 'supplierPayment'
    | 'invoice'
    | 'fixedAsset'
    | 'equityMovement'
    | 'accruedExpense'
    | 'recurringExpense'
    | 'bankAccount'
    | 'bankMovement'
    | 'accountingSettings'
    | 'inventoryCount'
    | 'inventoryEntry'
    | 'role'
    | 'user'
    | 'medicalRecord'
    | 'appointment'
    | 'directCharge'
    | 'unreconciledSale'
    | 'promotion'
    | 'coupon'
    | 'posCommand'
    | 'payrollMember'
    | 'holidayCalendar'
    | 'payrollPayment';

export interface AuditLog {
    id: string;
    action: AuditAction;
    entity: AuditEntity;
    entityId: string;
    /** Resumen legible en español; es lo que se lee en una revisión. */
    summary: string;
    userId: string;
    roleSlug: string | null;
    /** Solo los campos que cambiaron, no el documento completo. */
    changes: Record<string, { before: unknown; after: unknown }> | null;
    metadata: Record<string, unknown> | null;
    createdAt: Timestamp;
}

export type ExitReason = 'waste' | 'expiry';

export type PaymentMethod = 'cash' | 'card' | 'transfer' | 'mixed';

export interface Category {
    id: string;
    name: string;
    description?: string;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export interface Product {
    id: string;
    name: string;
    /**
     * Nombre + concentración normalizados (SPEC 60, `utils/product-match.ts`). Único
     * entre productos activos; ausente en productos anteriores al backfill, que se
     * siguen comparando por nombre exacto.
     */
    nameKey?: string;
    sku: string;
    barcode?: string;
    activeIngredient?: string;
    categoryId: string;
    unit: string;
    salePrice: number;
    minStock: number;
    totalStock?: number;
    hasIva: boolean;
    hasIvaZero: boolean;
    hasIeps: boolean;
    concentration?: string;
    /**
     * Grupo COFEPRIS (art. 226 LGS). Determina si la venta exige receta, folio,
     * retención de la receta y registro en el libro de control. Ver
     * `constants/controlled.ts`.
     */
    controlledGroup?: ControlledGroup;
    /**
     * Tasa de IEPS del producto (0.08, 0.265, ...). Requerida cuando `hasIeps`
     * es true; no hay valor por defecto porque la tasa depende del producto.
     */
    iepsRate?: number;
    requiresPrescription?: boolean;
    /**
     * Venta por caja completa (SPEC 46). `boxQuantity` (piezas por caja, 2–1000)
     * y `boxPrice` (precio de la caja, impuestos incluidos) van juntos y
     * `boxPrice ≤ boxQuantity × salePrice`. El stock sigue en **piezas**: la
     * caja solo cambia cuántas piezas baja una partida y a qué precio.
     */
    boxQuantity?: number;
    boxPrice?: number;
    /** Código de la caja; único contra `barcode`, `sku` y otros `boxBarcode`. */
    boxBarcode?: string;
    isActive: boolean;
    suppliers?: string[];
    lastCostPriceBySupplier?: Record<string, number>;
    /** Proveedor de la última entrada que capturó costo (SPEC 75). */
    lastCostSupplierId?: string;
    /** Proveedor al que se le pide por omisión en el pedido sugerido (SPEC 75). */
    preferredSupplierId?: string;
    /**
     * Última vez que cambió `salePrice` / `isActive` (SPEC 56). `updatedAt` no
     * sirve para eso: sube con cada venta y cada entrada. Con ellos un PATCH de la
     * caja que trae `baseUpdatedAt` sabe si el panel cambió el precio o el estado
     * después de su copia. Ausentes en productos que no los han cambiado desde
     * que existe el campo: entonces no hay conflicto que declarar.
     */
    salePriceChangedAt?: Timestamp;
    isActiveChangedAt?: Timestamp;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export interface Customer {
    id: string;
    /** Nombre en minúsculas sin acentos, para búsqueda por prefijo (SPEC 10). */
    searchName?: string;
    name: string;
    rfc?: string;
    phone?: string;
    email?: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export type ControlledGroup = 'I' | 'II' | 'III' | 'IV' | 'V' | 'VI';

export interface SalePrescription {
    doctorName: string;
    doctorLicense: string;
    folio?: string;
    /** Doctor registrado (`serviceProviders`) que firmó la receta, si se eligió de la lista. */
    providerId?: string;
    /** La cajera marcó que el cliente surtió la receta completa: genera comisión al doctor. */
    complete?: boolean;
}

/**
 * Comisión por receta completa: tasa del doctor (5 % por omisión) sobre el
 * total de la venta, que debe llevar al menos un servicio. Congelada al registrarla.
 */
export interface SalePrescriptionCommission {
    providerId: string;
    providerName: string;
    /** Porcentaje 0..100. */
    rate: number;
    /** Total cobrado de la venta (con impuestos, mercancía y servicios). */
    base: number;
    amount: number;
}

/**
 * Movimiento del libro de control de medicamentos controlados. Salidas por venta
 * (`sale`, contra-asentada por `void`/`return`) y, desde SPEC 61, entradas de
 * mercancía (`entry`, contra-asentada por `entry_cancel`) y salidas por merma o
 * caducidad (`exit_waste`/`exit_expiry`).
 */
export type ControlledLedgerType =
    | 'sale'
    | 'void'
    | 'return'
    | 'entry'
    | 'entry_cancel'
    | 'exit_waste'
    | 'exit_expiry';

/** Movimientos del libro que no vienen de una venta (SPEC 61). */
export type ControlledStockLedgerType = Extract<
    ControlledLedgerType,
    'entry' | 'entry_cancel' | 'exit_waste' | 'exit_expiry'
>;

export interface ControlledLedgerEntry {
    id: string;
    type: ControlledLedgerType;
    /** Vacío (`''`) en los movimientos que no son de una venta (SPEC 61). */
    saleId: string;
    saleFolio: string;
    /** Folio de la devolución cuando `type` es `return`. */
    referenceFolio: string | null;
    productId: string;
    productName: string;
    controlledGroup: ControlledGroup;
    /**
     * Con signo. Venta: positiva, y negativa en `void` y `return` (el producto
     * regresa). Entrada: positiva, y negativa en `entry_cancel`. Merma y
     * caducidad: negativas (SPEC 61).
     */
    quantity: number;
    lotNumbers: string[];
    prescription: SalePrescription | null;
    prescriptionRetained: boolean;
    customerName: string | null;
    userId: string;
    /**
     * Fecha del hecho. En una venta es su fecha de negocio (`Sale.businessAt`,
     * SPEC 51): la del cobro offline confiable, no la de llegada al servidor.
     */
    createdAt: Timestamp;
    /** Hora del servidor al registrar el renglón; ausente en renglones anteriores. */
    recordedAt?: Timestamp;
    /** Movimientos de inventario (SPEC 61); ausentes en los de venta. */
    supplierId?: string | null;
    supplierName?: string | null;
    invoiceId?: string | null;
    /** Folio de la factura del proveedor (`invoices.invoiceNumber`). */
    invoiceFolio?: string | null;
    batchId?: string;
    /** Caducidad del lote, `YYYY-MM-DD`. */
    expiryDate?: string | null;
    /** Entrada de inventario que asentó o canceló el renglón. */
    entryId?: string;
}

export interface SaleBilling {
    rfc: string;
    name: string;
    usoCfdi?: string;
    email?: string;
}

export type CashMovementType = 'deposit' | 'withdrawal' | 'expense';

/**
 * A dónde fue el efectivo de un retiro (SPEC 73). `owner`: retiro del socio,
 * con su `EquityMovement`; `bank`: depósito a una cuenta (`bankAccountId`);
 * `other`: lleva descripción.
 */
export type CashWithdrawalDestination = 'owner' | 'bank' | 'other';

/** De dónde vino el efectivo de un depósito (SPEC 73); `owner` crea su aportación. */
export type CashDepositSource = 'owner' | 'other';

/** Parte de la regularización del cajón (SPEC 73) que representa un movimiento. */
export type CashRegularizationPart =
    | 'supplierPayments' | 'expenses' | 'owner' | 'other' | 'surplus';

/** Solo aplica cuando `CashMovement.type === 'expense'`. */
export type ExpenseCategory =
    | 'salary' | 'food' | 'rent' | 'contingency' | 'electricity'
    | 'supplies' | 'supplier' | 'other';

/**
 * Cómo se pagó un gasto. Solo `cash` sale del cajón: un gasto pagado por
 * transferencia o con tarjeta empresarial es gasto del periodo pero **no**
 * movimiento de efectivo, así que no puede descontarse del corte ni de la caja
 * de la farmacia. Los movimientos anteriores a este campo se leen como `cash`,
 * que es lo que eran: todos se capturaban desde el POS.
 */
export type ExpensePaymentMethod = 'cash' | 'transfer' | 'card';

export interface CashMovement {
    id: string;
    /**
     * `null` en los movimientos de la caja de la farmacia: el admin puede sacar
     * o meter efectivo sin turno abierto, y esos no entran a ningún corte.
     */
    cashSessionId: string | null;
    type: CashMovementType;
    amount: number;
    reason: string;
    /** Solo poblado cuando `type === 'expense'`. */
    category?: ExpenseCategory | null;
    /** Obligatoria cuando `category` es `supplies`/`supplier`/`other`. */
    description?: string | null;
    createdBy: string;
    /**
     * Nombre o correo de quien lo registró, denormalizado. El POS solo conoce el
     * `uid`, y la auditoría la lee un admin que no tiene forma de traducirlo: sin
     * esto la pantalla mostraba el uid crudo.
     */
    createdByLabel?: string | null;
    /**
     * Cómo se pagó. Ausente en los movimientos anteriores a contabilidad; se lee
     * como `cash`. Ver `ExpensePaymentMethod`: solo `cash` mueve el cajón.
     */
    paymentMethod?: ExpensePaymentMethod | null;
    /**
     * Cuenta de la que salió el dinero, cuando no salió del cajón. Es lo que
     * permite que el saldo bancario se calcule sin duplicar el gasto en una
     * segunda colección. En un traspaso caja→banco marca la cuenta destino.
     */
    bankAccountId?: string | null;
    /**
     * Gasto devengado que este movimiento liquida. Va en un `withdrawal` y no en
     * un `expense` a propósito: el gasto ya pegó en resultados al devengarse, y
     * registrarlo otra vez como gasto lo contaría dos veces.
     */
    accruedExpenseId?: string | null;
    /**
     * Fecha a la que **pertenece** el gasto, que no siempre es la de captura: la
     * renta de marzo puede registrarse en abril, y cargarla al mes equivocado
     * deforma los dos estados de resultados. `createdAt` queda como el rastro de
     * cuándo se tecleó y nunca se toca. Ausente en los movimientos anteriores a
     * contabilidad, donde captura y ocurrencia eran el mismo instante.
     */
    occurredAt?: Timestamp | null;
    /** Solo si el gasto se corrigió después de registrarse. */
    updatedAt?: Timestamp | null;
    createdAt: Timestamp;
    /**
     * Rama de la que sale o a la que entra el efectivo (SPEC 70). Ausente se lee
     * como `pharmacy`, que es lo que eran todos los movimientos antes.
     */
    branch?: CashBranch;
    /** Pago de nómina que lo originó (retiro) o lo revierte (depósito). */
    payrollPaymentId?: string;
    /**
     * Abono a factura de proveedor que lo originó (retiro) o lo revierte
     * (depósito), SPEC 72. El abono ya cuenta la salida de efectivo en el
     * balance, así que el movimiento ligado no se cuenta otra vez.
     */
    supplierPaymentId?: string | null;
    /**
     * Gasto `supplier` de un POS anterior a SPEC 72, o retiro `bank` a una cuenta
     * desactivada después (SPEC 73): se aceptó para revisión.
     */
    review?: boolean;
    /** Destino del retiro (SPEC 73). En un reverso, el del retiro que cancela. */
    destination?: CashWithdrawalDestination | null;
    /** Origen del depósito (SPEC 73). */
    source?: CashDepositSource | null;
    /** Movimiento de capital creado con el retiro `owner` o el depósito `owner`. */
    equityMovementId?: string | null;
    /** Traspaso de entrada a la cuenta creado con el retiro `bank`. */
    bankMovementId?: string | null;
    /** Retiro sin destino de un POS anterior: se guardó como `other` (SPEC 73). */
    destinationDefaulted?: boolean;
    /** Cancelación (SPEC 73): el original se conserva con su reverso enfrente. */
    cancelledAt?: Timestamp | null;
    cancelledBy?: string | null;
    cancelReason?: string | null;
    reversalMovementId?: string | null;
    /** En un reverso: el movimiento que cancela. */
    reversesMovementId?: string | null;
    /** Regularización del cajón que lo creó (SPEC 73). */
    regularizationId?: string | null;
    regularizationPart?: CashRegularizationPart | null;
}

export type CashBranch = 'pharmacy' | 'services';

/**
 * Regularización del cajón (SPEC 73): el conteo real contra el esperado a una
 * fecha de corte, y los movimientos que explican la diferencia.
 */
export interface CashRegularization {
    id: string;
    cutoffAt: Timestamp;
    expected: number;
    countedCash: number;
    /** `expected − countedCash`; negativa = sobrante. */
    difference: number;
    breakdown: {
        supplierPayments: number;
        expenses: number;
        owner: number;
        other: number;
        surplus: number;
    };
    /** Turno abierto al que se aplicó; `null` = sin turno, fondo del siguiente. */
    cashSessionId: string | null;
    /** Sin turno abierto: el siguiente turno toma `countedCash` como fondo heredado. */
    pendingForNextSession: boolean;
    nextSessionId?: string | null;
    movementIds: string[];
    bankAccountId?: string | null;
    createdBy: string;
    createdAt: Timestamp;
}

/**
 * Cuenta bancaria de la farmacia. Existe para que "bancos" deje de ser una
 * estimación: mientras el saldo se infería del flujo conocido, un traspaso entre
 * caja y banco se veía por un solo lado y el balance no cerraba nunca.
 */
export interface BankAccount {
    id: string;
    name: string;
    bank: string;
    /** Últimos cuatro dígitos; el número completo no se guarda. */
    last4?: string | null;
    openingBalance: number;
    /** Fecha del saldo inicial: antes de ella la cuenta no aporta movimientos. */
    openingDate: Timestamp;
    isActive: boolean;
    createdBy: string;
    createdAt: Timestamp;
    updatedBy?: string | null;
    updatedAt?: Timestamp | null;
}

export type BankMovementDirection = 'in' | 'out';

/**
 * De dónde sale el movimiento. `manual` es la captura suelta (un depósito de la
 * terminal, un cargo del banco) y `transfer` es el traspaso entre caja y banco,
 * que siempre viaja con su movimiento de efectivo enfrente.
 *
 * Los gastos y los abonos a proveedor **no** generan documento aquí: llevan
 * `bankAccountId` en su propio registro y el saldo los suma desde ahí. Guardar
 * además un movimiento bancario sería el mismo hecho escrito dos veces, y dos
 * copias del mismo hecho terminan discrepando.
 */
export type BankMovementOrigin = 'manual' | 'transfer';

export interface BankMovement {
    id: string;
    accountId: string;
    direction: BankMovementDirection;
    amount: number;
    occurredAt: Timestamp;
    concept: string;
    reference?: string | null;
    origin: BankMovementOrigin;
    /** Movimiento de efectivo que acompaña al traspaso. */
    cashMovementId?: string | null;
    /** Marcado contra el estado de cuenta del banco. */
    reconciledAt?: Timestamp | null;
    reconciledBy?: string | null;
    createdBy: string;
    createdByLabel?: string | null;
    createdAt: Timestamp;
}

/**
 * Gasto **devengado**: ya ocurrió y todavía no se paga (la renta del mes que se
 * liquida el día 5, la luz que llega con recibo a 15 días).
 *
 * Existe porque el estado de resultados venía siendo mixto: ingresos y costo
 * devengados, gastos a base de efectivo. Un gasto causado y no pagado no tenía
 * dónde vivir, así que el mes salía con la utilidad inflada y el pasivo corto.
 *
 * El gasto pega en resultados en `accruedAt`; su pago después solo mueve
 * efectivo —se registra como `withdrawal`, no como `expense`— para que el mismo
 * gasto no se cuente dos veces.
 */
export interface AccruedExpense {
    /** `true` mientras el gasto devengado tiene saldo por pagar (SPEC 13). */
    outstanding?: boolean;
    id: string;
    category: ExpenseCategory;
    concept: string;
    description?: string | null;
    amount: number;
    /** Fecha de **devengo**: a qué periodo pertenece el gasto. */
    accruedAt: Timestamp;
    /** Vencimiento pactado; ausente si no hay plazo. */
    dueDate?: Timestamp | null;
    /** Σ de lo pagado. El saldo y el estado se derivan de él. */
    paidTotal: number;
    lastPaymentAt?: Timestamp | null;
    createdBy: string;
    createdByLabel?: string | null;
    createdAt: Timestamp;
    updatedBy?: string | null;
    updatedAt?: Timestamp | null;
    /** Plantilla de gasto fijo que lo originó; ausente si se capturó a mano. */
    recurringExpenseId?: string | null;
    /** Mes (`YYYY-MM`) de la plantilla al que corresponde. */
    recurringMonth?: string | null;
    /** Pago de nómina que lo generó (SPEC 70); solo esos se borran al anular. */
    payrollPaymentId?: string;
}

/**
 * Plantilla de gasto fijo (renta, luz, nómina). No pega en resultados por sí
 * misma: cada mes se genera, a pedido, un gasto devengado por plantilla activa.
 */
export interface RecurringExpense {
    id: string;
    category: ExpenseCategory;
    concept: string;
    description?: string | null;
    amount: number;
    /** Día del mes en que vence; hasta 28 para que exista en todos los meses. */
    dueDay: number;
    isActive: boolean;
    createdBy: string;
    createdAt: Timestamp;
    updatedBy?: string | null;
    updatedAt?: Timestamp | null;
}

export type FixedAssetCategory =
    | 'furniture'
    | 'equipment'
    | 'computing'
    | 'vehicle'
    | 'improvements'
    | 'other';

/**
 * Bien de activo fijo. La depreciación **no se guarda**: se calcula al vuelo
 * para la fecha que se pida. Guardarla obligaría a un proceso mensual que, el
 * mes que no corra, deja el estado de resultados mudo sin que nadie se entere.
 */
export interface FixedAsset {
    id: string;
    name: string;
    category: FixedAssetCategory;
    acquiredAt: Timestamp;
    /** Costo de adquisición; la base depreciable es `cost - salvageValue`. */
    cost: number;
    usefulLifeMonths: number;
    /** Valor de rescate al final de la vida útil; 0 en casi todo. */
    salvageValue: number;
    notes?: string | null;
    /** Baja del bien: deja de depreciarse a partir de esta fecha. */
    disposedAt?: Timestamp | null;
    disposalAmount?: number | null;
    disposalReason?: string | null;
    createdBy: string;
    createdAt: Timestamp;
    updatedBy?: string | null;
    updatedAt?: Timestamp | null;
}

export type EquityMovementType = 'contribution' | 'withdrawal';

/**
 * Aportación o retiro de socios. Solo alta y consulta: una cifra equivocada se
 * corrige con el movimiento contrario, no editando el original — es la misma
 * regla que ya siguen los abonos a proveedor.
 */
export interface EquityMovement {
    id: string;
    type: EquityMovementType;
    amount: number;
    occurredAt: Timestamp;
    partner: string;
    note?: string | null;
    createdBy: string;
    createdByLabel?: string | null;
    createdAt: Timestamp;
    /** Movimiento de caja que lo originó (SPEC 73). */
    cashMovementId?: string | null;
    /** En una contrapartida: el movimiento de capital que cancela (SPEC 73). */
    reversesEquityMovementId?: string | null;
    /** Cancelado por contrapartida; sigue contando, su reverso lo compensa. */
    cancelledAt?: Timestamp | null;
}

/**
 * Saldos de apertura a la fecha de arranque contable. Sin ellos el balance no
 * cierra ni con todos los módulos: el sistema solo conoce lo ocurrido desde que
 * se instaló, y todo lo anterior tiene que entrar por aquí en un solo renglón
 * por rubro.
 */
export interface OpeningBalances {
    cash: number;
    bank: number;
    inventory: number;
    payables: number;
    fixedAssets: number;
    accumulatedDepreciation: number;
    equityContributions: number;
    retainedEarnings: number;
}

/**
 * Configuración contable; documento único. Vive en Firestore y no en una
 * constante porque la fecha de arranque y los saldos los captura el admin, y
 * cambiarlos no puede exigir un despliegue.
 */
export interface AccountingSettings {
    /** Fecha de arranque contable: antes de ella solo existen los saldos de apertura. */
    startDate: Timestamp | null;
    openingBalances: OpeningBalances;
    /**
     * Periodos cerrados: no se admite movimiento con fecha **menor o igual** a
     * esta. Sin el cierre, alguien captura un gasto en un mes ya reportado y el
     * estado de resultados que se firmó cambia de cifra después.
     */
    closedThrough: Timestamp | null;
    /** Comisión de la terminal (SPEC 74); ausente = sin configurar (comisión 0). */
    cardFees?: CardFeesSettings | null;
    /** Nombre del único socio (SPEC 73): `partner` de los retiros `owner`. */
    ownerName?: string | null;
    updatedBy?: string | null;
    updatedAt?: Timestamp | null;
}

/** Tasa de la terminal por cobro con tarjeta (SPEC 74), sin IVA. */
export interface CardFeeRate {
    /** Porcentaje sin IVA, 0–10. */
    rate: number;
    /** Cargo fijo por cobro en pesos, sin IVA; 0 si no aplica. */
    fixedFee: number;
    /** Si la comisión lleva IVA (16 %). */
    ivaOnFee: boolean;
    /** Día local `YYYY-MM-DD` desde el que aplica. */
    effectiveFrom: string;
    /**
     * Último día cerrado (`YYYY-MM-DD`) cuando se guardó la tasa. Antes de la
     * primera tasa se estima con ella solo después de este día: guardarla no
     * cambia periodos ya cerrados.
     */
    closedThroughAtSave?: string | null;
    savedAt?: Timestamp | null;
    savedBy?: string | null;
}

/** La tasa vigente más el historial completo: una tasa nueva no reescribe el pasado. */
export interface CardFeesSettings extends CardFeeRate {
    history: CardFeeRate[];
}

export interface ProductWithCategory extends Product {
    category: Category;
}

export interface BulkCreateProductsResult {
    created: Product[];
    errors: Array<{ index: number; sku?: string; message: string }>;
}

export interface BulkCreateEntriesResult {
    created: InventoryEntryWithDetails[];
    errors: Array<{ index: number; message: string }>;
}

export interface Batch {
    id: string;
    productId: string;
    lotNumber: string;
    /**
     * Lote en mayúsculas y sin espacios (SPEC 59): la llave con la que se reconoce
     * el mismo lote escrito distinto. Ausente en lotes anteriores.
     */
    lotKey?: string;
    expiryDate: Timestamp;
    quantity: number;
    costPrice?: number;
    supplierId?: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export interface BatchWithDetails extends Batch {
    product: ProductWithCategory;
    supplier: Supplier | null;
}

export interface StockMovement {
    id: string;
    type: StockMovementType;
    productId: string;
    batchId: string;
    quantity: number;
    reason?: string;
    referenceId?: string;
    userId: string;
    /** Fecha del hecho; en la salida de una venta es `Sale.businessAt` (SPEC 51). */
    createdAt: Timestamp;
    /** Hora del servidor al registrar el movimiento; ausente en los anteriores. */
    recordedAt?: Timestamp;
}

export interface StockMovementWithDetails extends StockMovement {
    product: ProductWithCategory;
}

export interface InventoryEntryItem {
    productId: string;
    lotNumber: string;
    expiryDate: Timestamp;
    quantity: number;
    costPrice?: number;
    batchId: string;
}

export interface InventoryCountItem {
    batchId: string;
    productId: string;
    productName: string;
    lotNumber: string;
    expectedQuantity: number;
    countedQuantity: number;
    /** `countedQuantity - expectedQuantity`; positiva si sobró stock. */
    difference: number;
}

/** Conteo físico (toma de inventario) y el ajuste que generó. */
export interface InventoryCount {
    id: string;
    folio: string;
    items: InventoryCountItem[];
    productIds: string[];
    /** Suma de diferencias absolutas, para ver de un golpe qué tan grande fue. */
    totalDifferenceUnits: number;
    positiveUnits: number;
    negativeUnits: number;
    notes: string | null;
    createdBy: string;
    createdAt: Timestamp;
}

export interface ExpiringBatchAlert {
    batchId: string;
    productId: string;
    productName: string;
    sku: string;
    lotNumber: string;
    expiryDate: Timestamp;
    /** Días hasta la caducidad; negativo si ya venció. */
    daysToExpiry: number;
    quantity: number;
}

export interface StockAlert {
    productId: string;
    productName: string;
    sku: string;
    minStock: number;
    totalStock: number;
}

export interface InventoryAlerts {
    generatedAt: Timestamp;
    /** Lotes ya vencidos con existencia: hay que sacarlos del piso de venta. */
    expired: ExpiringBatchAlert[];
    /** Lotes por vencer agrupados por ventana (30/60/90 días por omisión). */
    expiring: Array<{ windowDays: number; items: ExpiringBatchAlert[] }>;
    lowStock: StockAlert[];
    /**
     * Agotados **con mínimo definido**: falta mercancía que alguien decidió que
     * no puede faltar. Es la lista de pedido, ordenada por el mínimo (lo que más
     * se necesita primero).
     */
    outOfStock: StockAlert[];
    /**
     * Productos en cero **sin mínimo definido**.
     *
     * No son un faltante: nadie declaró que debieran estar en existencia. Van
     * aparte porque mezclarlos con `outOfStock` convertía la alerta en un
     * volcado del catálogo —211 renglones en producción contra un puñado de
     * faltantes reales— y una alerta que no se puede leer no se lee. Lo que
     * piden es depuración de catálogo: asignarles mínimo o darlos de baja.
     */
    unstocked: StockAlert[];
    totals: {
        expiredBatches: number;
        expiredUnits: number;
        expiringBatches: number;
        expiringUnits: number;
        lowStockProducts: number;
        /** Solo los agotados con mínimo definido. */
        outOfStockProducts: number;
        unstockedProducts: number;
    };
}

export interface Supplier {
    id: string;
    name: string;
    contactName?: string;
    email?: string;
    phone?: string;
    address?: string;
    notes?: string;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/**
 * Desglose de impuestos de una factura de compra. `subtotal + ivaAmount +
 * iepsAmount` tiene que dar `totalAmount`: sin esa igualdad el IVA acreditable
 * se calcularía sobre una base que no es la de la factura.
 *
 * Opcional en el documento: las facturas anteriores a contabilidad solo guardan
 * el total, y el estado de resultados reporta cuántas están así en vez de
 * inventarles un impuesto.
 */
export interface InvoiceTaxBreakdown {
    subtotal: number;
    ivaAmount: number;
    iepsAmount: number;
}

/**
 * Estado de liquidación de una factura de proveedor. **Derivado**, nunca
 * guardado: el saldo es la única fuente, y un estado almacenado se desincroniza
 * del primer abono que falle a medias.
 *
 * `legacy` son las facturas anteriores a cuentas por pagar (sin `paidTotal`): se
 * dan por saldadas. Tratarlas como pendientes haría aparecer, el día del
 * despliegue, una deuda falsa del tamaño de todo lo comprado en la historia del
 * sistema.
 */
export type InvoicePaymentStatus = 'legacy' | 'pending' | 'partial' | 'paid';

export interface SupplierPayment {
    id: string;
    invoiceId: string;
    supplierId: string;
    /**
     * **Negativo** en una contrapartida: cancelar un abono no lo borra, le pone
     * enfrente su reverso. Borrarlo dejaría una factura cuyo saldo cambió sin
     * que nada explique por qué, que es justo lo que la bitácora evita.
     */
    amount: number;
    /** Mismo juego que los gastos: solo `cash` sale del cajón. */
    paymentMethod: ExpensePaymentMethod;
    /** Fecha del pago, que puede no ser la de captura. */
    paidAt: Timestamp;
    reference?: string | null;
    notes?: string | null;
    /** Cuenta de la que salió el pago, cuando no fue en efectivo. */
    bankAccountId?: string | null;
    createdBy: string;
    createdByLabel?: string | null;
    createdAt: Timestamp;
    /** Id del abono que esta contrapartida cancela; solo en los reversos. */
    voidsPaymentId?: string | null;
    /** Cuándo se canceló este abono; el reverso apunta a él con `voidsPaymentId`. */
    voidedAt?: Timestamp | null;
    voidedBy?: string | null;
    voidReason?: string | null;
    /**
     * Turno del que salió el efectivo (SPEC 72). Con él, el abono escribió un
     * `withdrawal` ligado por `supplierPaymentId` en la misma transacción.
     */
    cashSessionId?: string | null;
    /**
     * Ausente = aplicado. `unreconciled`: llegó de la cola del POS y excedía el
     * saldo, así que no sumó a `paidTotal` (SPEC 72). `discarded`: un no
     * conciliado que se resolvió sin aplicarlo a ninguna factura.
     */
    status?: SupplierPaymentStatus;
    /** Resolución de un abono no conciliado. */
    resolvedAt?: Timestamp | null;
    resolvedBy?: string | null;
    resolutionReason?: string | null;
    /** Factura a la que estaba ligado antes de aplicarse a otra. */
    originalInvoiceId?: string | null;
}

export type SupplierPaymentStatus = 'applied' | 'unreconciled' | 'discarded';

export interface Invoice {
    id: string;
    /**
     * `true` mientras la factura tiene saldo por pagar. Marcador **denormalizado**
     * (SPEC 13) que se actualiza en la misma transacción que mueve `paidTotal`:
     * Firestore no compara dos campos del mismo documento, así que sin él cuentas
     * por pagar tenía que leer todas las facturas. Ausente en facturas `legacy`.
     */
    outstanding?: boolean;
    supplierId: string;
    invoiceNumber: string;
    /**
     * Folio normalizado (SPEC 58): mayúsculas, sin espacios ni guiones y sin ceros
     * a la izquierda en lo numérico. La unicidad por proveedor se valida sobre él.
     * Ausente en facturas anteriores, que se siguen comparando por texto.
     */
    folioKey?: string;
    invoiceDate: Timestamp;
    /** Vencimiento pactado con el proveedor; ausente = sin plazo registrado. */
    dueDate?: Timestamp | null;
    totalAmount: number;
    /** Desglose de impuestos; ausente en las facturas anteriores a contabilidad. */
    taxes?: InvoiceTaxBreakdown | null;
    /**
     * Σ de los abonos. Se denormaliza **dentro de la transacción** que registra
     * el abono, así que no puede quedar a medias; el estado y el saldo se
     * derivan de él. Ausente = factura anterior a cuentas por pagar (`legacy`).
     */
    paidTotal?: number;
    lastPaymentAt?: Timestamp | null;
    hasInvoice: boolean;
    storagePath?: string;
    fileName?: string;
    mimeType?: string;
    createdAt: Timestamp;
    createdBy: string;
    updatedAt: Timestamp;
    updatedBy: string;
}

export interface InvoiceWithDetails extends Invoice {
    supplier: Supplier;
    fileUrl?: string;
    /** Derivados del saldo; ver `InvoicePaymentStatus`. */
    paymentStatus: InvoicePaymentStatus;
    balance: number;
    /** Vencida: tiene saldo y su `dueDate` ya pasó. */
    isOverdue: boolean;
}

export type InvoiceSummary = Pick<Invoice, 'id' | 'invoiceNumber' | 'invoiceDate'> & {
    supplier: SupplierSummary;
};

export type SupplierSummary = Pick<Supplier, 'id' | 'name'> & {
    lastCostPrice?: number;
};

export interface ProductPurchaseHistoryItem {
    entryId: string;
    supplier: Pick<Supplier, 'id' | 'name'>;
    invoice: InvoiceSummary | null;
    lotNumber: string;
    expiryDate: Timestamp;
    quantity: number;
    costPrice?: number;
    batchId: string;
    createdAt: Timestamp;
}

export interface ProductSaleHistoryItem {
    saleId: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    paymentMethod: PaymentMethod;
    createdAt: Timestamp;
}

export interface ProductInvoiceHistoryItem {
    id: string;
    invoiceNumber: string;
    invoiceDate: Timestamp;
    totalAmount: number;
    hasInvoice: boolean;
    fileUrl?: string;
    supplier: Pick<Supplier, 'id' | 'name'>;
    quantityReceived: number;
    lastReceivedAt: Timestamp;
}

export interface ProductDetail
    extends Omit<ProductWithCategory, 'suppliers' | 'lastCostPriceBySupplier'> {
    stock: number;
    suppliers: SupplierSummary[];
}

export type InventoryEntrySource = 'invoice' | 'direct';

export interface InventoryEntry {
    id: string;
    invoiceId?: string;
    supplierId: string;
    source?: InventoryEntrySource;
    notes?: string;
    productIds?: string[];
    items: InventoryEntryItem[];
    /**
     * Llave con la que la caja registró la partida (SPEC 55). Un reintento solo
     * reconoce como suya una entrada con su misma llave o sin llave.
     */
    idempotencyKey?: string;
    /**
     * Cancelación con contramovimiento (SPEC 58): las piezas se restaron de sus
     * lotes con movimientos `entry_cancel`. La entrada no se borra.
     */
    cancelledAt?: Timestamp;
    cancelledBy?: string;
    cancelReason?: string;
    createdAt: Timestamp;
    createdBy: string;
    updatedAt: Timestamp;
    updatedBy: string;
}

export interface InventoryEntryItemWithProduct extends InventoryEntryItem {
    product: ProductWithCategory;
}

export interface InventoryEntryWithDetails extends Omit<InventoryEntry, 'items'> {
    supplier: Supplier;
    invoice: InvoiceSummary | null;
    items: InventoryEntryItemWithProduct[];
}

export type PointOrderStatus =
    | 'created'
    | 'at_terminal'
    | 'processed'
    | 'action_required'
    | 'failed'
    | 'refunded'
    | 'expired'
    | 'canceled';

/**
 * Desglose de impuestos de una partida. Los importes son en pesos y cumplen
 * `base + ivaAmount + iepsAmount === importe cobrado` (ver `utils/taxes.ts`).
 */
export interface SaleItemTaxes {
    base: number;
    ivaRate: number;
    ivaAmount: number;
    iepsRate: number;
    iepsAmount: number;
}

export interface SaleTaxSummary {
    base: number;
    ivaTotal: number;
    iepsTotal: number;
    taxTotal: number;
    /** `base + taxTotal`; coincide con el total cobrado de la venta. */
    total: number;
}

/**
 * Lo que toda partida de venta tiene, venda mercancía o servicio: cantidad,
 * precio, descuento e impuestos. Lo específico de cada naturaleza vive en
 * `SaleProductItem` / `SaleServiceItem`.
 */
export interface SaleItemCommon {
    quantity: number;
    unitPrice: number;
    discountAmount: number;
    subtotal: number;
    /** Parte del descuento a nivel venta prorrateada a esta partida. */
    saleDiscountShare?: number;
    /** Importe realmente cobrado por la partida (impuestos incluidos). */
    netAmount?: number;
    /** Ausente en ventas anteriores al desglose de impuestos. */
    taxes?: SaleItemTaxes;
}

/** Partida de mercancía: descuenta lotes y tiene costo de venta (COGS). */
export interface SaleProductItem extends SaleItemCommon {
    /**
     * Discriminante de la unión. Los documentos anteriores a los servicios no lo
     * tienen: al leer Firestore se resuelve con `saleItemKind(item)`
     * (`kind ?? 'product'`), nunca leyendo `item.kind` a secas.
     */
    kind: 'product';
    productId: string;
    productName: string;
    /**
     * Precio de catálogo al registrar la venta, guardado **solo cuando difiere**
     * del cobrado (`unitPrice`). Una venta sin conexión se tarifa con el precio
     * del momento; si el catálogo cambió entre medias, esto deja la divergencia
     * auditable en vez de invisible.
     */
    catalogUnitPrice?: number;
    /**
     * Costo de la mercancía vendida (COGS) tomado del `costPrice` de los lotes
     * asignados al momento de la venta. `null` cuando algún lote no tenía costo
     * capturado: así el reporte de margen distingue "sin costo" de "costo cero".
     */
    costAmount?: number | null;
    batchAllocations: Array<{
        batchId: string;
        quantity: number;
    }>;
    /**
     * Piezas cobradas en una venta offline que el servidor no tenía en ningún
     * lote vendible (SPEC 52). `batchAllocations` suma `quantity − stockShortfall`;
     * ausente cuando se asignó todo.
     */
    stockShortfall?: number;
    /**
     * Partida vendida por caja completa (SPEC 46). `quantity` sigue en **piezas**
     * (`boxes × piecesPerBox`) y `unitPrice` es el precio efectivo por pieza
     * (`boxPrice / piecesPerBox`, sin redondear), así `unitPrice × quantity`
     * sigue siendo el subtotal para quien lo lea. Esto es solo para mostrar:
     * `boxPrice` es lo cobrado por caja y `catalogUnitPrice`, cuando aparece en
     * una partida por caja, es el `boxPrice` del catálogo.
     */
    saleUnit?: SaleItemBoxUnit;
    /**
     * Parte de `discountAmount` que aportó un cupón de alcance `product`
     * (SPEC 47). Calculada en el servidor con tope en lo que mandó la caja; no
     * cuenta para el tope del 20 % del descuento manual.
     */
    coupon?: SaleItemCoupon;
    /**
     * Promoción aplicada a la partida, con **copia de la regla** (mismo criterio
     * que las tasas guardadas en `taxes`): la devolución recalcula el reembolso
     * con la regla vigente al vender, no con la del catálogo de hoy.
     * `discountAmount` de la partida sigue siendo el total (promo + manual).
     */
    promotion?: SaleItemPromotion;
}

export interface SaleItemBoxUnit {
    type: 'box';
    boxes: number;
    piecesPerBox: number;
    /** Precio cobrado por caja. */
    boxPrice: number;
}

export interface SaleItemCoupon {
    couponId: string;
    discountAmount: number;
}

export type PromotionType = 'tiered' | 'nxm' | 'percent';

/**
 * Regla de una promoción. **Inmutable** una vez creada: para cambiar un precio
 * se da de baja y se crea otra, así una venta offline hecha con la regla vieja
 * sigue validando al sincronizar.
 *
 * - `tiered`: precio por paquete (`{ quantity: 2, price: 60 }` = 2 por $60).
 *   Las piezas que no completan un paquete se cobran a precio unitario.
 * - `nxm`: lleva `buy`, paga `pay` (2x1 = `{ buy: 2, pay: 1 }`).
 * - `percent`: `percent`% de descuento a partir de `minQty` piezas.
 */
export type PromotionRule =
    | { type: 'tiered'; tiers: Array<{ quantity: number; price: number }> }
    | { type: 'nxm'; buy: number; pay: number }
    | { type: 'percent'; percent: number; minQty: number };

export interface SaleItemPromotion {
    promotionId: string;
    name: string;
    rule: PromotionRule;
    /** Parte de `discountAmount` que aportó la promoción (calculada en servidor). */
    discountAmount: number;
    /**
     * La venta llegó por `/sales/bulk` con la promo fuera de vigencia (reloj de
     * la caja mal, o sin red más allá del margen). Se aceptó —el cliente ya pagó
     * ese precio— y queda para revisión en vez de rechazarse.
     */
    outOfWindow?: true;
}

/**
 * Partida de servicio (consulta, procedimiento, otro): no toca inventario y su
 * comisión se acredita a un `ServiceProvider` del catálogo propio —un doctor que
 * **no** es usuario del sistema—, por eso `providerId` es un id de
 * `serviceProviders` y no un uid.
 */
export interface SaleServiceItem extends SaleItemCommon {
    /**
     * Precio del catálogo al registrar, cuando difiere del cobrado. Misma señal
     * auditable que en mercancía: deja rastro de que el POS tarifó distinto
     * (precio cambiado entre el cobro y el sync, o payload manipulado).
     */
    catalogUnitPrice?: number;
    kind: 'service';
    serviceId: string;
    serviceName: string;
    /** `null` cuando el servicio no exige quién lo realizó (`requiresPerformer: false`). */
    providerId: string | null;
    providerName: string | null;
    /** Porcentaje (0..100) congelado al cobrar; el catálogo puede cambiar después. */
    commissionRate: number;
    /** Importe de la comisión en pesos, ya calculado con `commissionRate`. */
    commissionAmount: number;
}

export type SaleLineItem = SaleProductItem | SaleServiceItem;

/**
 * Alias histórico de la partida de mercancía. Se conserva para no renombrar de
 * golpe cada uso; el flujo de venta con servicios (fase 2) migra a
 * `SaleLineItem`.
 */
export type SaleItem = SaleProductItem;

/**
 * Naturaleza de una partida leída de Firestore. Las ventas anteriores a los
 * servicios no guardaron `kind`: todas eran mercancía.
 */
export const saleItemKind = (
    item: { kind?: SaleLineItem['kind'] },
): SaleLineItem['kind'] => item.kind ?? 'product';

/** Estrecha una partida leída de Firestore a la variante de mercancía. */
export const isSaleProductItem = (item: SaleLineItem): item is SaleProductItem =>
    saleItemKind(item) === 'product';

/** Estrecha una partida leída de Firestore a la variante de servicio. */
export const isSaleServiceItem = (item: SaleLineItem): item is SaleServiceItem =>
    saleItemKind(item) === 'service';

/**
 * Nombre imprimible de la partida, sea mercancía o servicio. Existe porque el
 * ticket y la búsqueda de ventas no tienen por qué saber de qué naturaleza es
 * cada renglón, pero el campo se llama distinto en cada variante.
 */
export const saleItemName = (item: SaleLineItem): string =>
    isSaleServiceItem(item) ? item.serviceName : item.productName;

export interface PointPaymentSnapshot {
    orderId: string;
    paymentId: string | null;
    status: PointOrderStatus;
    amount: string;
    terminalId: string;
    externalReference: string;
    /** Comisión real (suma de `fee_details`, IVA incluido) que reportó Mercado Pago (SPEC 74). */
    fee?: number | null;
    /** `transaction_details.net_received_amount` de Mercado Pago (SPEC 74). */
    netReceived?: number | null;
}

/**
 * Venta **cobrada en la caja** que el backend no pudo registrar como venta: el
 * stock remoto no alcanzaba, el producto no existe allá, o el turno ya estaba
 * cerrado. El dinero entró y el movimiento no puede perderse, pero registrarla
 * en `sales` descuadraría el inventario, así que vive aquí hasta que alguien la
 * concilie a mano.
 */
export type UnreconciledSaleResolution = 'register' | 'discard';

export interface UnreconciledSale {
    /**
     * `<deviceId|cashierId>:<localId>` (SPEC 53). Los documentos anteriores usan
     * el `localId` solo y se listan y resuelven igual.
     */
    id: string;
    /** Id de la venta en el SQLite de la caja: la liga entre las dos bases. */
    localId: string;
    /** Caja que la cobró; `null` en POS viejos y documentos anteriores. */
    deviceId: string | null;
    /** Folio provisional con el que se imprimió el ticket (`PENDIENTE-…`). */
    localFolio: string | null;
    /** Motivo con el que el backend rechazó la venta. */
    reason: string;
    total: number;
    /** `CreateSalePayload` tal como se intentó registrar. */
    payload: Record<string, unknown>;
    cashierId: string;
    cashSessionId: string | null;
    /** Instante del cobro en la caja, no el del intento de sincronización. */
    occurredAt: Timestamp | null;
    resolvedAt: Timestamp | null;
    resolvedBy: string | null;
    /** Cómo se resolvió; `null` pendiente o resuelta antes de SPEC 53. */
    resolution: UnreconciledSaleResolution | null;
    resolutionReason: string | null;
    /** Venta creada al registrarla (`register`). */
    resolvedSaleId: string | null;
    createdAt: Timestamp;
}

/** Fila del listado: con nombres para que el panel no muestre uids. */
export interface UnreconciledSaleListItem extends UnreconciledSale {
    cashierName: string | null;
    deviceName: string | null;
}

export interface Sale {
    id: string;
    folio: string;
    /**
     * **Solo mercancía**, nunca ids de servicio: los reportes resuelven cada id
     * contra `products`, así que un id de servicio aquí los revienta.
     */
    productIds?: string[];
    /**
     * Mercancía y servicios en la misma venta. Las partidas anteriores a los
     * servicios no traen `kind`: hay que estrecharlas con `isSaleProductItem` /
     * `isSaleServiceItem`, nunca leyendo `item.kind` a secas.
     */
    items: SaleLineItem[];
    subtotal: number;
    discountTotal: number;
    total: number;
    /** `null` en ventas anteriores al desglose de impuestos. */
    taxSummary?: SaleTaxSummary | null;
    /** Total devuelto por devoluciones parciales; 0 si no hay devoluciones. */
    refundedTotal?: number;
    /** Suma de `costAmount` de las partidas; `null` si alguna no tiene costo. */
    costTotal?: number | null;
    /** Parte de `discountTotal` que vino de promociones; ausente sin promo. */
    promotionDiscountTotal?: number;
    /** Promociones aplicadas en la venta, para consultarlas sin recorrer partidas. */
    promotionIds?: string[];
    /** Alguna promo se aceptó fuera de vigencia (ver `SaleItemPromotion.outOfWindow`). */
    promotionReview?: true;
    /** Cupón aplicado (SPEC 47), con copia del descuento; ausente sin cupón. */
    coupon?: SaleCoupon;
    /** Descuento total del cupón (producto o venta); ausente sin cupón. */
    couponDiscountTotal?: number;
    /**
     * Venta offline aceptada con un cupón que no cumplía: fuera de vigencia a la
     * hora del cobro, sin usos disponibles, o que el servidor no conoce.
     */
    couponReview?: SaleCouponReview;
    /**
     * Faltante de stock de una venta offline (SPEC 52): se registró con lo que
     * había y el resto queda medido por partida. Ausente si no faltó nada.
     */
    stockReview?: SaleStockReview;
    /** Venta offline con productos o servicios inactivos (SPEC 52). */
    catalogReview?: SaleCatalogReview;
    /**
     * Venta offline registrada en un turno que ya estaba cerrado (SPEC 52): su
     * efectivo no está en el corte congelado, va en `CashSession.lateSales`.
     */
    lateSync?: true;
    paymentMethod: PaymentMethod;
    amountReceived: number | null;
    change: number | null;
    /**
     * Parte del total pagada en efectivo. En `cash` es el total; en `mixed` es
     * `total - cardAmount`; `null` en tarjeta y transferencia. Es lo que entra al
     * cajón, y no coincide con `amountReceived` cuando hubo cambio.
     */
    cashAmount?: number | null;
    /** Parte del total pagada con tarjeta (monto de la order Point). */
    cardAmount?: number | null;
    cardPaymentReference: string | null;
    pointPayment: PointPaymentSnapshot | null;
    cashSessionId: string | null;
    /** Quien **cobró** la venta (SPEC 54: el `soldBy` válido de la caja, o quien la subió). */
    cashierId: string;
    /** Quien subió la venta cuando no es quien la cobró (SPEC 54); ausente si es el mismo. */
    syncedBy?: string;
    /** Quien autorizó el descuento en la caja (SPEC 54); informativo. */
    discountAuthorizedBy?: string;
    customerId: string | null;
    customerName: string | null;
    prescription: SalePrescription | null;
    /** El cajero confirmó que la receta se retuvo (grupos I a III). */
    prescriptionRetained?: boolean;
    /** Grupos COFEPRIS presentes en la venta; vacío si nada era controlado. */
    controlledGroups?: ControlledGroup[];
    /**
     * Denormalizados del cobro de servicios. **Los calcula el servidor**: el
     * payload propone las partidas, el backend decide los totales. Ausentes en
     * las ventas anteriores a los servicios, que se leen como 100 % farmacia.
     */
    hasServices?: boolean;
    /** Ids de servicio de la venta; para `array-contains`. */
    serviceIds?: string[];
    /** Doctores con comisión en la venta; para `array-contains`. */
    providerIds?: string[];
    commissionTotal?: number;
    /** Comisión por doctor, ya sumada por partida. */
    commissionByProvider?: Record<string, number>;
    /**
     * Comisión por receta completa. Va aparte de `commissionTotal` (que es de la
     * rama de servicios); el doctor sí entra en `providerIds` para la nómina.
     */
    prescriptionCommission?: SalePrescriptionCommission | null;
    /** Σ del importe neto de las partidas de mercancía; `total` si no hubo servicios. */
    pharmacyTotal?: number;
    /** Σ del importe neto de las partidas de servicio; 0 si no hubo. */
    servicesTotal?: number;
    /**
     * Reparto del efectivo entre las dos ramas, con la regla **servicios
     * primero**: el efectivo cubre los servicios y lo que sobra es de farmacia.
     * Siempre suman `cashAmount ?? 0`.
     */
    pharmacyCashAmount?: number;
    servicesCashAmount?: number;
    billing: SaleBilling | null;
    invoiceStatus: 'pending' | null;
    voidedAt: Timestamp | null;
    voidedBy: string | null;
    /**
     * Motivo de la anulación (SPEC 62). Ausente en ventas vigentes y en las
     * anuladas antes de que fuera obligatorio.
     */
    voidReason?: string;
    /** Fecha de **recepción** en el servidor. */
    createdAt: Timestamp;
    /**
     * Fecha de negocio (SPEC 51): el `soldAt` de una venta offline cuando es
     * confiable; si no, `createdAt`. Es la que usan reportes de periodo,
     * `dailyStats`, el libro de controlados y FEFO. Las ventas anteriores no la
     * traen: léela con `saleBusinessAt(sale)`.
     */
    businessAt?: Timestamp;
    /** Hora del cobro que reportó la caja (solo offline); `null` si no vino. */
    soldAt?: Timestamp | null;
    /** `true` si `soldAt` se usó como fecha de negocio. */
    soldAtTrusted?: boolean;
    /**
     * Desfase del reloj de la caja contra el servidor al cobrar, en ms
     * (`servidor − local`, SPEC 65). Informativo; ausente si la caja no lo midió.
     */
    clockSkewMs?: number;
}

export interface SaleStockReviewItem {
    productId: string;
    /** Piezas cobradas. */
    requested: number;
    /** Piezas que sí salieron de lotes. */
    allocated: number;
    shortfall: number;
}

export interface SaleStockReview {
    items: SaleStockReviewItem[];
}

export interface SaleCatalogReview {
    /** Ids de productos y servicios que estaban inactivos al registrar. */
    inactive: string[];
}

/** Marcas de revisión de una venta offline (SPEC 52), para `GET /sales?review=`. */
export type SaleReviewKind = 'stock' | 'catalog' | 'late';

export const SALE_REVIEW_FILTERS: Record<SaleReviewKind, (sale: Sale) => boolean> = {
    stock: (sale) => Boolean(sale.stockReview?.items.length),
    catalog: (sale) => Boolean(sale.catalogReview?.inactive.length),
    late: (sale) => sale.lateSync === true,
};

/** Fecha de negocio de la venta, con la de recepción para las anteriores a SPEC 51. */
export const saleBusinessAt = (sale: Pick<Sale, 'createdAt' | 'businessAt'>): Timestamp =>
    sale.businessAt ?? sale.createdAt;

export type RefundMethod = 'cash' | 'card' | 'transfer';

export interface SaleReturnItem {
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    /** Importe devuelto por la partida, impuestos incluidos. */
    refundAmount: number;
    taxes: SaleItemTaxes;
    /** Lotes a los que se reingresó el stock (los originales de la venta). */
    batchAllocations: Array<{
        batchId: string;
        quantity: number;
    }>;
}

export interface PointRefundSnapshot {
    orderId: string;
    status: PointOrderStatus;
    amount: number;
}

export interface SaleReturn {
    id: string;
    folio: string;
    saleId: string;
    saleFolio: string;
    items: SaleReturnItem[];
    productIds: string[];
    refundTotal: number;
    refundMethod: RefundMethod;
    taxSummary: SaleTaxSummary;
    pointRefund: PointRefundSnapshot | null;
    reason: string;
    cashSessionId: string;
    createdBy: string;
    createdAt: Timestamp;
}

export interface ReceiptStore {
    name: string;
    rfc: string | null;
    address: string | null;
    phone: string | null;
    footer: string | null;
}

export interface ReceiptTaxLine {
    label: string;
    rate: number;
    amount: number;
}

export interface ReceiptLine {
    productName: string;
    quantity: number;
    unitPrice: number;
    discountAmount: number;
    amount: number;
    /** Nombre de la promoción aplicada; el recibo lo imprime en lugar de "Desc.". */
    promotionName?: string;
    /** Parte de `discountAmount` que vino de la promoción. */
    promotionDiscount?: number;
    /** Partida por caja: el ticket imprime "N cajas × M pzas" (SPEC 46). */
    saleUnit?: SaleItemBoxUnit;
    /**
     * Parte de `discountAmount` que vino del cupón (SPEC 47). En alcance
     * `product` se imprime en la partida; en alcance `sale` es la parte
     * prorrateada y el ticket la imprime una sola vez en los totales.
     */
    couponDiscount?: number;
}

export interface Receipt {
    kind: 'sale' | 'return';
    folio: string;
    issuedAt: Timestamp;
    store: ReceiptStore;
    lines: ReceiptLine[];
    subtotal: number;
    discountTotal: number;
    taxBase: number;
    taxes: ReceiptTaxLine[];
    total: number;
    paymentMethod: PaymentMethod | RefundMethod;
    amountReceived: number | null;
    change: number | null;
    /** Reparto del cobro mixto; `null` cuando no aplica. */
    cashAmount: number | null;
    cardAmount: number | null;
    cashierId: string;
    customerName: string | null;
    prescription: SalePrescription | null;
    /** El cajero confirmó que la receta se retuvo (grupos I a III). */
    prescriptionRetained?: boolean;
    /** Grupos COFEPRIS presentes en la venta; vacío si nada era controlado. */
    controlledGroups?: ControlledGroup[];
    billing: SaleBilling | null;
    /** Aviso legal/nota; en devoluciones incluye el folio de la venta original. */
    notes: string[];
    voided: boolean;
    /** Cupón de la venta: "Cupón CODIGO −$x" (SPEC 47). */
    coupon?: { code: string; scope: CouponScope; discountAmount: number };
}

export type CashAdjustmentStatus = 'pending' | 'approved' | 'rejected';

export interface CashSession {
    id: string;
    openedBy: string;
    /**
     * Rol de quien abrió el turno al abrirlo (SPEC 54). Con él, el tope de
     * descuento de una venta subida por otro usuario se mide con el rol de quien
     * cobró sin otra lectura. Ausente en turnos anteriores.
     */
    openedByRoleSlug?: string;
    openingAmount: number;
    /** Efectivo esperado **de farmacia**; el de servicios va aparte. */
    expectedCashAmount: number | null;
    /**
     * Efectivo esperado de la rama de servicios. El cajón es uno solo: el
     * conteo (`countedCashAmount`) y la diferencia se calculan contra la **suma**
     * de los dos esperados. Ausente en los turnos anteriores a los servicios.
     */
    expectedServicesCashAmount?: number | null;
    countedCashAmount: number | null;
    cashDifference: number | null;
    summary?: CashSessionSummary | null;
    closedBy: string | null;
    openedAt: Timestamp;
    closedAt: Timestamp | null;
    /** `true` si `|cashDifference| >= 0.01` al cerrar y el cierre no fue automático. */
    hasPendingAdjustment?: boolean;
    adjustmentStatus?: CashAdjustmentStatus | null;
    adjustmentReviewedBy?: string | null;
    adjustmentReviewedAt?: Timestamp | null;
    adjustmentNote?: string | null;
    /**
     * `true` si el turno se cerró solo por expiración de sesión (24:00 CDMX),
     * sin cajero presente.
     */
    autoClosedByExpiry?: boolean;
    /**
     * Cierre automático por expiración (SPEC 63): `true` junto con
     * `needsReview`. Nadie contó el cajón, así que un admin debe revisarlo.
     */
    autoClosed?: boolean;
    /** Autocierre sin arqueo pendiente de revisión (SPEC 63). */
    needsReview?: boolean;
    /**
     * Hora de apertura que reportó la caja, cuando es anterior a `openedAt` (la
     * de recepción) y creíble: no en el futuro, no más de 7 días atrás. Ausente
     * en turnos abiertos en línea o de un POS anterior. Solo la usa `createSale`
     * para juzgar si un `soldAt` es anterior a la apertura.
     */
    reportedOpenedAt?: Timestamp;
    /**
     * Arqueo de apertura (SPEC 63). `openingCounted` es lo que el cajero contó al
     * abrir y es el fondo del turno (`openingAmount` lo copia); `inheritedFloat`
     * lo que dejó el cierre anterior; `openingDifference = contado − heredado`.
     * Ausentes en turnos de un POS anterior.
     */
    openingCounted?: number;
    inheritedFloat?: number;
    openingDifference?: number;
    openingNote?: string;
    /**
     * Diferencia que encontró el turno **siguiente** al abrir con el fondo que
     * dejó este (SPEC 63): el faltante o sobrante es de este turno, no de aquel.
     */
    followingOpeningDifference?: number;
    /**
     * Ventas offline que llegaron con el turno ya cerrado (SPEC 52). El corte
     * congelado no las incluye: `cashTotal` es el efectivo que entró al cajón y
     * no está en `expectedCashAmount`.
     */
    lateSales?: { count: number; cashTotal: number };
}

/**
 * Lectura X: corte parcial que NO cierra el turno. Se guarda porque una lectura X
 * es un control (quién miró la caja y cuándo), no solo una impresión.
 */
export interface CashReading {
    id: string;
    folio: string;
    cashSessionId: string;
    summary: CashSessionSummary;
    expectedCashAmount: number;
    createdBy: string;
    createdAt: Timestamp;
}

export interface CashMethodTotals {
    count: number;
    total: number;
}

export interface CashMovementTotals {
    count: number;
    total: number;
}

export interface CashReturnTotals {
    count: number;
    total: number;
    /** Parte devuelta en efectivo, la única que sale del cajón. */
    cashTotal: number;
}

/**
 * Corte de la rama de servicios, **hermano** del corte de farmacia y no unos
 * campos sueltos: el cajón es uno solo, pero la farmacia quiere ver el dinero de
 * consultas y procedimientos aparte del de mercancía.
 *
 * Ausente en los cortes anteriores a los servicios y en los turnos donde no se
 * cobró ninguno.
 */
export interface CashServicesTotals {
    /** Ventas **con servicios** del turno (no partidas). */
    count: number;
    voidedCount: number;
    byMethod: {
        cash: CashMethodTotals;
        card: CashMethodTotals;
        transfer: CashMethodTotals;
        mixed: CashMethodTotals;
    };
    /** Σ del importe neto de las partidas de servicio. */
    total: number;
    commissionTotal: number;
    /** Efectivo de servicios que quedó en el cajón (abre en 0: el fondo es de farmacia). */
    cashInDrawer: number;
}

export interface CashSessionSummary {
    salesCount: number;
    voidedCount: number;
    returns?: CashReturnTotals;
    byMethod: {
        cash: CashMethodTotals;
        card: CashMethodTotals;
        transfer: CashMethodTotals;
        mixed: CashMethodTotals;
    };
    movements: {
        deposits: CashMovementTotals;
        withdrawals: CashMovementTotals;
        expenses: CashMovementTotals;
    };
    grandTotal: number;
    /** Efectivo esperado **de farmacia** (fondo inicial + ventas − movimientos − devoluciones). */
    cashInDrawer: number;
    /** Corte de servicios; solo presente si el turno cobró alguno. */
    services?: CashServicesTotals;
    /**
     * Efectivo de las ventas **no conciliadas pendientes** de este turno
     * (SPEC 53): se cobró y está en el cajón, pero no es una venta registrada.
     * Informativo: no entra a `cashInDrawer`. En un turno cerrado se calcula al
     * consultar (puede llegar una después del cierre); los cortes congelados
     * antes de SPEC 53 no lo traen.
     */
    unreconciledCash: number;
    /**
     * Retiros por pago a proveedor (SPEC 72). Ya van dentro de
     * `movements.withdrawals`: es un desglose, el esperado no cambia.
     */
    supplierPayments?: number;
    /**
     * Retiros por destino (SPEC 73), netos de cancelaciones. Ya van dentro de
     * `movements.withdrawals`; ausente si el turno no tuvo retiros con destino.
     */
    withdrawalsByDestination?: Record<CashWithdrawalDestination, number>;
}

export type PointOperatingMode = 'PDV' | 'STANDALONE' | 'UNDEFINED';

export interface PointDevice {
    id: string;
    posId: string | null;
    storeId: string | null;
    externalPosId: string | null;
    operatingMode: string;
}

export interface PointStore {
    id: string;
    name: string;
    externalId: string | null;
}

export interface PointPos {
    id: string;
    name: string;
    storeId: string;
    externalId: string | null;
    externalStoreId: string | null;
    status: string | null;
}

export interface PointOrder {
    id: string;
    status: PointOrderStatus;
    statusDetail: string | null;
    terminalId: string;
    amount: string;
    externalReference: string;
    paymentId: string | null;
    /** Id del pago en `/v1/payments` (`reference_id` de la orden), para leer su comisión. */
    paymentReferenceId?: string | null;
}

/* ── Cobro directo con tarjeta (sin venta) ─────────────────────────────── */

/**
 * Estado del cobro directo. Es un estado propio, no el de Mercado Pago: la
 * order Point tiene más estados de los que le importan a la caja, y el cobro
 * puede quedar `approved` aunque la order caduque después.
 */
export type DirectChargeStatus = 'pending' | 'approved' | 'failed' | 'canceled';

/** Cómo se cobró: terminal física (Point) o link de pago de Mercado Pago. */
export type DirectChargeChannel = 'point' | 'online';

/**
 * Cobro en línea (Checkout Pro). `initPoint` es el link que se comparte con el
 * cliente; `expiresAt` lo cierra para que un link viejo no cobre de nuevo.
 */
export interface OnlineChargeSnapshot {
    preferenceId: string;
    initPoint: string;
    sandboxInitPoint: string | null;
    paymentId: string | null;
    /** Estado crudo del pago en Mercado Pago (`approved`, `rejected`, …). */
    paymentStatus: string | null;
    externalReference: string;
    expiresAt: string | null;
}

/**
 * Cobro que NO corresponde a una venta de mostrador (servicio, abono, cobro de
 * terceros), por terminal Point o por link de pago. Vive en su propia colección
 * `directCharges`: no toca inventario, ni el corte de caja, ni los reportes de
 * ventas.
 */
export interface DirectCharge {
    id: string;
    folio: string;
    amount: number;
    concept: string;
    channel: DirectChargeChannel;
    status: DirectChargeStatus;
    /** Detalle del rechazo tal como lo reporta Mercado Pago. */
    statusDetail: string | null;
    /** Presente solo en cobros por terminal. */
    point: PointPaymentSnapshot | null;
    /** Presente solo en cobros en línea. */
    online: OnlineChargeSnapshot | null;
    cashierId: string;
    roleSlug: string | null;
    canceledBy: string | null;
    canceledAt: Timestamp | null;
    approvedAt: Timestamp | null;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export interface UserProfile {
    id: string;
    /** Nombre en minúsculas sin acentos, para búsqueda por prefijo (SPEC 10). */
    searchName?: string;
    email: string;
    displayName: string;
    roleId: string;
    /**
     * Copia de `Role.permissionsVersion` vigente cuando se sincronizaron los
     * claims de este usuario. El guard ya lee el perfil en cada request, así
     * que comparar contra el claim no cuesta lecturas extra.
     */
    permissionsVersion?: number;
    isActive: boolean;
    /**
     * Recibe el día 1 el correo con ventas y compras del mes anterior
     * (`monthlyAccountantReport`, SPEC 45). Solo cuenta si además el rol del
     * usuario concede `reportDownloads:read`; sin el campo equivale a `false`.
     */
    monthlyReportEmail?: boolean;
    createdAt: Timestamp;
}

export interface UserWithRole extends UserProfile {
    role: RoleSummary;
}

export interface AuthUser {
    uid: string;
    email: string;
    displayName: string;
    roleId: string;
    role: RoleSummary;
    permissions: RolePermission[];
}

/* ── Consultorio: pacientes, expediente clínico y agenda ───────────────── */

/**
 * Quién ejecuta la acción en el consultorio. Se propaga desde el controller
 * (`req.authUser`) porque la nota clínica y la cita guardan el nombre del doctor
 * denormalizado, no solo su uid.
 */
export interface ClinicActor {
    userId: string;
    displayName: string;
    roleSlug?: string | null;
}

export type PatientSex = 'male' | 'female' | 'other';

export type BloodType = 'A+' | 'A-' | 'B+' | 'B-' | 'AB+' | 'AB-' | 'O+' | 'O-';

export interface PatientEmergencyContact {
    name: string;
    phone: string;
    relationship?: string;
}

export interface Patient {
    id: string;
    /** Nombre en minúsculas sin acentos, para búsqueda por prefijo (SPEC 10). */
    searchName?: string;
    /** Folio de expediente visible al paciente: `EXP-000001`. */
    folio: string;
    firstName: string;
    lastName: string;
    /** `firstName lastName`, denormalizado para búsqueda y para pintar listas. */
    fullName: string;
    birthDate: Timestamp;
    sex: PatientSex;
    phone?: string;
    email?: string;
    /** CURP: identificador oficial mexicano, único cuando está presente. */
    curp?: string;
    bloodType?: BloodType;
    allergies: string[];
    chronicConditions: string[];
    /** Enlace opcional al cliente de la farmacia (`customers`) para facturación. */
    customerId?: string;
    address?: string;
    emergencyContact?: PatientEmergencyContact;
    notes?: string;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export type MedicalRecordType =
    | 'consultation'
    | 'followUp'
    | 'labResult'
    | 'imaging'
    | 'prescription'
    | 'note';

/** Signos vitales de la consulta. Todos opcionales: no toda nota los toma. */
export interface Vitals {
    heightCm?: number;
    weightKg?: number;
    temperatureC?: number;
    systolic?: number;
    diastolic?: number;
    heartRate?: number;
    respiratoryRate?: number;
    oxygenSaturation?: number;
    /** Calculado por el servidor a partir de peso y talla; no se acepta del cliente. */
    bmi?: number;
}

export interface MedicalRecordAttachment {
    id: string;
    storagePath: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    uploadedBy: string;
    uploadedAt: Timestamp;
}

export interface MedicalRecord {
    id: string;
    patientId: string;
    /** Denormalizado para listar sin resolver el paciente en cada fila. */
    patientName: string;
    doctorId: string;
    doctorName: string;
    appointmentId?: string;
    type: MedicalRecordType;
    visitedAt: Timestamp;
    chiefComplaint?: string;
    vitals?: Vitals;
    diagnosis?: string;
    treatment?: string;
    notes?: string;
    attachments: MedicalRecordAttachment[];
    createdBy: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export type AppointmentStatus =
    | 'scheduled'
    | 'confirmed'
    | 'in_progress'
    | 'completed'
    | 'cancelled'
    | 'no_show';

export interface Appointment {
    id: string;
    patientId: string;
    patientName: string;
    doctorId: string;
    doctorName: string;
    startAt: Timestamp;
    endAt: Timestamp;
    durationMinutes: number;
    reason?: string;
    status: AppointmentStatus;
    notes?: string;
    cancelReason?: string;
    /** Nota del expediente generada al cerrar la cita, si existe. */
    medicalRecordId?: string;
    createdBy: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/** Naturaleza del servicio que cobra la farmacia. */
export type ServiceType = 'consultation' | 'procedure' | 'other';

/**
 * Régimen de IVA del servicio. A diferencia del producto —que lo modela con dos
 * banderas (`hasIva`/`hasIvaZero`) que pueden contradecirse— aquí es un solo
 * valor: exento (sin IVA y sin derecho a acreditamiento, el caso de la consulta
 * médica), tasa 0% o tasa general 16%.
 */
export type ServiceTaxMode = 'exempt' | 'zero' | 'iva16';

/**
 * Promoción por cantidad sobre uno o más productos. La cantidad cuenta **por
 * producto** (no se mezclan marcas en un mismo paquete). Ver
 * `utils/promotions.ts` para el cálculo.
 */
export interface Promotion {
    id: string;
    name: string;
    description?: string;
    rule: PromotionRule;
    productIds: string[];
    startsAt: Timestamp;
    endsAt: Timestamp | null;
    isActive: boolean;
    /** Se sella al desactivar; fija el fin de vigencia para ventas offline. */
    deactivatedAt: Timestamp | null;
    createdBy: string;
    updatedBy: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

export type CouponScope = 'product' | 'sale';

/** `amount` en pesos; en alcance `product` es por pieza. */
export type CouponDiscount =
    | { type: 'percent'; percent: number }
    | { type: 'amount'; amount: number };

/**
 * Cupón de descuento (SPEC 47). El id del documento **es** el código
 * normalizado (mayúsculas, `[A-Z0-9-]{4,20}`): único y no reciclable. `scope`,
 * `discount` y `productIds` son inmutables, igual que la regla de una promoción,
 * para que una venta offline valide al sincronizar.
 */
export interface Coupon {
    id: string;
    code: string;
    name: string;
    scope: CouponScope;
    /** 1–50 en alcance `product`; vacío en `sale`. */
    productIds: string[];
    discount: CouponDiscount;
    /** Solo en alcance `sale`; `null` sin mínimo. */
    minPurchase: number | null;
    startsAt: Timestamp;
    endsAt: Timestamp | null;
    maxUses: number | null;
    usedCount: number;
    isActive: boolean;
    deactivatedAt: Timestamp | null;
    createdBy: string;
    updatedBy: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/** Cupón como lo devuelve la API: mismas llaves, fechas en ISO. */
export type CouponDto = Omit<
    Coupon,
    'startsAt' | 'endsAt' | 'deactivatedAt' | 'createdAt' | 'updatedAt'
> & {
    startsAt: string;
    endsAt: string | null;
    deactivatedAt: string | null;
    createdAt: string;
    updatedAt: string;
};

/** Copia del cupón guardada en la venta. */
export interface SaleCoupon {
    couponId: string;
    code: string;
    name: string;
    scope: CouponScope;
    discount: CouponDiscount;
    /** Descuento total que aportó el cupón en esta venta. */
    discountAmount: number;
}

export interface SaleCouponReview {
    /**
     * `out_of_window`: fuera de vigencia a la hora del cobro; `over_limit`: ya
     * sin usos; `not_found`: el código no existe en el servidor (el descuento
     * se trató como manual).
     */
    reason: 'out_of_window' | 'over_limit' | 'not_found';
    code: string;
}

/**
 * Desempeño de una promoción (`GET /promotions/:id/performance`). **Contrato
 * compartido con el admin**: no renombrar campos. Fechas en ISO y dinero en
 * pesos; los agregados se suman en centavos.
 */
export interface PromotionPerformance {
    promotionId: string;
    name: string;
    startsAt: string;
    endsAt: string | null;
    /** `min(endsAt, deactivatedAt, ahora)`. */
    effectiveEnd: string;
    /** Días entre `startsAt` y `effectiveEnd`, a 2 decimales y mínimo 1. */
    daysActive: number;
    salesCount: number;
    unitsSold: number;
    /** Solo la parte de la promoción (`SaleItemPromotion.discountAmount`). */
    discountTotal: number;
    /** `subtotal − discountAmount` de las partidas con la promo. */
    netRevenue: number;
    /** `null` si alguna partida no tiene costo capturado. */
    costTotal: number | null;
    grossProfit: number | null;
    unitsPerDayDuring: number;
    baseline: { days: number; unitsSold: number; unitsPerDay: number };
    /** `null` si antes de la promo no se vendía nada (no hay contra qué comparar). */
    liftPercent: number | null;
    byProduct: Array<{
        productId: string;
        productName: string;
        unitsSold: number;
        discountTotal: number;
        netRevenue: number;
    }>;
}

/**
 * Lote por caducar que conviene mover con una promoción
 * (`GET /promotions/suggestions/expiring`). Contrato compartido con el admin.
 */
export interface ExpiringPromotionSuggestion {
    productId: string;
    productName: string;
    categoryId: string;
    salePrice: number;
    lotNumber: string;
    expiryDate: string;
    daysToExpiry: number;
    /** Piezas que le quedan al lote. */
    quantity: number;
    hasActivePromotion: boolean;
    suggestedRule: { type: 'percent'; percent: number; minQty: 1 };
}

/**
 * Servicio que la farmacia cobra en la misma venta que la mercancía: consulta,
 * procedimiento u otro concepto.
 *
 * No tiene `stock`, `minStock`, `controlledGroup` ni `costPrice` **a propósito**:
 * un servicio no se recibe en una entrada de inventario ni se agota, y su corte
 * se lleva aparte del de mercancía.
 */
export interface PharmacyService {
    id: string;
    /** Clave corta con la que la caja lo busca; única en la colección. */
    code: string;
    name: string;
    description?: string;
    serviceType: ServiceType;
    /** Precio al público con impuesto **incluido**, igual criterio que `Product.salePrice`. */
    price: number;
    taxMode: ServiceTaxMode;
    hasIeps: boolean;
    /** Tasa de IEPS como fracción (0.08 = 8%), no como porcentaje. */
    iepsRate?: number;
    /** Porcentaje 0..100 que se le acredita a quien realiza el servicio; 0 = sin comisión. */
    commissionRate: number;
    /** `true` ⇒ al cobrarlo es obligatorio elegir el `ServiceProvider` que lo realizó. */
    requiresPerformer: boolean;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    createdBy: string;
    updatedBy: string;
}

/**
 * Quien realiza un servicio y cobra la comisión: el "doctor" del catálogo.
 *
 * **No es un usuario del sistema**: no tiene uid, ni rol, ni acceso. La farmacia
 * le acredita comisiones sin darle de alta en Firebase Auth, que es justo lo que
 * hacía inviable reutilizar `users` para esto.
 */
export interface ServiceProvider {
    id: string;
    name: string;
    /** Cédula profesional mexicana: 6 a 8 dígitos, la misma validación que la receta. */
    license?: string;
    /** Porcentaje 0..100 por omisión; **el servicio manda** si define el suyo. */
    defaultCommissionRate?: number;
    /** Porcentaje 0..100 por receta completa; sin valor aplica 5 (`sales.service.ts`). */
    prescriptionCommissionRate?: number;
    isActive: boolean;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/**
 * Salud de cajas. Contrato compartido con el POS y el admin, que se implementan
 * en paralelo: **no cambiar la forma** sin moverlos a los tres a la vez. Todas
 * las fechas viajan como string ISO; en Firestore solo `receivedAt`,
 * `createdAt` y `completedAt` son `Timestamp` (los que el servidor estampa y
 * por los que se ordena). Las fechas que manda la caja se guardan tal cual:
 * vienen de su reloj y el servidor no tiene con qué corregirlas.
 */
export type PosBlockerKind = 'cashSession' | 'product';

export interface PosBlocker {
    kind: PosBlockerKind;
    localId: string;
    remoteId: string | null;
    label: string;
    error: string | null;
    missingLocally: boolean;
}

export interface PosBlockedSale {
    localId: string;
    folio: string;
    total: number;
    createdAt: string;
    cashSessionId: string | null;
    pushError: string;
    waitingFor: 'turno' | 'catalogo' | 'servidor' | null;
    blockers: PosBlocker[];
}

export interface PosDiagnosticsInput {
    deviceId: string;
    deviceName: string;
    appVersion: string;
    platform: string;
    generatedAt: string;
    pendingSalesCount: number;
    blockedSales: PosBlockedSale[];
    blockedCashSessions: Array<{
        localId: string;
        remoteId: string | null;
        openedAt: string;
        openedByLabel: string | null;
        pushError: string | null;
        closePushError: string | null;
    }>;
    unsyncedProducts: Array<{
        localId: string;
        name: string;
        pushError: string | null;
        catalogPushError: string | null;
        /** Ausentes en cajas sin actualizar y en snapshots viejos. */
        sku?: string | null;
        barcode?: string | null;
        /** Existencias locales del producto (lo que no ha subido). */
        stock?: number | null;
        createdAt?: string | null;
    }>;
    recentSyncRuns: Array<{
        entity: string;
        direction: string;
        status: string;
        errorMessage: string | null;
        startedAt: string;
    }>;
    syncLog: Array<{
        at: string;
        level: 'info' | 'warn' | 'error';
        entity: string;
        message: string;
        ref: string | null;
    }>;
    /**
     * Turno abierto en la caja; `null` sin turno. Ausente en cajas con un POS
     * anterior a SPEC 44: esas no reciben aviso de silencio.
     */
    openCashSessionId?: string | null;
    /**
     * Última copia local de rutina de la base de la caja (ISO), `null` si no hay
     * ninguna. Ausente en cajas anteriores a SPEC 37; al leer se normaliza a `null`.
     */
    lastLocalBackupAt?: string | null;
    /**
     * Desfase del reloj de la caja en ms (SPEC 65): servidor − caja, positivo si
     * la caja va atrasada. Ausente en cajas anteriores; al leer se normaliza a `null`.
     */
    clockSkewMs?: number | null;
    /**
     * Muestra diaria del stock local (SPEC 67). Solo viaja en la entrada: el
     * snapshot guarda `stockDrift`, no la muestra.
     */
    stockSample?: PosStockSampleItem[];
    /** Último error del actualizador automático (SPEC 67); `null` si no hubo. */
    updateError?: string | null;
    /** Última revisión de actualizaciones (reloj de la caja). */
    updateCheckedAt?: string | null;
}

export interface PosStockSampleItem {
    /** Id remoto del producto (Firestore). */
    productId: string;
    localStock: number;
}

/** Un producto con stock distinto en la caja y en el servidor (SPEC 67). */
export interface PosStockDivergence {
    productId: string;
    /** `null` si el producto ya no existe en el servidor. */
    name: string | null;
    local: number;
    /** `products.totalStock`; `null` si el producto ya no existe. */
    server: number | null;
}

/** Resultado de comparar la muestra de stock de la caja con el servidor (SPEC 67). */
export interface PosStockDrift {
    /** Cuándo comparó el servidor (ISO, hora del servidor). */
    checkedAt: string;
    /** Productos comparados. */
    compared: number;
    /** Hasta 50 productos divergentes, en el orden de la muestra. */
    diverging: PosStockDivergence[];
}

export type PosCommandType =
    | 'retrySale'
    | 'retryCashSession'
    | 'retryProduct'
    | 'sendSaleToUnreconciled';

export type PosCommandStatus = 'pending' | 'done' | 'failed';

export interface PosCommand {
    id: string;
    deviceId: string;
    type: PosCommandType;
    targetLocalId: string;
    note: string | null;
    status: PosCommandStatus;
    createdBy: string;
    /**
     * Nombre de quien creó el comando, resuelto al leer (no se guarda): el panel
     * mostraba el uid. `null` si el usuario ya no existe.
     */
    createdByName?: string | null;
    createdAt: string;
    completedAt: string | null;
    result: string | null;
}

export interface PosDiagnosticsSnapshot extends Omit<PosDiagnosticsInput, 'stockSample'> {
    /**
     * Última comparación de stock (SPEC 67), arrastrada entre reportes hasta la
     * siguiente muestra. `null` si la caja nunca mandó una (POS viejo).
     */
    stockDrift?: PosStockDrift | null;
    /** Versión menor a `POS_MIN_VERSION` (SPEC 67); calculado al leer, no se guarda. */
    belowMinVersion?: boolean;
    receivedAt: string;
    reportedBy: string;
    /** Nombre del cajero que reportó, resuelto al leer. `null` si ya no existe. */
    reportedByName?: string | null;
    /**
     * Cuándo se avisó por correo que la caja dejó de reportar (ISO), o `null`.
     * Cada reporte nuevo lo limpia, así que una caída posterior vuelve a avisar.
     */
    silenceAlertedAt: string | null;
    pendingCommands: number;
}

/* ── Nómina quincenal (SPEC 68) ────────────────────────────────────────── */

export type PayrollMemberKind = 'doctor' | 'employee';

/** Día de la semana ISO: 1 = lunes … 7 = domingo. */
export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface PayScheduleDay {
    weekday: IsoWeekday;
    /** `HH:mm` en `REPORTS_TIME_ZONE`; de referencia, el día se paga completo. */
    start: string;
    end: string;
    breakMinutes: number;
    /** Pesos por día trabajado. */
    dailyPay: number;
}

export interface PayRules {
    /** Un día que no está aquí no es laborable. */
    schedule: PayScheduleDay[];
    /** Festivo no trabajado en día laborable: siempre paga `dailyPay` (SPEC 68, Decisión 4). */
    holidayPolicy: { workedMultiplier: number };
}

/** Unión discriminada por `type`; cada spec agrega su variante. */
export type VariablePayComponent =
    | { type: 'serviceCommissions' }
    /** % de las ventas de farmacia que cobró el empleado, menos sus devoluciones (SPEC 71). */
    | { type: 'salesPercent'; rate: number };

export interface PayrollMember {
    id: string;
    name: string;
    kind: PayrollMemberKind;
    /** Obligatorio en `doctor`: de ahí salen sus comisiones. */
    serviceProviderId: string | null;
    /** Uid del usuario del sistema; obligatorio en `employee`, `null` en `doctor` (SPEC 71). */
    userId: string | null;
    /** `null` = sin base por día; solo cobra su pago variable. */
    payRules: PayRules | null;
    variablePay: VariablePayComponent[];
    isActive: boolean;
    createdAt: Timestamp;
    createdBy: string;
    updatedAt: Timestamp;
    updatedBy: string;
}

export type HolidaySource = 'lft' | 'manual';

export interface HolidayDay {
    date: string;
    name: string;
    source: HolidaySource;
}

export interface HolidayCalendar {
    year: number;
    days: HolidayDay[];
    /** `false` = no hay documento: son los días LFT calculados, sin escribir. */
    persisted: boolean;
}

/* ── Quincena de nómina (SPEC 69) ──────────────────────────────────────── */

export type PayrollDayStatus = 'absent' | 'worked';

export interface PayrollDayOverride {
    status: PayrollDayStatus;
    note: string | null;
    by: string;
    byLabel: string;
    at: Timestamp;
}

export type PayrollAdjustmentKind = 'bonus' | 'deduction' | 'advance';

export interface PayrollAdjustment {
    id: string;
    kind: PayrollAdjustmentKind;
    concept: string;
    /** Positivo; el signo sale de `kind` (el bono suma, descuento y anticipo restan). */
    amount: number;
    note: string | null;
    by: string;
    byLabel: string;
    at: Timestamp;
}

/** `payrollPeriods/{memberId}_{startYmd}`: excepciones y ajustes; nace con la primera. */
export interface PayrollPeriodDoc {
    memberId: string;
    startYmd: string;
    endYmd: string;
    status: 'open' | 'paid';
    dayOverrides: Record<string, PayrollDayOverride>;
    adjustments: PayrollAdjustment[];
    activePaymentId: string | null;
    updatedAt: Timestamp;
}

/* ── Pago de la quincena (SPEC 70) ─────────────────────────────────────── */

/**
 * `payrollPayments/{id}`: foto inmutable de lo pagado. Solo cambian los campos
 * de anulación.
 */
export interface PayrollPayment {
    id: string;
    memberId: string;
    memberName: string;
    kind: PayrollMemberKind;
    serviceProviderId: string | null;
    userId: string | null;
    startYmd: string;
    endYmd: string;
    /** Reglas y festivos usados: sustituyen al historial de reglas (SPEC 68). */
    payRules: PayRules | null;
    holidays: HolidayDay[];
    days: unknown[];
    variable: Array<{ type: string; amount: number; alreadyExpensed: boolean; detail: unknown }>;
    adjustments: Array<{
        id: string;
        kind: PayrollAdjustmentKind;
        concept: string;
        amount: number;
        note: string | null;
    }>;
    base: { daysWorked: number; toDate: number; projected: number };
    variableTotal: number;
    bonuses: number;
    deductions: number;
    advances: number;
    gross: number;
    cashToPay: number;
    expenseAmount: number;
    branch: CashBranch;
    cashSessionId: string | null;
    cashMovementId: string;
    accruedExpenseId: string | null;
    note: string | null;
    paidAt: Timestamp;
    paidBy: string;
    paidByLabel: string;
    status: 'paid' | 'voided';
    voidedAt: Timestamp | null;
    voidedBy: string | null;
    voidedByLabel: string | null;
    voidReason: string | null;
    reversalMovementId: string | null;
}
