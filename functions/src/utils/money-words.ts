const UNITS = [
    '', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
    'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho',
    'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro',
    'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve',
];
const TENS = [
    '', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa',
];
const HUNDREDS = [
    '', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos',
    'setecientos', 'ochocientos', 'novecientos',
];

/** 0..999 en letra ("uno" sin apocopar; quien llama decide "un"). */
const belowThousand = (n: number): string => {
    if (n === 100) return 'cien';
    const hundreds = Math.floor(n / 100);
    const rest = n % 100;
    const parts: string[] = [];
    if (hundreds) parts.push(HUNDREDS[hundreds]);
    if (rest < 30) {
        if (rest) parts.push(UNITS[rest]);
    } else {
        const unit = rest % 10;
        const tens = TENS[Math.floor(rest / 10)];
        parts.push(unit ? `${tens} y ${UNITS[unit]}` : tens);
    }
    return parts.join(' ');
};

/** "uno" → "un" al final de un grupo que cuantifica (un mil, veintiún pesos). */
const apocope = (words: string): string =>
    words.replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un');

/** Entero 0..999,999,999 en letra. */
const integerWords = (n: number): string => {
    if (n === 0) return 'cero';
    const millions = Math.floor(n / 1_000_000);
    const thousands = Math.floor((n % 1_000_000) / 1000);
    const rest = n % 1000;
    const parts: string[] = [];
    if (millions) {
        parts.push(millions === 1 ? 'un millón' : `${apocope(belowThousand(millions))} millones`);
    }
    if (thousands) {
        parts.push(thousands === 1 ? 'mil' : `${apocope(belowThousand(thousands))} mil`);
    }
    if (rest) parts.push(belowThousand(rest));
    return parts.join(' ');
};

/**
 * Importe en letra al estilo de los recibos: "SIETE MIL SEISCIENTOS PESOS 00/100 M.N.".
 */
export const amountInWords = (amount: number): string => {
    const cents = Math.round(Math.abs(amount) * 100);
    const pesos = Math.floor(cents / 100);
    const words = apocope(integerWords(pesos));
    const unit = pesos === 1 ? 'PESO' : 'PESOS';
    const connector = pesos >= 1_000_000 && pesos % 1_000_000 === 0 ? ' DE' : '';
    const centavos = String(cents % 100).padStart(2, '0');
    return `${words.toUpperCase()}${connector} ${unit} ${centavos}/100 M.N.`;
};
