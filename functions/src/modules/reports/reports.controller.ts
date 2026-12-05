import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import {
    businessSummaryQuerySchema,
    paymentTotalsQuerySchema,
    commissionsQuerySchema,
    dashboardChartsQuerySchema,
    deadStockQuerySchema,
    expiryQuerySchema,
    reorderQuerySchema,
    reportPeriodQuerySchema,
} from '../../schemas';
import * as analyticsService from '../../services/analytics.service';
import * as businessSummaryService from '../../services/business-summary.service';
import * as paymentTotalsService from '../../services/payment-totals.service';
import * as dashboardChartsService from '../../services/dashboard-charts.service';
import * as insightsService from '../../services/insights.service';
import { RequirePermission } from '../identity/decorators/require-permission.decorator';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';

type BusinessSummaryQuery = z.infer<typeof businessSummaryQuerySchema>;
type PaymentTotalsQuery = z.infer<typeof paymentTotalsQuerySchema>;
type ReportPeriodQuery = z.infer<typeof reportPeriodQuerySchema>;
type DeadStockQuery = z.infer<typeof deadStockQuerySchema>;
type CommissionsQuery = z.infer<typeof commissionsQuerySchema>;
type ExpiryQuery = z.infer<typeof expiryQuerySchema>;
type ReorderQuery = z.infer<typeof reorderQuerySchema>;
type DashboardChartsQuery = z.infer<typeof dashboardChartsQuerySchema>;

/**
 * Reportes de gestión, bajo el área de permiso `dashboard` (hasta ahora sin uso):
 * son cifras agregadas del negocio, no operación de caja ni de inventario.
 */
@Controller('reports')
export class ReportsController {
    /**
     * Resumen semanal o mensual comparado con el periodo anterior, con la
     * cobertura de costo explícita. Determinista y de costo fijo (sin IA).
     */
    @Get('business-summary')
    @RequirePermission('dashboard', 'read')
    async businessSummary(
        @Query(new ZodValidationPipe(businessSummaryQuerySchema)) query: BusinessSummaryQuery,
    ) {
        const summary = await businessSummaryService.getBusinessSummary(query.period, query.anchor);
        return {
            data: query.scope === 'all'
                ? summary
                : businessSummaryService.scopeSummary(summary, query.scope),
        };
    }

    @Get('sales-summary')
    @RequirePermission('dashboard', 'read')
    async salesSummary(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getSalesSummary(query);
        return { data };
    }

    /** Utilidad y margen sobre la base sin impuestos. */
    @Get('profit')
    @RequirePermission('dashboard', 'read')
    async profit(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getProfitReport(query);
        return { data };
    }

    @Get('top-products')
    @RequirePermission('dashboard', 'read')
    async topProducts(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getTopProducts(query);
        return { data };
    }

    /** Servicios más cobrados; espejo de `top-products` para la otra rama. */
    @Get('top-services')
    @RequirePermission('dashboard', 'read')
    async topServices(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getTopServices(query);
        return { data };
    }

    /** Comisiones por doctor; con `providerId` se acota a uno solo. */
    @Get('commissions')
    @RequirePermission('dashboard', 'read')
    async commissions(
        @Query(new ZodValidationPipe(commissionsQuerySchema)) query: CommissionsQuery,
    ) {
        const data = await analyticsService.getCommissionsByProvider(query);
        return { data };
    }

    /**
     * Cobrado del periodo por rama (farmacia / consultorio) y forma de pago, y
     * unidades vendidas de cada rama. Sale de `dailyStats` (una lectura por día),
     * así que acepta un año o todo el histórico; ventas brutas sin anuladas.
     */
    @Get('payment-totals')
    @RequirePermission('dashboard', 'read')
    async paymentTotals(
        @Query(new ZodValidationPipe(paymentTotalsQuerySchema)) query: PaymentTotalsQuery,
    ) {
        const data = await paymentTotalsService.getPaymentTotals(query);
        return { data };
    }

    /** Corte de la rama de servicios, con desglose por naturaleza del servicio. */
    @Get('services-summary')
    @RequirePermission('dashboard', 'read')
    async servicesSummary(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getServicesSummary(query);
        return { data };
    }

    @Get('by-cashier')
    @RequirePermission('dashboard', 'read')
    async byCashier(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await analyticsService.getSalesByCashier(query);
        return { data };
    }

    /** Productos con existencia y sin salidas en N días (default 90). */
    @Get('dead-stock')
    @RequirePermission('dashboard', 'read')
    async deadStock(
        @Query(new ZodValidationPipe(deadStockQuerySchema)) query: DeadStockQuery,
    ) {
        const data = await analyticsService.getDeadStock(query);
        return { data };
    }

    /** Ventas por hora y día de la semana, en hora local de la farmacia. */
    @Get('by-hour')
    @RequirePermission('dashboard', 'read')
    async byHour(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await insightsService.getSalesByHour(query);
        return { data };
    }

    /** Valor a costo vencido y por vencer a 30/60/90 días. */
    @Get('expiry')
    @RequirePermission('dashboard', 'read')
    async expiry(@Query(new ZodValidationPipe(expiryQuerySchema)) query: ExpiryQuery) {
        const data = await insightsService.getExpiryReport(query);
        return { data };
    }

    /** Solo lectura: sugiere cantidades, no crea órdenes de compra. */
    @Get('reorder-suggestions')
    @RequirePermission('dashboard', 'read')
    async reorderSuggestions(
        @Query(new ZodValidationPipe(reorderQuerySchema)) query: ReorderQuery,
    ) {
        const data = await insightsService.getReorderSuggestions(query);
        return { data };
    }

    /** Ventas, compras y gastos del POS por día, mes o año locales. */
    @Get('dashboard-charts')
    @RequirePermission('dashboard', 'read')
    async dashboardCharts(
        @Query(new ZodValidationPipe(dashboardChartsQuerySchema)) query: DashboardChartsQuery,
    ) {
        const data = await dashboardChartsService.getDashboardCharts(query);
        return { data };
    }

    /** Próximo vencimiento de cada gasto fijo activo, del más urgente al más lejano. */
    @Get('upcoming-fixed-payments')
    @RequirePermission('dashboard', 'read')
    async upcomingFixedPayments() {
        const data = await dashboardChartsService.getUpcomingFixedPayments();
        return { data };
    }

    @Get('repeat-customers')
    @RequirePermission('dashboard', 'read')
    async repeatCustomers(
        @Query(new ZodValidationPipe(reportPeriodQuerySchema)) query: ReportPeriodQuery,
    ) {
        const data = await insightsService.getRepeatCustomers(query);
        return { data };
    }
}
