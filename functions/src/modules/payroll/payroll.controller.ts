import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import {
    payrollAdjustmentParamSchema,
    payrollAdjustmentSchema,
    payrollDayOverrideSchema,
    payrollDayParamSchema,
    payrollMemberParamSchema,
    payrollPeriodParamSchema,
    payrollPeriodQuerySchema,
} from '../../schemas';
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

const actorOf = (user: AuthUser) => ({ userId: user.uid, label: user.displayName || user.email });

/** Nómina quincenal (SPEC 69): cálculo, excepciones por día y ajustes. Solo admin. */
@Controller('payroll')
export class PayrollController {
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
