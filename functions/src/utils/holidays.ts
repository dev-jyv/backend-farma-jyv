import { HolidayDay } from '../types';

const ymd = (year: number, month: number, day: number): string =>
    `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

/** Día del mes del `nth` lunes (1 = primero) de `month` (1..12). */
const nthMonday = (year: number, month: number, nth: number): number => {
    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0 = domingo
    const firstMonday = 1 + ((8 - firstWeekday) % 7);
    return firstMonday + 7 * (nth - 1);
};

/** Año de la última transmisión del Ejecutivo Federal (1 de octubre); se repite cada seis. */
const EXECUTIVE_TRANSFER_BASE_YEAR = 2024;

/**
 * Días de descanso obligatorio del art. 74 de la LFT para `year` (SPEC 68). Pura:
 * no lee nada. El día de elecciones no se calcula; el admin lo agrega a mano.
 */
export const lftHolidays = (year: number): HolidayDay[] => {
    const days: Array<[string, string]> = [
        [ymd(year, 1, 1), 'Año Nuevo'],
        [ymd(year, 2, nthMonday(year, 2, 1)), 'Día de la Constitución'],
        [ymd(year, 3, nthMonday(year, 3, 3)), 'Natalicio de Benito Juárez'],
        [ymd(year, 5, 1), 'Día del Trabajo'],
        [ymd(year, 9, 16), 'Día de la Independencia'],
        [ymd(year, 11, nthMonday(year, 11, 3)), 'Día de la Revolución'],
        [ymd(year, 12, 25), 'Navidad'],
    ];
    if (year >= EXECUTIVE_TRANSFER_BASE_YEAR && (year - EXECUTIVE_TRANSFER_BASE_YEAR) % 6 === 0) {
        days.push([ymd(year, 10, 1), 'Transmisión del Poder Ejecutivo Federal']);
    }
    return days
        .map(([date, name]) => ({ date, name, source: 'lft' as const }))
        .sort((a, b) => a.date.localeCompare(b.date));
};
