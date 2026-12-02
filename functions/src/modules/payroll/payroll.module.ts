import { Module } from '@nestjs/common';
import { HolidayCalendarsController, PayrollMembersController } from './payroll-members.controller';
import { PayrollController } from './payroll.controller';

@Module({
    controllers: [PayrollMembersController, HolidayCalendarsController, PayrollController],
})
export class PayrollModule {}
