import { CardFeeRate, Sale, saleBusinessAt } from '../types';
import { fromCents, toCents } from './taxes';
import { APP_TIME_ZONE, getZonedYmd } from './timezone';

/**
 * Comisión de la terminal por cobro con tarjeta (SPEC 74).
 *
 * Se calcula **al leer**, nunca se guarda en la venta: corregir una tasa mal
 * capturada no obliga a recalcular ventas. Todo en centavos enteros.
 */

/** IVA de la comisión de la terminal. */
export const CARD_FEE_IVA_RATE = 0.16;

export type CardFeeSource = 'actual' | 'estimated' | 'none';

export interface SaleCardFee {
    baseCents: number;
    ivaCents: number;
    /** `actual`: la reportó Mercado Pago; `estimated`: con la tasa; `none`: sin tasa. */
    source: CardFeeSource;
}

export interface CardFeesSummary {
    base: number;
    iva: number;
    /** Parte de `base` calculada con la tasa configurada. */
    estimated: number;
    /** Parte de `base` que reportó Mercado Pago. */
    actual: number;
}

export interface CardFeesTally {
    summary: CardFeesSummary;
    /** Cobros con tarjeta cuya comisión salió de la tasa. */
    estimatedSales: number;
    /** Cobros con tarjeta sin tasa configurada: su comisión es 0. */
    unconfiguredSales: number;
}

/** Importe cobrado con tarjeta: el total en `card`, solo `cardAmount` en `mixed`. */
export const cardAmountCents = (
    sale: Pick<Sale, 'paymentMethod' | 'total' | 'cardAmount'>,
): number => {
    if (sale.paymentMethod === 'card') {
        return toCents(sale.total);
    }
    if (sale.paymentMethod === 'mixed') {
        return toCents(sale.cardAmount ?? 0);
    }
    return 0;
};

/**
 * Tasa vigente en un día local (`YYYY-MM-DD`): la de mayor `effectiveFrom` que no
 * lo rebase; entre dos con la misma fecha, la guardada después (una corrección).
 * Antes de la primera tasa se usa la primera (la venta sale estimada igual),
 * salvo en días que ya estaban cerrados cuando se guardó (`closedThroughAtSave`):
 * ahí no hay tasa y la venta sale sin comisión con su advertencia.
 */
export const rateForDay = (history: CardFeeRate[], ymd: string): CardFeeRate | null => {
    if (history.length === 0) {
        return null;
    }
    // `sort` es estable: a igual fecha conserva el orden de guardado.
    const ordered = [...history].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    let current: CardFeeRate | null = null;
    for (const entry of ordered) {
        if (entry.effectiveFrom <= ymd) {
            current = entry;
        }
    }
    // Antes de toda tasa: la primera que ya existía cuando ese día cerró (o que
    // se guardó con el día abierto). Una tasa posterior al cierre no lo cambia.
    return current ?? ordered.find((entry) =>
        !entry.closedThroughAtSave || ymd > entry.closedThroughAtSave) ?? null;
};

/**
 * Comisión de una venta. Una anulada no genera comisión; una cobrada por Point
 * con `fee` usa lo que reportó Mercado Pago. Ese `fee` se toma **con IVA
 * incluido** (así lo reporta Mercado Pago en México), y se separa al 16 %.
 */
export const saleCardFee = (
    sale: Pick<Sale, 'paymentMethod' | 'total' | 'cardAmount' | 'pointPayment' | 'voidedAt'
        | 'createdAt' | 'businessAt'>,
    history: CardFeeRate[],
): SaleCardFee => {
    const amountCents = sale.voidedAt ? 0 : cardAmountCents(sale);
    if (amountCents <= 0) {
        return { baseCents: 0, ivaCents: 0, source: 'none' };
    }

    const realFee = sale.pointPayment?.fee;
    if (typeof realFee === 'number' && Number.isFinite(realFee)) {
        const totalCents = toCents(realFee);
        const baseCents = Math.round(totalCents / (1 + CARD_FEE_IVA_RATE));
        return { baseCents, ivaCents: totalCents - baseCents, source: 'actual' };
    }

    const ymd = getZonedYmd(saleBusinessAt(sale).toMillis(), APP_TIME_ZONE);
    const rate = rateForDay(history, ymd);
    if (!rate) {
        return { baseCents: 0, ivaCents: 0, source: 'none' };
    }
    const baseCents = Math.round(amountCents * rate.rate / 100) + toCents(rate.fixedFee);
    const ivaCents = rate.ivaOnFee ? Math.round(baseCents * CARD_FEE_IVA_RATE) : 0;
    return { baseCents, ivaCents, source: 'estimated' };
};

/** Suma la comisión de un conjunto de ventas (las anuladas aportan 0). */
export const tallyCardFees = (
    sales: Parameters<typeof saleCardFee>[0][],
    history: CardFeeRate[],
): CardFeesTally => {
    let baseCents = 0;
    let ivaCents = 0;
    let estimatedCents = 0;
    let actualCents = 0;
    let estimatedSales = 0;
    let unconfiguredSales = 0;

    for (const sale of sales) {
        if (sale.voidedAt || cardAmountCents(sale) <= 0) {
            continue;
        }
        const fee = saleCardFee(sale, history);
        baseCents += fee.baseCents;
        ivaCents += fee.ivaCents;
        if (fee.source === 'actual') {
            actualCents += fee.baseCents;
        } else if (fee.source === 'estimated') {
            estimatedCents += fee.baseCents;
            estimatedSales += 1;
        } else {
            unconfiguredSales += 1;
        }
    }

    return {
        summary: {
            base: fromCents(baseCents),
            iva: fromCents(ivaCents),
            estimated: fromCents(estimatedCents),
            actual: fromCents(actualCents),
        },
        estimatedSales,
        unconfiguredSales,
    };
};

/** Avisos en español para el informe; vacío si todo es real o no hubo tarjeta. */
export const cardFeeWarnings = (tally: CardFeesTally): string[] => {
    const warnings: string[] = [];
    if (tally.unconfiguredSales > 0) {
        warnings.push(
            `Configura la comisión de tu terminal: ${tally.unconfiguredSales} cobro(s) con ` +
            'tarjeta no descuentan comisión, así que la utilidad sale más alta que la real.',
        );
    }
    if (tally.estimatedSales > 0) {
        warnings.push(
            `Comisión estimada con tasa configurada: ${tally.estimatedSales} cobro(s) con ` +
            'tarjeta no traen la comisión real de Mercado Pago.',
        );
    }
    return warnings;
};
