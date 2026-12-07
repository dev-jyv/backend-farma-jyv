import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import {
    cancelPurchaseOrderSchema,
    createPurchaseOrderSchema,
    idParamSchema,
    listPurchaseOrdersQuerySchema,
    purchaseOrderSuggestionsQuerySchema,
    updatePurchaseOrderSchema,
} from '../../schemas';
import * as ordersService from '../../services/purchase-orders.service';
import { AuthUser } from '../../types';
import { CurrentUser } from '../identity/decorators/current-user.decorator';
import { RequirePermission } from '../identity/decorators/require-permission.decorator';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';

type IdParam = z.infer<typeof idParamSchema>;
type SuggestionsQuery = z.infer<typeof purchaseOrderSuggestionsQuerySchema>;
type ListQuery = z.infer<typeof listPurchaseOrdersQuerySchema>;
type CreateInput = z.infer<typeof createPurchaseOrderSchema>;
type UpdateInput = z.infer<typeof updatePurchaseOrderSchema>;
type CancelInput = z.infer<typeof cancelPurchaseOrderSchema>;

/** Pedido sugerido por proveedor (SPEC 75). Todo bajo el área `inventory`. */
@Controller('purchase-orders')
export class PurchaseOrdersController {
    @Get('suggestions')
    @RequirePermission('inventory', 'read')
    async suggestions(
        @Query(new ZodValidationPipe(purchaseOrderSuggestionsQuerySchema)) query: SuggestionsQuery,
    ) {
        return ordersService.getSupplierSuggestions(query);
    }

    @Get()
    @RequirePermission('inventory', 'read')
    async list(@Query(new ZodValidationPipe(listPurchaseOrdersQuerySchema)) query: ListQuery) {
        const result = await ordersService.listPurchaseOrders({
            status: query.status,
            supplierId: query.supplierId,
            from: query.from,
            to: query.to,
            after: query.after,
            page: query.page ? Number(query.page) : undefined,
            limit: query.limit ? Number(query.limit) : undefined,
        });
        return { data: result.items, meta: result.meta };
    }

    @Post()
    @RequirePermission('inventory')
    async create(
        @Body(new ZodValidationPipe(createPurchaseOrderSchema)) body: CreateInput,
        @CurrentUser() user: AuthUser,
    ) {
        return { data: await ordersService.createPurchaseOrder({ ...body, userId: user.uid }) };
    }

    @Patch(':id')
    @RequirePermission('inventory')
    async update(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(updatePurchaseOrderSchema)) body: UpdateInput,
    ) {
        return { data: await ordersService.updatePurchaseOrder(params.id, body) };
    }

    @Post(':id/send')
    @HttpCode(200)
    @RequirePermission('inventory')
    async send(@Param(new ZodValidationPipe(idParamSchema)) params: IdParam) {
        return { data: await ordersService.sendPurchaseOrder(params.id) };
    }

    @Post(':id/cancel')
    @HttpCode(200)
    @RequirePermission('inventory')
    async cancel(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(cancelPurchaseOrderSchema)) body: CancelInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await ordersService.cancelPurchaseOrder(params.id, {
                reason: body.reason,
                userId: user.uid,
            }),
        };
    }
}
