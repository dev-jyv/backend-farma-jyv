import { db } from '../utils/firestore';
import { toCents } from '../utils/taxes';
import { fromDate } from '../utils/firestore';
import { addDaysYmd, zonedStartOfDayMs } from '../utils/timezone';
import * as dailyStatsRepo from '../repositories/daily-stats.repository';
import {
    DailyStats,
    addSaleToDay,
    emptyDay,
    sameDayStats,
} from '../repositories/daily-stats.repository';
import { saleStatsBreakdown } from '../utils/sale-stats';
import {
    BUSINESS_DATE_EARLY_MARGIN_MS,
    BUSINESS_DATE_LATE_MARGIN_MS,
} from '../repositories/sales.repository';

/**
 * Día de la venta en `dailyStats`: su fecha de negocio (SPEC 51), igual que la
 * transacción que la suma. Las ventas anteriores no la traen y cuentan por
 * `createdAt`.
 */
const businessDayOf = (data: FirebaseFirestore.DocumentData): string =>
    dailyStatsRepo.statsDayOf((data.businessAt ?? data.createdAt).toDate());

/** Campos de la venta que lee el recálculo: los del día y los del desglose. */
const SALE_STATS_FIELDS = [
    'createdAt',
    'businessAt',
    'total',
    'voidedAt',
    'paymentMethod',
    'cashAmount',
    'cardAmount',
    'pharmacyTotal',
    'servicesTotal',
    'pharmacyCashAmount',
    'servicesCashAmount',
    'items',
] as const;

const addSaleDoc = (
    days: Map<string, DailyStats>,
    ymd: string,
    data: FirebaseFirestore.DocumentData,
): void => {
    const day = days.get(ymd) ?? emptyDay(ymd);
    addSaleToDay(day, {
        totalCents: toCents(Number(data.total ?? 0)),
        breakdown: saleStatsBreakdown({
            total: Number(data.total ?? 0),
            paymentMethod: data.paymentMethod,
            cashAmount: data.cashAmount,
            cardAmount: data.cardAmount,
            pharmacyTotal: data.pharmacyTotal,
            servicesTotal: data.servicesTotal,
            pharmacyCashAmount: data.pharmacyCashAmount,
            servicesCashAmount: data.servicesCashAmount,
            items: Array.isArray(data.items) ? data.items : [],
        }),
    });
    days.set(ymd, day);
};

/**
 * Recalcula `dailyStats` desde las ventas. Es la fuente de verdad contra la que
 * se verifica el agregado que mantienen las transacciones, y lo que el backfill
 * escribe para los días anteriores a que existiera.
 */
export const computeDailyStatsFromSales = async (): Promise<Map<string, DailyStats>> => {
    const snapshot = await db()
        .collection('sales')
        .select(...SALE_STATS_FIELDS)
        .get();

    const days = new Map<string, DailyStats>();
    for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.voidedAt) {
            continue;
        }
        addSaleDoc(days, businessDayOf(data), data);
    }
    return days;
};

export interface DailyStatsDiff {
    ymd: string;
    stored: DailyStats | null;
    expected: DailyStats | null;
}

/** Días donde lo guardado difiere de lo que dicen las ventas. Vacío = el agregado es fiel. */
export const diffDailyStats = async (): Promise<DailyStatsDiff[]> => {
    const expected = await computeDailyStatsFromSales();
    const stored = new Map(
        (await dailyStatsRepo.listDailyStats('0000-01-01', '9999-12-31')).map((day) => [
            day.ymd,
            day,
        ]),
    );

    const diffs: DailyStatsDiff[] = [];
    for (const ymd of new Set([...expected.keys(), ...stored.keys()])) {
        const want = expected.get(ymd) ?? null;
        const have = stored.get(ymd) ?? null;
        if (!sameDayStats(have, want)) {
            diffs.push({ ymd, stored: have, expected: want });
        }
    }
    return diffs.sort((a, b) => a.ymd.localeCompare(b.ymd));
};

/** Reescribe solo los días que difieren. Devuelve cuántos tocó. */
export const rebuildDailyStats = async (): Promise<number> => {
    const diffs = await diffDailyStats();
    for (const diff of diffs) {
        await dailyStatsRepo.setDay(
            diff.expected ?? emptyDay(diff.ymd),
        );
    }
    return diffs.length;
};

const sumSalesByDay = async (
    fromYmd: string,
    toYmd: string,
): Promise<Map<string, DailyStats>> => {
    // El rango de `createdAt` se extiende con los márgenes de la fecha de negocio:
    // una venta offline del periodo puede llegar hasta una semana después
    // (SPEC 51). El día exacto lo decide su fecha de negocio.
    const snapshot = await db()
        .collection('sales')
        .where(
            'createdAt',
            '>=',
            fromDate(new Date(
                zonedStartOfDayMs(fromYmd, dailyStatsRepo.DAILY_STATS_TIME_ZONE) -
                    BUSINESS_DATE_EARLY_MARGIN_MS,
            )),
        )
        .where(
            'createdAt',
            '<',
            fromDate(new Date(
                zonedStartOfDayMs(toYmd, dailyStatsRepo.DAILY_STATS_TIME_ZONE) +
                    BUSINESS_DATE_LATE_MARGIN_MS,
            )),
        )
        .select(...SALE_STATS_FIELDS)
        .get();
    const days = new Map<string, DailyStats>();
    for (const doc of snapshot.docs) {
        const data = doc.data();
        if (data.voidedAt) {
            continue;
        }
        const ymd = businessDayOf(data);
        if (ymd < fromYmd || ymd >= toYmd) {
            continue;
        }
        addSaleDoc(days, ymd, data);
    }
    return days;
};

/**
 * Compara `dailyStats` contra las ventas de los últimos `days` días locales
 * (incluido hoy). Cuesta una lectura por venta de esa ventana, no del histórico.
 */
export const diffRecentDailyStats = async (
    days = 7,
    today: Date = new Date(),
): Promise<DailyStatsDiff[]> => {
    const lastYmd = dailyStatsRepo.statsDayOf(today);
    const fromYmd = addDaysYmd(lastYmd, -(days - 1));
    const toYmd = addDaysYmd(lastYmd, 1);
    const expected = await sumSalesByDay(fromYmd, toYmd);
    const stored = new Map(
        (await dailyStatsRepo.listDailyStats(fromYmd, toYmd)).map((day) => [day.ymd, day]),
    );

    const diffs: DailyStatsDiff[] = [];
    for (const ymd of new Set([...expected.keys(), ...stored.keys()])) {
        const want = expected.get(ymd) ?? null;
        const have = stored.get(ymd) ?? null;
        if (!sameDayStats(have, want)) {
            diffs.push({ ymd, stored: have, expected: want });
        }
    }
    return diffs.sort((a, b) => a.ymd.localeCompare(b.ymd));
};

/**
 * Job diario: registra una alerta (`console.error`, severidad ERROR en Cloud
 * Logging, apta para una alerta basada en logs) por cada día con diferencia.
 */
export const checkDailyStatsIntegrity = async (
    days = 7,
    today: Date = new Date(),
): Promise<DailyStatsDiff[]> => {
    const diffs = await diffRecentDailyStats(days, today);
    for (const diff of diffs) {
        console.error(
            `ALERTA dailyStats: diferencia en ${diff.ymd}. ` +
                `Guardado: ${JSON.stringify(diff.stored)}; ` +
                `según ventas: ${JSON.stringify(diff.expected)}. ` +
                'Corregir con `npm run backfill:daily-stats`.',
        );
    }
    if (diffs.length === 0) {
        console.log(`dailyStats íntegro en los últimos ${days} días`);
    }
    return diffs;
};
