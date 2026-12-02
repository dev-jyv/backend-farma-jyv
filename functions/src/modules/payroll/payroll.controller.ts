import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
    payrollAdjustmentParamSchema,
    payrollAdjustmentSchema,
    payrollDayOverrideSchema,
    payrollDayParamSchema,
    payrollMemberParamSchema,
    payrollPeriodParamSchema,
    payrollPaySchema,
    payrollPaymentsQuerySchema,
    payrollPeriodQuerySchema,
    payrollVoidSchema,
    idParamSchema,
} from '../../schemas';
import * as paymentsService from '../../services/payroll-payments.service';
import * as payrollService from '../../services/payroll.service';
import { AuthUser } from '../../types';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { CurrentUser } from '../identity/decorators/current-user.decorator';
import { RequirePermission } from '../identity/decorators/require-permission.decorator';

type MemberParam = z.infer<typeof payrollMemberParamSchema>;
type PeriodQuery = z.infer<typeof payrollPeriodQuerySchema>;
type PeriodParam = z.infer<typeof payrollPeriodParamSchema>;
type DayParam = z.infer<typeof payrollDayParamSchema>;
type AdjustmentParam = z.infer<typeof payrollAdjustmentParamSchema>;
type DayOverrideInput = z.infer<typeof payrollDayOverrideSchema>;
type AdjustmentInput = z.infer<typeof payrollAdjustmentSchema>;
type PayInput = z.infer<typeof payrollPaySchema>;
type VoidInput = z.infer<typeof payrollVoidSchema>;
type PaymentsQuery = z.infer<typeof payrollPaymentsQuerySchema>;
type IdParam = z.infer<typeof idParamSchema>;

const actorOf = (user: AuthUser) => ({
    userId: user.uid,
    label: user.displayName || user.email,
    roleSlug: user.role.slug,
});

/** Nómina quincenal (SPEC 69): cálculo, excepciones por día y ajustes. Solo admin. */
@Controller('payroll')
export class PayrollController {
    /** Historial de pagos (SPEC 70). Antes de `:memberId` para que no lo capture. */
    @Get('payments')
    @RequirePermission('payroll', 'read')
    async listPayments(
        @Query(new ZodValidationPipe(payrollPaymentsQuerySchema)) query: PaymentsQuery,
    ) {
        return { data: await paymentsService.listPayrollPayments(query.memberId, query.year) };
    }

    @Post('payments/:id/void')
    @HttpCode(200)
    @RequirePermission('payroll')
    async voidPayment(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(payrollVoidSchema)) body: VoidInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await paymentsService.voidPayrollPayment(params.id, body.reason, actorOf(user)),
        };
    }

    @Post(':memberId/periods/:startYmd/pay')
    @HttpCode(201)
    @RequirePermission('payroll')
    async pay(
        @Param(new ZodValidationPipe(payrollPeriodParamSchema)) params: PeriodParam,
        @Body(new ZodValidationPipe(payrollPaySchema)) body: PayInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await paymentsService.payPayrollPeriod(
                params.memberId, params.startYmd, body, actorOf(user),
            ),
        };
    }

    @Get(':memberId')
    @RequirePermission('payroll', 'read')
    async get(
        @Param(new ZodValidationPipe(payrollMemberParamSchema)) params: MemberParam,
        @Query(new ZodValidationPipe(payrollPeriodQuerySchema)) query: PeriodQuery,
    ) {
        return {
            data: await payrollService.getPayrollPeriod(params.memberId, { anchor: query.anchor }),
        };
    }

    @Put(':memberId/periods/:startYmd/days/:date')
    @RequirePermission('payroll')
    async setDay(
        @Param(new ZodValidationPipe(payrollDayParamSchema)) params: DayParam,
        @Body(new ZodValidationPipe(payrollDayOverrideSchema)) body: DayOverrideInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await payrollService.setDayOverride(
                params.memberId, params.startYmd, params.date, body, actorOf(user),
            ),
        };
    }

    @Post(':memberId/periods/:startYmd/adjustments')
    @HttpCode(201)
    @RequirePermission('payroll')
    async addAdjustment(
        @Param(new ZodValidationPipe(payrollPeriodParamSchema)) params: PeriodParam,
        @Body(new ZodValidationPipe(payrollAdjustmentSchema)) body: AdjustmentInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await payrollService.addAdjustment(
                params.memberId, params.startYmd, body, actorOf(user),
            ),
        };
    }

    @Delete(':memberId/periods/:startYmd/adjustments/:id')
    @RequirePermission('payroll')
    async removeAdjustment(
        @Param(new ZodValidationPipe(payrollAdjustmentParamSchema)) params: AdjustmentParam,
    ) {
        return {
            data: await payrollService.removeAdjustment(
                params.memberId, params.startYmd, params.id,
            ),
        };
    }
}
