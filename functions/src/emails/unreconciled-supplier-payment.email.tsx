import {
    Body,
    Container,
    Head,
    Heading,
    Hr,
    Html,
    Preview,
    Text,
} from '@react-email/components';
import { formatCurrency } from '../utils/currency';
import {
    DataTable,
    HeroMetric,
    ReportSection,
    palette,
    text,
} from './components/report-ui';

/**
 * Aviso de abono a proveedor no conciliado (SPEC 72): una caja pagó sin
 * conexión más de lo que debía la factura (por ejemplo, dos cajas pagaron la
 * misma). El dinero ya salió y alguien tiene que ver por qué.
 */
export interface UnreconciledSupplierPaymentEmailProps {
    amount: number;
    invoiceNumber: string;
    supplierName: string;
    balance: number;
    paymentMethodLabel: string;
    cashierLabel: string;
}

export const unreconciledSupplierPaymentSubject = (
    amount: number,
    invoiceNumber: string,
): string => `Abono a proveedor no conciliado: ${formatCurrency(amount)}, factura ${invoiceNumber}`;

export const UnreconciledSupplierPaymentEmail = ({
    amount,
    invoiceNumber,
    supplierName,
    balance,
    paymentMethodLabel,
    cashierLabel,
}: UnreconciledSupplierPaymentEmailProps) => (
    <Html lang="es">
        <Head />
        <Preview>{unreconciledSupplierPaymentSubject(amount, invoiceNumber)}</Preview>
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
                    borderRadius: '10px',
                    margin: '0 auto',
                    maxWidth: '600px',
                    padding: '32px',
                }}
            >
                <Text style={text.brand}>Farmacia JyV</Text>
                <Heading style={text.title}>{`Abono no conciliado a ${supplierName}`}</Heading>
                <HeroMetric
                    label="Pagado de más"
                    value={formatCurrency(amount)}
                    tone={palette.negative}
                    caption={`Saldo de la factura al sincronizar: ${formatCurrency(balance)}`}
                />
                <ReportSection title="Detalle">
                    <DataTable
                        rows={[
                            { key: 'supplier', label: 'Proveedor', value: supplierName },
                            { key: 'invoice', label: 'Factura', value: invoiceNumber },
                            { key: 'method', label: 'Forma de pago', value: paymentMethodLabel },
                            { key: 'cashier', label: 'Registró', value: cashierLabel },
                        ]}
                    />
                </ReportSection>
                <Hr style={{ borderColor: palette.line, margin: '26px 0 0' }} />
                <Text style={text.note}>
                    El abono no se aplicó a la factura. Aplícalo a otra factura del proveedor o
                    descártalo con motivo en «No conciliados» de Cuentas por pagar.
                </Text>
            </Container>
        </Body>
    </Html>
);
