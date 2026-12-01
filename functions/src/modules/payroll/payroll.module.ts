import { Module } from '@nestjs/common';
import { HolidayCalendarsController, PayrollMembersController } from './payroll-members.controller';

@Module({
    controllers: [PayrollMembersController, HolidayCalendarsController],
})
export class PayrollModule {}
