import { PayrollMember } from '../types';
import { db } from '../utils/firestore';

export const payrollMembersCollection = () => db().collection('payrollMembers');

export const toPayrollMember = (doc: FirebaseFirestore.DocumentSnapshot): PayrollMember => {
    const data = doc.data() ?? {};
    return {
        id: doc.id,
        ...data,
        serviceProviderId: data.serviceProviderId ?? null,
        userId: data.userId ?? null,
        payRules: data.payRules ?? null,
        variablePay: data.variablePay ?? [],
    } as PayrollMember;
};

/** Lista completa: se esperan menos de 10 integrantes (1 lectura por integrante). */
export const listPayrollMembers = async (): Promise<PayrollMember[]> => {
    const snapshot = await payrollMembersCollection().get();
    return snapshot.docs
        .map(toPayrollMember)
        .sort((a, b) => a.name.localeCompare(b.name));
};

export const getPayrollMemberById = async (id: string): Promise<PayrollMember | null> => {
    const doc = await payrollMembersCollection().doc(id).get();
    return doc.exists ? toPayrollMember(doc) : null;
};
