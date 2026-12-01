import { HolidayDay } from '../types';
import { db, now } from '../utils/firestore';

const collection = () => db().collection('holidayCalendars');

/** `null` si el año nunca se guardó. */
export const getHolidayCalendarDays = async (year: number): Promise<HolidayDay[] | null> => {
    const doc = await collection().doc(String(year)).get();
    return doc.exists ? ((doc.data()?.days ?? []) as HolidayDay[]) : null;
};

export const saveHolidayCalendar = async (
    year: number,
    days: HolidayDay[],
    userId: string,
): Promise<void> => {
    await collection().doc(String(year)).set({ year, days, updatedAt: now(), updatedBy: userId });
};
