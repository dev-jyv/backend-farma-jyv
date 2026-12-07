import { CashRegularization } from '../types';
import { db } from '../utils/firestore';

const collection = () => db().collection('cashRegularizations');

export const regularizationRef = (id?: string) =>
    (id ? collection().doc(id) : collection().doc());

const map = (doc: FirebaseFirestore.DocumentSnapshot): CashRegularization =>
    ({ id: doc.id, ...doc.data() }) as CashRegularization;

/** La regularización más reciente (SPEC 73); `null` si nunca se hizo. */
export const getLatest = async (): Promise<CashRegularization | null> => {
    const snapshot = await collection().orderBy('createdAt', 'desc').limit(1).get();
    return snapshot.empty ? null : map(snapshot.docs[0]);
};

/** Regularización hecha sin turno abierto que aún espera al siguiente turno. */
export const getPendingForNextSession = async (): Promise<CashRegularization | null> => {
    const snapshot = await collection()
        .where('pendingForNextSession', '==', true)
        .limit(1)
        .get();
    return snapshot.empty ? null : map(snapshot.docs[0]);
};

export const markConsumed = async (id: string, nextSessionId: string): Promise<void> => {
    await collection().doc(id).update({ pendingForNextSession: false, nextSessionId });
};
