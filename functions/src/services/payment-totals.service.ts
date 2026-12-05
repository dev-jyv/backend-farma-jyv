import { fromCents } from '../utils/taxes';
import { addDaysYmd, getZonedYmd } from '../utils/timezone';
import * as dailyStatsRepo from '../repositories/daily-stats.repository';
import { DailyStats } from '../repositories/daily-stats.repository';
import { SALE_STATS_KEYS, emptySaleStats } from '../utils/sale-stats';

/**
 * Totales de cobro del periodo por rama (farmacia / consultorio) y forma de pago,
 * para la pestaña "Totales de venta" del dashboard.
 *
 * Sale del agregado diario (`dailyStats`), no de las ventas: una lectura por día
 * con ventas, así que un año cuesta ~365 lecturas y "desde el inicio" lo mismo
 * que días lleva abierto el negocio. El desglose lo calcula `saleStatsBreakdown`
 * dentro de la transacción de cada venta.
 *
 * Son ventas **brutas** por fecha de negocio (SPEC 51): las anuladas no cuentan y
 * las devoluciones no se restan, igual que el resto de `dailyStats`.
 */

export interface PaymentTotalsBranch {
    /** Importe neto de las partidas de la rama. */
    total: number;
    /** Efectivo que entró al cajón por la rama (regla "servicios primero"). */
    cash: number;
    /** Cobrado con tarjeta para la rama. */
    card: number;
    /** Transferencia y lo que no se puede atribuir: `total − cash − card`. */
    other: number;
    /** Unidades vendidas: Σ cantidad de las partidas de la rama. */
    units: number;
}

export interface PaymentTotalsReport {
    /** Rango efectivo, días locales inclusivos. `from` es `null` en "desde el inicio". */
    from: string | null;
    to: string;
    /** Primer día con ventas dentro del rango; `null` si no hubo ninguna. */
    firstSaleDay: string | null;
    salesCount: number;
    pharmacy: PaymentTotalsBranch;
    services: PaymentTotalsBranch;
    totals: Pick<PaymentTotalsBranch, 'total' | 'cash' | 'card' | 'other'>;
}

const branch = (totalCents: number, cashCents: number, cardCents: number, units: number) => ({
    total: fromCents(totalCents),
    cash: fromCents(cashCents),
    card: fromCents(cardCents),
    other: fromCents(Math.max(0, totalCents - cashCents - cardCents)),
    units,
});

/** Puro: suma los días del agregado. */
export const summarizePaymentTotals = (
    days: DailyStats[],
    range: { from: string | null; to: string },
): PaymentTotalsReport => {
    const sum = emptySaleStats();
    let salesCount = 0;
    let firstSaleDay: string | null = null;
    for (const day of days) {
        if (day.salesCount <= 0) continue;
        salesCount += day.salesCount;
        for (const key of SALE_STATS_KEYS) {
            sum[key] += day[key];
        }
        if (firstSaleDay === null || day.ymd < firstSaleDay) firstSaleDay = day.ymd;
    }

    const totalCents = sum.pharmacyCents + sum.servicesCents;
    const cashCents = sum.pharmacyCashCents + sum.servicesCashCents;
    const cardCents = sum.pharmacyCardCents + sum.servicesCardCents;
    return {
        from: range.from,
        to: range.to,
        firstSaleDay,
        salesCount,
        pharmacy: branch(
            sum.pharmacyCents,
            sum.pharmacyCashCents,
            sum.pharmacyCardCents,
            sum.productUnits,
        ),
        services: branch(
            sum.servicesCents,
            sum.servicesCashCents,
            sum.servicesCardCents,
            sum.serviceUnits,
        ),
        totals: {
            total: fromCents(totalCents),
            cash: fromCents(cashCents),
            card: fromCents(cardCents),
            other: fromCents(Math.max(0, totalCents - cashCents - cardCents)),
        },
    };
};

/**
 * `from` / `to` son días locales `YYYY-MM-DD`, inclusivos. Sin `from`: desde el
 * primer día registrado. Sin `to`: hasta hoy.
 */
export const getPaymentTotals = async (
    query: { from?: string; to?: string },
    now: Date = new Date(),
): Promise<PaymentTotalsReport> => {
    const to = query.to ?? getZonedYmd(now.getTime(), dailyStatsRepo.DAILY_STATS_TIME_ZONE);
    const from = query.from ?? null;
    const days = await dailyStatsRepo.listDailyStats(from ?? '0000-01-01', addDaysYmd(to, 1));
    return summarizePaymentTotals(days, { from, to });
};
