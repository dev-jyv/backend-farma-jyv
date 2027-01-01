import {
    Body,
    Container,
    Head,
    Heading,
    Hr,
    Html,
    Preview,
    Row,
    Section,
    Text,
} from '@react-email/components';
import { MonthlySalesReport, SalesReport } from '../services/sales-reports.service';
import { formatCurrency } from '../utils/currency';
import {
    BranchCard,
    DataRow,
    DataTable,
    EmptyState,
    HeroMetric,
    MetricRow,
    ReportSection,
    TotalRow,
    palette,
    text,
} from './components/report-ui';

/**
 * Correo del reporte diario y mensual.
 *
 * Jerarquía deliberada: primero **cuánto quedó** (resultado neto), luego de dónde
 * vino (farmacia vs consultorio), luego a dónde se fue (gastos por categoría) y
 * al final el detalle. El admin lee esto en el teléfono a las 00:10; el orden
 * está pensado para que las tres primeras pantallas ya respondan la pregunta.
 */

export interface SalesReportEmailProps {
    report: SalesReport;
}

/** Folios listados de ventas por revisar; el resto se cuenta, no se lista. */
const MAX_REVIEW_FOLIOS = 20;

const reviewFoliosLabel = (review: SalesReport['promotionReview']): string => {
    const shown = review.folios.slice(0, MAX_REVIEW_FOLIOS).join(', ');
    const rest = review.count - MAX_REVIEW_FOLIOS;
    return rest > 0 ? `${shown} y ${rest} más` : shown;
};

/** Marcas de revisión de las ventas offline (SPEC 52), en el orden del correo. */
const SALE_REVIEW_LABELS: Array<{
    kind: keyof SalesReport['saleReview'];
    label: string;
}> = [
    { kind: 'stock', label: 'Con faltante de stock' },
    { kind: 'catalog', label: 'Con producto o servicio inactivo' },
    { kind: 'late', label: 'Cobradas con el turno ya cerrado' },
];

/** "Cobrado bajo catálogo: 3 partidas, −$45.00" (SPEC 64). */
export const priceDeviationLabel = (
    deviation: { count: number; amount: number },
): string => `Cobrado bajo catálogo: ${deviation.count} ` +
    `${deviation.count === 1 ? 'partida' : 'partidas'}, −${formatCurrency(deviation.amount)}`;

const groupLabel = (group: string | null): string => (group ? `Grupo ${group}` : 'Sin grupo');

const percentLabel = (value: number | null): string =>
    value === null ? 'sin comparativo' : `${value > 0 ? '+' : ''}${value.toFixed(1)} %`;

/** Diferencia en pesos contra el mes anterior. */
const monthDelta = (report: MonthlySalesReport): number =>
    report.totals.totalAmount - report.previousMonth.total;

const monthDeltaLabel = (report: MonthlySalesReport): string => {
    const delta = monthDelta(report);
    return `${delta >= 0 ? '+' : '−'}${formatCurrency(Math.abs(delta))}`;
};

export const SalesReportEmail = ({ report }: SalesReportEmailProps) => {
    const { totals, branches, expenses } = report;
    const review = report.promotionReview;
    const saleReviews = SALE_REVIEW_LABELS
        .map((entry) => ({ ...entry, review: report.saleReview[entry.kind] }))
        .filter((entry) => entry.review.count > 0);
    const saleReviewCount = saleReviews.reduce((sum, entry) => sum + entry.review.count, 0);
    const netTone = report.netResult >= 0 ? palette.positive : palette.negative;

    const expenseRows: DataRow[] = expenses.byCategory.map((entry) => ({
        key: entry.category,
        label: entry.label,
        sublabel: `${entry.count} ${entry.count === 1 ? 'movimiento' : 'movimientos'}`,
        value: formatCurrency(entry.amount),
        percent: entry.share,
        color: palette.expense,
    }));

    const maxProduct = report.topProducts[0]?.amount ?? 0;
    // Escala de la gráfica de días: el mejor día del mes es la barra llena.
    const maxDay = report.kind === 'monthly'
        ? Math.max(0, ...report.byDay.map((day) => day.amount))
        : 0;
    const productRows: DataRow[] = report.topProducts.map((product, index) => ({
        key: product.productId,
        rank: index + 1,
        label: product.name,
        sublabel: `${product.quantity} u`,
        value: formatCurrency(product.amount),
        percent: maxProduct > 0 ? (product.amount / maxProduct) * 100 : 0,
        color: palette.pharmacy,
    }));

    const paymentRows: DataRow[] = totals.byPaymentMethod.map((entry) => ({
        key: entry.method,
        label: entry.label,
        sublabel: `${entry.count} ${entry.count === 1 ? 'venta' : 'ventas'}`,
        value: formatCurrency(entry.amount),
    }));

    return (
        <Html lang="es">
            <Head />
            <Preview>
                {`${report.periodLabel}: ${formatCurrency(totals.totalAmount)} vendido · ` +
                    `${formatCurrency(expenses.total)} en gastos · ` +
                    `neto ${formatCurrency(report.netResult)}`}
            </Preview>
            <Body
                style={{
                    backgroundColor: palette.canvas,
                    fontFamily: 'Helvetica, Arial, sans-serif',
                    margin: 0,
                    padding: '24px 0',
                }}
            >
                <Container
                    style={{
                        backgroundColor: palette.surface,
                        borderRadius: '12px',
                        margin: '0 auto',
                        maxWidth: '600px',
                        padding: '32px',
                    }}
                >
                    <Text style={text.brand}>FarmaJyV</Text>
                    <Heading as="h1" style={text.title}>{report.title}</Heading>
                    <Text style={text.period}>{report.periodLabel}</Text>

                    <HeroMetric
                        label={'Resultado del periodo (vendido − devoluciones − gastos − ' +
                            'comisión tarjeta)'}
                        value={formatCurrency(report.netResult)}
                        tone={netTone}
                        caption={
                            `${formatCurrency(totals.totalAmount)} vendido · ` +
                            `${formatCurrency(report.refundTotal)} devuelto · ` +
                            `${formatCurrency(expenses.total)} gastado · ` +
                            `${formatCurrency(report.cardFees.total)} comisión tarjeta`
                        }
                    />

                    <MetricRow
                        metrics={[
                            { label: 'Ventas', value: String(totals.salesCount) },
                            {
                                label: 'Ticket promedio',
                                value: formatCurrency(report.ticketAverage),
                            },
                            {
                                // El conteo solo no dice nada: dos anuladas de
                                // $80 y dos de $9,000 se leen igual. Va el importe.
                                label: 'Anuladas',
                                value: totals.voidedCount > 0
                                    ? `${totals.voidedCount} · ` +
                                        `${formatCurrency(totals.voidedAmount)}`
                                    : '0',
                                tone: totals.voidedCount > 0 ? palette.negative : palette.ink,
                            },
                            {
                                // Mismo criterio: cuántas ventas y cuánto costó.
                                label: 'Promociones',
                                value: totals.promotionSalesCount > 0
                                    ? `${totals.promotionSalesCount} · ` +
                                        `-${formatCurrency(totals.promotionDiscountTotal)}`
                                    : '0',
                            },
                            // Solo si hubo: una celda "Cupones 0" diaria es ruido.
                            ...((totals.couponSalesCount ?? 0) > 0
                                ? [{
                                    label: 'Cupones',
                                    value: `${totals.couponSalesCount} · ` +
                                        `-${formatCurrency(totals.couponDiscountTotal)}`,
                                }]
                                : []),
                        ]}
                    />

                    {report.kind === 'monthly' ? (
                        <MetricRow
                            metrics={[
                                {
                                    /**
                                     * La pregunta de un reporte mensual es "¿mejor
                                     * o peor?". Un porcentaje solo no se puede
                                     * juzgar —+12 % sobre un mes malo sigue siendo
                                     * un mes malo—, así que va con la diferencia
                                     * en pesos, que es la cifra que se compara
                                     * contra la renta y la nómina.
                                     */
                                    label: `vs ${report.previousMonth.periodLabel} ` +
                                        `(${formatCurrency(report.previousMonth.total)})`,
                                    value: `${monthDeltaLabel(report)} · ` +
                                        percentLabel(report.previousMonth.changeRate),
                                    tone: monthDelta(report) >= 0
                                        ? palette.positive
                                        : palette.negative,
                                },
                                {
                                    label: 'Promedio por día con ventas ' +
                                        `(${report.byDay.length})`,
                                    value: formatCurrency(report.dailyAverage),
                                },
                                {
                                    label: report.bestDay
                                        ? `Mejor día · ${report.bestDay.dateLabel}`
                                        : 'Mejor día',
                                    value: report.bestDay
                                        ? formatCurrency(report.bestDay.amount)
                                        : '—',
                                },
                            ]}
                        />
                    ) : null}

                    {/*
                      * Va arriba y no al final: es lo único del reporte que pide
                      * una acción. Los folios se cortan para que un día raro (reloj
                      * de una caja mal) no convierta el correo en una lista; el
                      * resto está en el filtro del historial.
                      */}
                    {review.count > 0 ? (
                        <ReportSection title={`Ventas con promoción por revisar (${review.count})`}>
                            <Text style={{ ...text.label, color: palette.expense }}>
                                {'Se cobraron con una promoción fuera de vigencia (venta sin ' +
                                    'conexión o reloj de la caja desfasado). Se aceptaron ' +
                                    'porque el cliente ya pagó; revísalas en el historial de ' +
                                    'ventas del admin con el filtro "Solo promos por revisar".'}
                            </Text>
                            <Text style={{ ...text.value, textAlign: 'left', margin: '8px 0 0' }}>
                                {reviewFoliosLabel(review)}
                            </Text>
                        </ReportSection>
                    ) : null}

                    {saleReviewCount > 0 ? (
                        <ReportSection
                            title={`Ventas sin conexión por revisar (${saleReviewCount})`}
                        >
                            <Text style={{ ...text.label, color: palette.expense }}>
                                {'Se cobraron sin conexión y se registraron aunque el servidor ' +
                                    'no pudo aplicarlas completas. Revísalas en el historial de ' +
                                    'ventas del admin con el filtro de revisión.'}
                            </Text>
                            {saleReviews.map((entry) => (
                                <Text
                                    key={entry.kind}
                                    style={{ ...text.value, textAlign: 'left', margin: '8px 0 0' }}
                                >
                                    {`${entry.label} (${entry.review.count}): ` +
                                        reviewFoliosLabel(entry.review)}
                                </Text>
                            ))}
                        </ReportSection>
                    ) : null}

                    {report.kind === 'daily' && report.unreconciledPending.count > 0 ? (
                        <ReportSection
                            title={`Ventas no conciliadas pendientes (${
                                report.unreconciledPending.count})`}
                        >
                            <Text style={{ ...text.label, color: palette.negative }}>
                                {'Se cobraron en caja pero el servidor no pudo registrarlas: ' +
                                    'no están en las cifras de este reporte ni en el corte. ' +
                                    'Regístralas o descártalas en «Ventas no conciliadas» ' +
                                    'del panel. Incluye las pendientes de días anteriores.'}
                            </Text>
                            <Text style={{ ...text.value, textAlign: 'left', margin: '8px 0 0' }}>
                                {`${formatCurrency(report.unreconciledPending.total)} cobrados ` +
                                    `en ${report.unreconciledPending.count} ` +
                                    (report.unreconciledPending.count === 1 ? 'venta' : 'ventas')}
                            </Text>
                        </ReportSection>
                    ) : null}

                    {/*
                      * SPEC 64: la caja puede editar precios. Una línea, no una
                      * tabla: el detalle por partida está en el reporte
                      * «Precio cobrado distinto al catálogo» del panel. Se
                      * destaca solo pasando `PRICE_DEVIATION_ALERT_MXN`, para que
                      * un redondeo de centavos no se lea igual que un precio
                      * rebajado a la mitad.
                      */}
                    {report.kind === 'daily' && report.priceDeviation.count > 0 ? (
                        <ReportSection title="Precio cobrado distinto al catálogo">
                            <Text
                                data-alert={report.priceDeviation.alert ? 'true' : 'false'}
                                style={{
                                    ...text.value,
                                    textAlign: 'left',
                                    margin: 0,
                                    color: report.priceDeviation.alert
                                        ? palette.negative
                                        : palette.ink,
                                    fontWeight: report.priceDeviation.alert ? 700 : 400,
                                }}
                            >
                                {priceDeviationLabel(report.priceDeviation)}
                            </Text>
                            <Text style={text.note}>
                                {(report.priceDeviation.alert
                                    ? `Supera el umbral de ${
                                        formatCurrency(report.priceDeviation.threshold)}. `
                                    : '') +
                                    'El detalle por partida, cajero y producto está en el ' +
                                    'reporte «Precio cobrado distinto al catálogo» del panel.'}
                            </Text>
                        </ReportSection>
                    ) : null}

                    {report.kind === 'daily' && report.controlledGroupChanges.length > 0 ? (
                        <ReportSection
                            title={`Cambios de grupo controlado (${
                                report.controlledGroupChanges.length})`}
                        >
                            <DataTable
                                rows={report.controlledGroupChanges.map((change, index) => ({
                                    key: `${change.time}-${index}`,
                                    label: `${change.time} · ${change.productName}`,
                                    sublabel: change.userLabel,
                                    value: `${groupLabel(change.before)} → ` +
                                        groupLabel(change.after),
                                }))}
                            />
                            <Text style={text.note}>
                                {'Quitar el grupo deja de exigir receta y libro de control ' +
                                    'para ese producto.'}
                            </Text>
                        </ReportSection>
                    ) : null}

                    <ReportSection title="Farmacia vs consultorio">
                        <Row>
                            <BranchCard
                                label="Farmacia"
                                total={branches.pharmacy.total}
                                share={branches.pharmacy.share}
                                caption={`${branches.pharmacy.salesCount} ventas con mercancía`}
                                color={palette.pharmacy}
                            />
                            <BranchCard
                                label="Consultorio"
                                total={branches.services.total}
                                share={branches.services.share}
                                caption={
                                    `${branches.services.salesCount} con servicios · ` +
                                    `${formatCurrency(branches.services.commissionTotal)} ` +
                                    'en comisiones' +
                                    (branches.services.prescriptionCommissionTotal > 0
                                        ? ' · ' + formatCurrency(
                                            branches.services.prescriptionCommissionTotal,
                                        ) + ' por receta completa'
                                        : '')
                                }
                                color={palette.services}
                            />
                        </Row>
                    </ReportSection>

                    <ReportSection title="Gastos por categoría">
                        {expenseRows.length > 0 ? (
                            <>
                                <DataTable rows={expenseRows} />
                                <TotalRow
                                    label={`Total gastado (${expenses.count})`}
                                    value={formatCurrency(expenses.total)}
                                    tone={palette.expense}
                                />
                            </>
                        ) : (
                            <EmptyState>Sin gastos registrados en el periodo.</EmptyState>
                        )}
                        {/* SPEC 74: lo que retiene la terminal, en un renglón propio. */}
                        <TotalRow
                            label={
                                `Comisión tarjeta (${formatCurrency(report.cardFees.base)} + ` +
                                `IVA ${formatCurrency(report.cardFees.iva)}` +
                                (report.cardFees.estimated > 0 ? ', estimada con tasa' : '') +
                                ')'
                            }
                            value={formatCurrency(report.cardFees.total)}
                            tone={palette.expense}
                        />
                        {report.cardFees.unconfiguredSales > 0 ? (
                            <Text style={text.label}>
                                Configura la comisión de tu terminal: hay cobros con tarjeta
                                sin comisión descontada.
                            </Text>
                        ) : null}
                    </ReportSection>

                    {paymentRows.length > 0 ? (
                        <ReportSection title="Cobro por método de pago">
                            <DataTable rows={paymentRows} />
                        </ReportSection>
                    ) : null}

                    <ReportSection
                        title={
                            report.kind === 'monthly'
                                ? 'Top 10 productos del mes'
                                : 'Productos más vendidos'
                        }
                    >
                        {productRows.length > 0 ? (
                            <DataTable rows={productRows} />
                        ) : (
                            <EmptyState>Sin ventas de mercancía en el periodo.</EmptyState>
                        )}
                    </ReportSection>

                    {report.kind === 'monthly' && report.topServices.length > 0 ? (
                        <ReportSection title="Servicios más cobrados">
                            <DataTable
                                rows={report.topServices.map((service, index) => ({
                                    key: service.serviceId,
                                    rank: index + 1,
                                    label: service.name,
                                    sublabel: `${service.quantity} servicios`,
                                    value: formatCurrency(service.amount),
                                    color: palette.services,
                                }))}
                            />
                        </ReportSection>
                    ) : null}

                    {report.kind === 'daily' && report.expenseRows.length > 0 ? (
                        <ReportSection title="Detalle de gastos del día">
                            <DataTable
                                rows={report.expenseRows.map((expense, index) => ({
                                    key: `${expense.time}-${index}`,
                                    label: `${expense.time} · ${expense.categoryLabel}`,
                                    sublabel: [
                                        expense.reason,
                                        expense.description,
                                        expense.createdByLabel,
                                    ].filter(Boolean).join(' · '),
                                    value: formatCurrency(expense.amount),
                                }))}
                            />
                        </ReportSection>
                    ) : null}

                    {report.kind === 'monthly' && report.byDay.length > 0 ? (
                        <ReportSection title="Ventas por día">
                            {/*
                              * Con barra proporcional en vez de treinta importes
                              * sueltos: la forma del mes —qué semana cargó, qué
                              * día se cayó— se ve de un vistazo y no hay que
                              * comparar cifras a mano. La escala es contra el
                              * mejor día, así que la barra llena es ese día.
                              */}
                            <DataTable
                                rows={report.byDay.map((day) => ({
                                    key: day.dateLabel,
                                    label: day.dateLabel,
                                    sublabel: `${day.count} ventas`,
                                    value: formatCurrency(day.amount),
                                    percent: maxDay > 0 ? (day.amount / maxDay) * 100 : 0,
                                    color: palette.pharmacy,
                                }))}
                            />
                            {/*
                              * `byDay` solo trae días con ventas: un día cerrado
                              * desaparece de la tabla en vez de salir en cero. Se
                              * dice, para que nadie cuente renglones y crea que el
                              * mes tuvo esos días.
                              */}
                            <Text style={text.note}>
                                {`Solo se listan los ${report.byDay.length} días con ventas; ` +
                                    'los días sin movimiento no aparecen.'}
                            </Text>
                        </ReportSection>
                    ) : null}

                    <Section>
                        <Hr style={{ borderColor: palette.line, margin: '24px 0 0' }} />
                        <Text style={text.note}>
                            El detalle completo va en el PDF adjunto. Los gastos son
                            movimientos de caja de tipo gasto: los retiros y depósitos
                            mueven efectivo entre cajón y bóveda y no cuentan como gasto.
                        </Text>
                    </Section>
                </Container>
            </Body>
        </Html>
    );
};

export default SalesReportEmail;
