import { hasPermission } from '../../../constants/permissions';
import * as paymentsRepo from '../../../repositories/payroll-payments.repository';
import { PRESCRIPTION_COMMISSION_SERVICE_ID } from '../../payroll.service';
import { badRequest, forbidden, notFound } from '../../../utils/errors';
import { amountInWords } from '../../../utils/money-words';
import { formatLocalDateTime } from '../../../utils/timezone';
import { ReportDefinition, ReportRow } from '../report-definition';

const ADJUSTMENT_LABELS = { bonus: 'Bono', deduction: 'Descuento', advance: 'Anticipo' } as const;
const ADJUSTMENT_SIGN = { bonus: 1, deduction: -1, advance: -1 } as const;
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** "1–15 dic 2026". */
export const fortnightLabel = (startYmd: string, endYmd: string): string =>
    `${Number(startYmd.slice(8, 10))}–${Number(endYmd.slice(8, 10))} ` +
    `${MONTHS[Number(startYmd.slice(5, 7)) - 1]} ${startYmd.slice(0, 4)}`;

interface PaymentDay {
    date: string;
    pay: number;
    worked: boolean;
    scheduled: boolean;
    holidayName: string | null;
}

const dayStatus = (day: PaymentDay): string => {
    if (day.holidayName) {
        return `${day.worked ? 'Festivo trabajado' : 'Festivo'}: ${day.holidayName}`;
    }
    return day.scheduled ? 'Trabajado' : 'Día extra trabajado';
};

const money = (value: number): string =>
    `$${value.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Filas del pago variable según su `type`. */
const variableRows = (
    component: { type: string; amount: number; detail: unknown },
): ReportRow[] => {
    if (component.type === 'serviceCommissions') {
        const detail = component.detail as {
            byService?: Array<{
                serviceId: string; serviceName: string; servicesCount: number; commission: number;
            }>;
        };
        return (detail?.byService ?? []).map((service) => ({
            concept: `Comisión: ${service.serviceName}`,
            detail: service.serviceId === PRESCRIPTION_COMMISSION_SERVICE_ID
                ? `${service.servicesCount} receta(s)`
                : `${service.servicesCount} servicio(s)`,
            amount: service.commission,
        }));
    }
    if (component.type === 'salesPercent') {
        const detail = component.detail as {
            rate: number; sales: number; refunds: number; baseAmount: number;
        };
        return [{
            concept: `Bono: ${detail.rate} % de sus ventas de farmacia`,
            detail: `(${money(detail.sales)} − devoluciones ${money(detail.refunds)} = ` +
                `${money(detail.baseAmount)})`,
            amount: component.amount,
        }];
    }
    return [{ concept: component.type, detail: null, amount: component.amount }];
};

/**
 * Recibo de un pago de nómina (SPEC 70). Lee **solo** el documento del pago:
 * reproduce la foto, no recalcula. Sin datos fiscales (Decisión 7).
 */
export const reciboNomina: ReportDefinition = {
    key: 'recibo-nomina',
    title: 'Recibo de nómina',
    columns: [
        { key: 'concept', header: 'Concepto', type: 'text' },
        { key: 'detail', header: 'Detalle', type: 'text' },
        { key: 'amount', header: 'Monto', type: 'money' },
    ],
    // Las filas ya cierran con "Total bruto" y "Efectivo entregado".
    previewTotals: false,
    authorize: ({ roleSlug, permissions }) => {
        if (!hasPermission(permissions ?? [], 'payroll', 'read', roleSlug)) {
            throw forbidden('No tienes permiso para los recibos de nómina');
        }
    },
    load: async ({ query }) => {
        if (!query.paymentId) {
            throw badRequest('Falta paymentId');
        }
        const payment = await paymentsRepo.getPayrollPaymentById(query.paymentId);
        if (!payment) {
            throw notFound('Pago de nómina');
        }

        const rows: ReportRow[] = [];
        for (const day of payment.days as PaymentDay[]) {
            if (day.pay > 0) {
                rows.push({ concept: day.date, detail: dayStatus(day), amount: day.pay });
            }
        }
        for (const component of payment.variable) {
            rows.push(...variableRows(component));
        }
        for (const line of payment.adjustments) {
            rows.push({
                concept: `${ADJUSTMENT_LABELS[line.kind]}: ${line.concept}`,
                detail: line.note,
                amount: line.amount * ADJUSTMENT_SIGN[line.kind],
            });
        }
        rows.push({ concept: 'Total bruto', detail: null, amount: payment.gross });
        rows.push({ concept: 'Efectivo entregado', detail: null, amount: payment.cashToPay });

        const caja = payment.branch === 'services' ? 'consultorio' : 'farmacia';
        const notes = [
            `Pagado en efectivo de la caja de ${caja}.`,
            `Registró ${payment.paidByLabel} el ${formatLocalDateTime(payment.paidAt.toDate())}.`,
            `Recibí la cantidad de ${money(payment.cashToPay)} ` +
                `(${amountInWords(payment.cashToPay)}).`,
            'Firma: ______________________________',
        ];
        if (payment.status === 'voided') {
            notes.unshift(`ANULADO: ${payment.voidReason ?? ''}`);
        }
        return {
            subtitle: `${payment.memberName} · ${fortnightLabel(payment.startYmd, payment.endYmd)}`,
            slug: `${payment.startYmd}-${payment.id}`,
            rows,
            notes,
        };
    },
};

export const payrollDefinitions: ReportDefinition[] = [reciboNomina];
