import { CashWithdrawalDestination, ExpenseCategory } from '../types';

/**
 * Categorías de gasto donde el motivo corto no basta y hay que describir en qué
 * se gastó. Vive aquí, y no dentro del esquema de alta, porque la corrección de
 * un gasto (`updateExpense`) tiene que aplicar **la misma** regla: si no, editar
 * un gasto a "Insumos" dejaría pasar algo que el alta habría rechazado.
 *
 * El POS replica esta lista en `shared/utils` / `electron/db/cash-movements.js`.
 */
export const EXPENSE_CATEGORIES_REQUIRING_DESCRIPTION: ReadonlySet<ExpenseCategory> = new Set<
    ExpenseCategory
>(['supplies', 'supplier', 'other']);

/**
 * Etiquetas de las categorías de gasto, en el orden en que se presentan en los
 * reportes: primero los fijos y grandes (nómina, renta), al final los cajones
 * abiertos. Vive aquí para que el correo, el PDF y el POS digan lo mismo.
 */
export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, string> = {
    salary: 'Nómina',
    rent: 'Renta',
    electricity: 'Luz',
    supplier: 'Proveedores',
    supplies: 'Insumos',
    food: 'Alimentos',
    contingency: 'Imprevistos',
    other: 'Otros',
};

/** Orden estable para las tablas de gasto (no alfabético: por peso esperado). */
export const EXPENSE_CATEGORY_ORDER: ExpenseCategory[] = [
    'salary',
    'rent',
    'electricity',
    'supplier',
    'supplies',
    'food',
    'contingency',
    'other',
];

/**
 * Versión del POS desde la cual el gasto `supplier` se rechaza (SPEC 72): el
 * pago a proveedor va por «Pagar a proveedor» y liquida la factura. Un POS sin
 * versión o anterior lo sigue mandando desde su cola; rechazarlo la trabaría,
 * así que se acepta con `review`.
 */
export const SUPPLIER_EXPENSE_BLOCKED_FROM_VERSION = '1.2.0';

export const SUPPLIER_EXPENSE_BLOCKED_MESSAGE =
    'Para pagar a un proveedor usa Pagar a proveedor';

/**
 * Versión del POS desde la cual un retiro sin `destination` se rechaza (SPEC 73).
 * Un POS anterior (o sin versión) lo sigue mandando desde su cola: se guarda
 * como `other` con `destinationDefaulted`, porque un 400 trabaría la cola.
 */
export const WITHDRAWAL_DESTINATION_REQUIRED_FROM_VERSION = '1.2.0';

export const WITHDRAWAL_DESTINATION_LABELS: Record<CashWithdrawalDestination, string> = {
    owner: 'Socio',
    bank: 'Banco',
    other: 'Otro',
};

/** Descripción del retiro que representa los abonos a proveedor regularizados. */
export const REGULARIZED_SUPPLIER_PAYMENTS_DESCRIPTION =
    'Pagos a proveedor regularizados (SPEC 72)';
