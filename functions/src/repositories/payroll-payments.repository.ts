import { PayrollPayment } from '../types';
import { db } from '../utils/firestore';

export const payrollPaymentsCollection = () => db().collection('payrollPayments');

export const toPayrollPayment = (doc: FirebaseFirestore.DocumentSnapshot): PayrollPayment =>
    ({ id: doc.id, ...doc.data() } as PayrollPayment);

export const getPayrollPaymentById = async (id: string): Promise<PayrollPayment | null> => {
    const doc = await payrollPaymentsCollection().doc(id).get();
    return doc.exists ? toPayrollPayment(doc) : null;
};

/** Pagos de un integrante (activos y anulados), del más reciente al más viejo. */
export const listPayrollPayments = async (memberId: string): Promise<PayrollPayment[]> => {
    const snapshot = await payrollPaymentsCollection().where('memberId', '==', memberId).get();
    return snapshot.docs
        .map(toPayrollPayment)
        .sort((a, b) => b.paidAt.toMillis() - a.paidAt.toMillis());
};
