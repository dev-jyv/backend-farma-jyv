import {
    UnreconciledSupplierPaymentEmail,
    unreconciledSupplierPaymentSubject,
} from '../emails/unreconciled-supplier-payment.email';
import { sendReportEmail } from './email.service';

/**
 * Envío del aviso de abono a proveedor no conciliado (SPEC 72).
 *
 * Arrastra Resend y React Email: **solo se importa con `await import()`** desde
 * `invoices.service`. Lanza si algo falla; quien lo llama traga el error.
 */
export const sendUnreconciledSupplierPaymentAlert = async (input: {
    amount: number;
    invoiceNumber: string;
    supplierName: string;
    balance: number;
    paymentMethod: string;
    cashierLabel: string;
}): Promise<void> => {
    const paymentMethodLabel = input.paymentMethod === 'cash'
        ? 'Efectivo de la caja'
        : input.paymentMethod === 'card'
            ? 'Tarjeta'
            : 'Transferencia';
    await sendReportEmail({
        subject: unreconciledSupplierPaymentSubject(input.amount, input.invoiceNumber),
        react: UnreconciledSupplierPaymentEmail({ ...input, paymentMethodLabel }),
    });
};
