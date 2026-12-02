import { PayrollPeriodDoc } from '../types';
import { db } from '../utils/firestore';

export const payrollPeriodsCollection = () => db().collection('payrollPeriods');

export const payrollPeriodId = (memberId: string, startYmd: string): string =>
    `${memberId}_${startYmd}`;

export const payrollPeriodRef = (memberId: string, startYmd: string) =>
    payrollPeriodsCollection().doc(payrollPeriodId(memberId, startYmd));

export const toPayrollPeriodDoc = (
    doc: FirebaseFirestore.DocumentSnapshot,
): PayrollPeriodDoc | null => {
    if (!doc.exists) {
        return null;
    }
    const data = doc.data() ?? {};
    return {
        ...data,
        status: data.status ?? 'open',
        dayOverrides: data.dayOverrides ?? {},
        adjustments: data.adjustments ?? [],
        activePaymentId: data.activePaymentId ?? null,
    } as PayrollPeriodDoc;
};

/** 1 lectura aunque no exista. */
export const getPayrollPeriodDoc = async (
    memberId: string,
    startYmd: string,
): Promise<PayrollPeriodDoc | null> =>
    toPayrollPeriodDoc(await payrollPeriodRef(memberId, startYmd).get());
