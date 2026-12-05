import { PaymentMethod, SaleLineItem, saleItemKind } from '../types';
import { toCents } from './taxes';

/**
 * Aporte de una venta al agregado diario (`dailyStats`) por rama y forma de pago.
 *
 * Puro y en centavos enteros: lo usan las transacciones que crean y anulan
 * ventas (incremento ±), el recálculo desde las ventas (backfill y verificación
 * diaria) y nada más. Que sea una sola función es lo que mantiene el agregado y
 * su verificación de acuerdo.
 */

/** Campos de la venta que hacen falta; sirve igual con `Sale` que con el documento crudo. */
export interface SaleStatsSource {
    total: number;
    paymentMethod?: PaymentMethod | string;
    cashAmount?: number | null;
    cardAmount?: number | null;
    pharmacyTotal?: number;
    servicesTotal?: number;
    pharmacyCashAmount?: number;
    servicesCashAmount?: number;
    items?: ReadonlyArray<{ kind?: SaleLineItem['kind']; quantity?: number }>;
}

export const SALE_STATS_KEYS = [
    'pharmacyCents',
    'servicesCents',
    'pharmacyCashCents',
    'servicesCashCents',
    'pharmacyCardCents',
    'servicesCardCents',
    'productUnits',
    'serviceUnits',
] as const;

export type SaleStatsKey = (typeof SALE_STATS_KEYS)[number];
export type SaleStatsBreakdown = Record<SaleStatsKey, number>;

export const emptySaleStats = (): SaleStatsBreakdown => ({
    pharmacyCents: 0,
    servicesCents: 0,
    pharmacyCashCents: 0,
    servicesCashCents: 0,
    pharmacyCardCents: 0,
    servicesCardCents: 0,
    productUnits: 0,
    serviceUnits: 0,
});

/**
 * - Ramas: `pharmacyTotal` / `servicesTotal`; una venta anterior a los servicios
 *   es 100 % farmacia.
 * - Efectivo: el reparto congelado en la venta (`servicesCashAmount` /
 *   `pharmacyCashAmount`). Sin él se reparte con la regla del cobro: el efectivo
 *   cubre primero los servicios.
 * - Tarjeta: `cardAmount`; sin él, el total en `card` y lo que no cubrió el
 *   efectivo en `mixed`. Cubre lo que el efectivo no cubrió de los servicios y el
 *   resto es de farmacia.
 * - Transferencia: no suma ni a efectivo ni a tarjeta; queda como diferencia.
 */
export const saleStatsBreakdown = (sale: SaleStatsSource): SaleStatsBreakdown => {
    const totalCents = toCents(Number(sale.total ?? 0));
    const servicesCents = toCents(Number(sale.servicesTotal ?? 0));
    const pharmacyCents = toCents(Number(sale.pharmacyTotal ?? sale.total ?? 0));

    const saleCashCents = toCents(Number(
        sale.cashAmount ?? (sale.paymentMethod === 'cash' ? sale.total : 0),
    ));
    const servicesCashCents = sale.servicesCashAmount !== undefined
        ? toCents(Number(sale.servicesCashAmount))
        : Math.min(saleCashCents, servicesCents);
    const pharmacyCashCents = sale.pharmacyCashAmount !== undefined
        ? toCents(Number(sale.pharmacyCashAmount))
        : saleCashCents - servicesCashCents;

    let saleCardCents = 0;
    if (sale.cardAmount !== undefined && sale.cardAmount !== null) {
        saleCardCents = toCents(Number(sale.cardAmount));
    } else if (sale.paymentMethod === 'card') {
        saleCardCents = totalCents;
    } else if (sale.paymentMethod === 'mixed') {
        saleCardCents = Math.max(0, totalCents - saleCashCents);
    }
    const servicesCardCents = Math.min(
        saleCardCents,
        Math.max(0, servicesCents - servicesCashCents),
    );

    let productUnits = 0;
    let serviceUnits = 0;
    for (const item of sale.items ?? []) {
        const quantity = Number(item.quantity ?? 0);
        if (saleItemKind(item) === 'service') serviceUnits += quantity;
        else productUnits += quantity;
    }

    return {
        pharmacyCents,
        servicesCents,
        pharmacyCashCents,
        servicesCashCents,
        pharmacyCardCents: saleCardCents - servicesCardCents,
        servicesCardCents,
        productUnits,
        serviceUnits,
    };
};
