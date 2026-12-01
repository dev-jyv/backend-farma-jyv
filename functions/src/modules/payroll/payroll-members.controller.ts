import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import {
    holidayCalendarSchema,
    holidayYearParamSchema,
    idParamSchema,
    payrollMemberSchema,
    updatePayrollMemberSchema,
} from '../../schemas';
import * as membersService from '../../services/payroll-members.service';
import { AuthUser } from '../../types';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { CurrentUser } from '../identity/decorators/current-user.decorator';
import { RequirePermission } from '../identity/decorators/require-permission.decorator';

type IdParam = z.infer<typeof idParamSchema>;
type CreateInput = z.infer<typeof payrollMemberSchema>;
type UpdateInput = z.infer<typeof updatePayrollMemberSchema>;
type YearParam = z.infer<typeof holidayYearParamSchema>;
type CalendarInput = z.infer<typeof holidayCalendarSchema>;

const actorOf = (user: AuthUser) => ({ userId: user.uid, roleSlug: user.role.slug });

/**
 * Integrantes de nómina (SPEC 68). Sin borrado: los pagos (SPEC 70) los
 * referencian, así que dar de baja es `isActive: false`.
 */
@Controller('payroll-members')
export class PayrollMembersController {
    @Get()
    @RequirePermission('payroll', 'read')
    async list() {
        return { data: await membersService.listPayrollMembers() };
    }

    @Get(':id')
    @RequirePermission('payroll', 'read')
    async get(@Param(new ZodValidationPipe(idParamSchema)) params: IdParam) {
        return { data: await membersService.getPayrollMember(params.id) };
    }

    @Post()
    @HttpCode(201)
    @RequirePermission('payroll')
    async create(
        @Body(new ZodValidationPipe(payrollMemberSchema)) body: CreateInput,
        @CurrentUser() user: AuthUser,
    ) {
        return { data: await membersService.createPayrollMember(body, actorOf(user)) };
    }

    @Patch(':id')
    @RequirePermission('payroll')
    async update(
        @Param(new ZodValidationPipe(idParamSchema)) params: IdParam,
        @Body(new ZodValidationPipe(updatePayrollMemberSchema)) body: UpdateInput,
        @CurrentUser() user: AuthUser,
    ) {
        return { data: await membersService.updatePayrollMember(params.id, body, actorOf(user)) };
    }
}

/** Calendario de festivos por año, común a todos los integrantes (SPEC 68). */
@Controller('holiday-calendars')
export class HolidayCalendarsController {
    @Get(':year')
    @RequirePermission('payroll', 'read')
    async get(@Param(new ZodValidationPipe(holidayYearParamSchema)) params: YearParam) {
        return { data: await membersService.getHolidayCalendar(params.year) };
    }

    @Put(':year')
    @RequirePermission('payroll')
    async save(
        @Param(new ZodValidationPipe(holidayYearParamSchema)) params: YearParam,
        @Body(new ZodValidationPipe(holidayCalendarSchema)) body: CalendarInput,
        @CurrentUser() user: AuthUser,
    ) {
        return {
            data: await membersService.saveHolidayCalendar(params.year, body, actorOf(user)),
        };
    }
}
