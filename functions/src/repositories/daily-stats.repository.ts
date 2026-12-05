import { FieldValue, Transaction } from 'firebase-admin/firestore';
import { db } from '../utils/firestore';
import { getZonedYmd } from '../utils/timezone';
import { SALE_STATS_KEYS, SaleStatsBreakdown, emptySaleStats } from '../utils/sale-stats';

/**
 * Agregado diario de ventas (`dailyStats/{ymd}`), en el día **local** de la
 * farmacia. Existe para que una serie larga (el año del tablero) cueste ~365
 * lecturas en vez de una por venta (~110k con 300 ventas al día).
 *
 * Se mantiene dentro de las transacciones que crean y anulan ventas, así que
 * nunca diverge de ellas por un fallo a medias. Solo cuenta ventas **no
 * anuladas**; las devoluciones no lo tocan (la serie del tablero tampoco las
 * resta). Importes en centavos enteros para que los incrementos no acumulen
 * error de coma flotante.
 *
 * Además del total, cada día lleva el desglose por rama (farmacia / consultorio)
 * y forma de pago, y las unidades vendidas de cada rama (`utils/sale-stats.ts`):
 * con eso la pestaña "Totales de venta" cubre un año o todo el histórico con una
 * lectura por día. Los días escritos antes del desglose no traen esos campos
 * hasta correr `npm run backfill:daily-stats`; se leen como cero.
 */
export const DAILY_STATS_TIME_ZONE = 'America/Mexico_City';

export interface DailyStats extends SaleStatsBreakdown {
    ymd: string;
    salesTotalCents: number;
    salesCount: number;
}

export const emptyDay = (ymd: string): DailyStats => ({
    ymd,
    salesTotalCents: 0,
    salesCount: 0,
    ...emptySaleStats(),
});

/** Campos numéricos del día, en el orden en que se comparan y se escriben. */
export const DAILY_STATS_NUMERIC_KEYS = [
    'salesTotalCents',
    'salesCount',
    ...SALE_STATS_KEYS,
] as const;

/** Suma una venta (ya desglosada) al día. Para el recálculo desde las ventas. */
export const addSaleToDay = (
    day: DailyStats,
    sale: { totalCents: number; breakdown: SaleStatsBreakdown },
): void => {
    day.salesTotalCents += sale.totalCents;
    day.salesCount += 1;
    for (const key of SALE_STATS_KEYS) {
        day[key] += sale.breakdown[key];
    }
};

export const sameDayStats = (a: DailyStats | null, b: DailyStats | null): boolean =>
    DAILY_STATS_NUMERIC_KEYS.every((key) => (a?.[key] ?? 0) === (b?.[key] ?? 0));

const collection = () => db().collection('dailyStats');

export const statsDayOf = (date: Date): string =>
    getZonedYmd(date.getTime(), DAILY_STATS_TIME_ZONE);

/**
 * Suma `delta` al día de la venta. Va **después** de las lecturas de la
 * transacción, como cualquier escritura. `merge` crea el documento del día en la
 * primera venta.
 */
export const applySaleDelta = (
    transaction: Transaction,
    sale: { createdAt: Date; totalCents: number; breakdown: SaleStatsBreakdown },
    direction: 1 | -1,
): void => {
    const ymd = statsDayOf(sale.createdAt);
    const breakdown = Object.fromEntries(
        SALE_STATS_KEYS.map((key) => [key, FieldValue.increment(direction * sale.breakdown[key])]),
    );
    transaction.set(
        collection().doc(ymd),
        {
            ymd,
            salesTotalCents: FieldValue.increment(direction * sale.totalCents),
            salesCount: FieldValue.increment(direction),
            ...breakdown,
            updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
    );
};

/** Días en `[fromYmd, toYmd)`; los días sin ventas simplemente no existen. */
export const listDailyStats = async (fromYmd: string, toYmd: string): Promise<DailyStats[]> => {
    const snapshot = await collection()
        .where('ymd', '>=', fromYmd)
        .where('ymd', '<', toYmd)
        .get();
    return snapshot.docs.map((doc) => {
        const data = doc.data();
        const day = emptyDay(String(data.ymd));
        for (const key of DAILY_STATS_NUMERIC_KEYS) {
            day[key] = Number(data[key] ?? 0);
        }
        return day;
    });
};

/**
 * Reemplaza el día completo; lo usa el backfill, que recalcula desde las ventas.
 * Los campos que no vengan se escriben en cero.
 */
export const setDay = async (
    stats: Pick<DailyStats, 'ymd'> & Partial<DailyStats>,
): Promise<void> => {
    await collection().doc(stats.ymd).set({
        ...emptyDay(stats.ymd),
        ...stats,
        updatedAt: FieldValue.serverTimestamp(),
    });
};
