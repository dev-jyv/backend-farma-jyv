import {
    Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query,
} from '@nestjs/common';
import { z } from 'zod';
import {
    bulkSupplierPaymentsSchema,
    createInvoiceSchema,
    createSupplierPaymentSchema,
    resolveSupplierPaymentSchema,
    idParamSchema,
    listInvoicesQuerySchema,
    updateInvoiceAccountingSchema,
    voidSupplierPaymentSchema,
} from '../../schemas';
import * as invoicesService from '../../services/invoices.service';
import {
    runIdempotentSupplierPayment,
} from '../../services/supplier-payment-idempotency.service';
import { idempotencyKeySchema } from '../../schemas/sales';
import { AuthUser } from '../../types';
import { CurrentUser } from '../identity/decorators/current-user.decorator';
import { RequirePermission } from '../identity/decorators/require-permission.decorator';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { hasPermission } from '../../constants/permissions';
import { badRequest, forbidden } from '../../utils/errors';
import { getCurrentSession } from '../../services/cash-sessions.service';
import { recordAudit } from '../../services/audit.service';
import { calendarDayOf, toCalendarTimestamp } from '../../utils/calendar-date';
import {
    RequireAnyPermission,
} from '../identity/decorators/require-permission.decorator';

type ListInvoicesQuery = z.infer<typeof listInvoicesQuerySchema>;
type IdParam = z.infer<typeof idParamSchema>;
type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
type CreateSupplierPaymentInput = z.infer<typeof createSupplierPaymentSchema>;
type UpdateInvoiceAccountingInput = z.infer<typeof updateInvoiceAccountingSchema>;
type VoidSupplierPaymentInput = z.infer<typeof voidSupplierPaymentSchema>;
type BulkSupplierPaymentsInput = z.infer<typeof bulkSupplierPaymentsSchema>;
type ResolveSupplierPaymentInput = z.infer<typeof resolveSupplierPaymentSchema>;

/** Presupuesto de `POST /invoices/payments/bulk`, igual al de `/sales/bulk`. */
export const BULK_PAYMENTS_BUDGET_MS = 40_000;

const resolveParamsSchema = z.object({ paymentId: idParamSchema.shape.id });
type ResolveParams = z.infer<typeof resolveParamsSchema>;

/**
 * Abono desde el mostrador (SPEC 72): sin `invoices:write`, el cajero con
 * `pos:write` + `invoices:read` solo puede pagar del cajón de su turno o con
 * tarjeta teniendo un turno abierto. El turno ajeno lo sigue bloqueando
 * `assertCanAccessSession` dentro de la transacción.
 */
const assertCanPayFromPos = async (
    user: AuthUser,
    payment: { paymentMethod: string; cashSessionId?: string },
): Promise<void> => {
    if (hasPermission(user.permissions, 'invoices', 'write', user.role.slug)) {
        return;
    }
    if (!hasPermission(user.permissions, 'invoices', 'read', user.role.slug)) {
        throw forbidden();
    }
    if (payment.cashSessionId) {
        return;
    }
    if (payment.paymentMethod === 'card' && await getCurrentSession(user.uid)) {
        return;
    }
    throw forbidden('Desde la caja solo se paga con efectivo del turno o con tarjeta');
};

/** Ruta con dos ids: la factura y el abono que se cancela. */
const paymentParamsSchema = idParamSchema.extend({ paymentId: idParamSchema.shape.id });
type PaymentParams = z.infer<typeof paymentParamsSchema>;

@Controller('invoices')
export class InvoicesController {
    @Get()
    @RequirePermission('invoices', 'read')
    async list(
        @Query(new ZodValidationPipe(listInvoicesQuerySchema)) query: ListInvoicesQuery,
    ) {
        const result = await invoicesService.listInvoices({
            supplierId: query.supplierId,
            from: query.from,
            to: query.to,
            hasInvoice: query.hasInvoice === 'true'
                ? true
                : query.hasInvoice === 'false'
                    ? false
                    : undefined,
            paymentStatus: query.paymentStatus,
            search: query.search,
            page: query.page ? Number(query.page) : undefined,
            limit: query.limit ? Number(query.limit) : undefined,
        });
        return { data: result.items, meta: result.meta };
    }

    /** Lista ligera de facturas con saldo para los selectores (declarada antes de `:id`). */
    @Get('options')
    @RequirePermission('invoices', 'read')
    async options() {
        const result = await invoicesService.listInvoiceOptions();
        return { data: result.items, meta: { total: result.total, truncated: result.truncated } };
    }

    /** Abonos de una factura, del más reciente al más viejo. */
    @Get(':id/payments')
    @RequirePermission('invoices', 'read')
    async listPayments(@Param(new ZodValidationPipe(idParamSchema)) params: IdParam) {
        const payments = await invoicesService.listPayments(params.id);
        return { data: payments };
    }

    /** Abonos no conciliados pendientes (SPEC 72); declarada antes de `:id`. */
    @Get('payments/unreconciled')
    @RequirePermission('invoices', 'read')
    async listUnreconciled() {
        return { data: await invoicesService.listUnreconciledPayments() };
    }

    /** Aplica a otra factura o descarta un abono no conciliado (SPEC 72). */
    @Post('payments/:paymentId/resolve')
    @RequirePermission('invoices')
    async resolveUnreconciled(
        @Param(new ZodValidationPipe(resolveParamsSchema)) params: ResolveParams,
        @Body(new ZodValidationPipe(resolveSupplierPaymentSchema))
            body: ResolveSupplierPaymentInput,
        @CurrentUser() user: AuthUser,
    ) {
        const result = await invoicesService.resolveUnreconciledPayment(params.paymentId, {
            action: body.action,
            invoiceId: body.action === 'apply' ? body.invoiceId : undefined,
            reason: body.reason,
            userId: user.uid,
            roleSlug: user.role.slug,
        });
        return { data: result.payment, invoice: result.invoice };
    }

    /**
     * Presupuesto del lote en ms, como `/sales/bulk` (SPEC 48): la función vive
     * 60 s. Propiedad de la instancia para que una prueba lo fuerce.
     */
    bulkBudgetMs = BULK_PAYMENTS_BUDGET_MS;

    /**
     * Regularización en lote (SPEC 72): cada factura recibe un abono por su saldo
     * con `paidAt = invoiceDate`, sin turno, con su propia llave. Una que falla no
     * detiene a las demás; reintentar el lote devuelve los mismos abonos. Las que
     * no alcanzan el presupuesto responden diferidas, sin tocar su llave.
     */
    @Post('payments/bulk')
    @RequirePermission('invoices')
    async bulkPayments(
        @Body(new ZodValidationPipe(bulkSupplierPaymentsSchema)) body: BulkSupplierPaymentsInput,
        @CurrentUser() user: AuthUser,
    ) {
        invoicesService.assertCanRegularizePayments(user.role.slug);
        const deadline = Date.now() + this.bulkBudgetMs;
        const results: Array<
            | { invoiceId: string; ok: true; paymentId: string }
            | { invoiceId: string; ok: false; error: string; deferred?: true }
        > = [];
        for (const item of body.items) {
            if (Date.now() >= deadline) {
                results.push({
                    invoiceId: item.invoiceId,
                    ok: false,
                    error: 'Diferida: reintenta',
                    deferred: true,
                });
                continue;
            }
            try {
                const result = await runIdempotentSupplierPayment({
                    userId: user.uid,
                    invoiceId: item.invoiceId,
                    key: item.idempotencyKey,
                    run: async () => {
                        const invoice = await invoicesService.getInvoice(
                            item.invoiceId,
                            { fileUrl: false },
                        );
                        if (invoice.balance <= 0.01) {
                            throw badRequest('La factura no tiene saldo por pagar');
                        }
                        return invoicesService.registerPayment(item.invoiceId, {
                            amount: invoice.balance,
                            paymentMethod: body.paymentMethod,
                            // Mediodía UTC, como `createInvoiceWithPayment`: a
                            // medianoche se leería el día anterior en México.
                            paidAt: toCalendarTimestamp(calendarDayOf(invoice.invoiceDate))
                                .toDate().toISOString(),
                            ...(body.bankAccountId ? { bankAccountId: body.bankAccountId } : {}),
                            userId: user.uid,
                            roleSlug: user.role.slug,
                            userLabel: user.displayName || user.email,
                        });
                    },
                });
                results.push({ invoiceId: item.invoiceId, ok: true, paymentId: result.payment.id });
            } catch (error) {
                results.push({
                    invoiceId: item.invoiceId,
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        const applied = results.filter((result) => result.ok);
        await recordAudit({
            action: 'invoice.payments_bulk',
            entity: 'invoice',
            entityId: 'bulk',
            summary: `Regularización en lote: ${applied.length} de ${results.length} ` +
                `facturas marcadas como pagadas en su fecha (${body.paymentMethod})`,
            userId: user.uid,
            roleSlug: user.role.slug,
            metadata: {
                paymentMethod: body.paymentMethod,
                invoiceIds: body.items.map((item) => item.invoiceId),
                paymentIds: applied.map((result) => result.ok ? result.paymentId : null),
                failed: results.filter((result) => !result.ok).map((result) => result.invoiceId),
            },
        });

        return { data: results };
    }

    @Post(':id/payments')
    @RequireAnyPermission({ area: 'invoices', level: 'write' }, { area: 'pos', level: 'write' })
    @HttpCode(201)
    async addPayment(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(createSupplierPaymentSchema)) body: CreateSupplierPaymentInput,
        @CurrentUser() user: AuthUser,
        @Headers('idempotency-key') idempotencyHeader?: string,
    ) {
        const { idempotencyKey, deviceId, ...payment } = body;
        await assertCanPayFromPos(user, payment);
        const rawKey = idempotencyKey ?? idempotencyHeader;
        const key = rawKey
            ? new ZodValidationPipe(idempotencyKeySchema).transform(rawKey)
            : undefined;
        const result = await runIdempotentSupplierPayment({
            userId: user.uid,
            deviceId,
            invoiceId: params.id,
            key,
            run: () => invoicesService.registerPayment(params.id, {
                ...payment,
                userId: user.uid,
                roleSlug: user.role.slug,
                // La etiqueta la pone el servidor: es quién firma la salida de
                // dinero, así que aceptarla del cuerpo permitiría atribuirla a otro.
                userLabel: user.displayName || user.email,
            }),
        });
        return { data: result.payment, invoice: result.invoice };
    }

    /** Cancela un abono con su contrapartida; el original se conserva. */
    @Post(':id/payments/:paymentId/void')
    @RequirePermission('invoices')
    async voidPayment(
        @Param(new ZodValidationPipe(paymentParamsSchema)) params: PaymentParams,
        @Body(new ZodValidationPipe(voidSupplierPaymentSchema)) body: VoidSupplierPaymentInput,
        @CurrentUser() user: AuthUser,
    ) {
        const result = await invoicesService.voidPayment(params.paymentId, {
            reason: body.reason,
            userId: user.uid,
            roleSlug: user.role.slug,
            userLabel: user.displayName || user.email,
        });
        return { data: result.reversal, invoice: result.invoice };
    }

    /** Corrección contable: solo vencimiento y desglose de impuestos. */
    @Patch(':id')
    @RequirePermission('invoices')
    async updateAccounting(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(updateInvoiceAccountingSchema))
            body: UpdateInvoiceAccountingInput,
        @CurrentUser() user: AuthUser,
    ) {
        const invoice = await invoicesService.updateAccounting(params.id, {
            ...body,
            userId: user.uid,
            roleSlug: user.role.slug,
        });
        return { data: invoice };
    }

    @Get(':id')
    @RequirePermission('invoices', 'read')
    async get(@Param(new ZodValidationPipe(idParamSchema)) params: IdParam) {
        const invoice = await invoicesService.getInvoice(params.id);
        return { data: invoice };
    }

    @Post()
    @RequirePermission('invoices')
    @HttpCode(201)
    async create(
        @Body(new ZodValidationPipe(createInvoiceSchema)) body: CreateInvoiceInput,
        @CurrentUser() user: AuthUser,
    ) {
        const result = await invoicesService.createInvoiceWithPayment({
            ...body,
            userId: user.uid,
            roleSlug: user.role.slug,
            userLabel: user.displayName || user.email,
        });
        return { data: result.invoice, payment: result.payment };
    }
}
