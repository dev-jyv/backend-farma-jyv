import { CashRegularization } from '../types';
import { db } from '../utils/firestore';

const collection = () => db().collection('cashRegularizations');

export const regularizationRef = (id?: string) =>
    (id ? collection().doc(id) : collection().doc());

const map = (doc: FirebaseFirestore.DocumentSnapshot): CashRegularization =>
    ({ id: doc.id, ...doc.data() }) as CashRegularization;

/** Consulta de la más reciente; aparte para leerla también dentro de una transacción. */
export const latestQuery = (): FirebaseFirestore.Query =>
    collection().orderBy('createdAt', 'desc').limit(1);

/** La regularización más reciente (SPEC 73); `null` si nunca se hizo. */
export const getLatest = async (): Promise<CashRegularization | null> => {
    const snapshot = await latestQuery().get();
    return snapshot.empty ? null : map(snapshot.docs[0]);
};
