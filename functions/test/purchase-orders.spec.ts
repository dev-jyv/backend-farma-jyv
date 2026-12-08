import 'reflect-metadata';
import { Timestamp } from 'firebase-admin/firestore';
import { Reflector } from '@nestjs/core';
import * as categoriesRepo from '../src/repositories/categories.repository';
import * as invoicesRepo from '../src/repositories/invoices.repository';
import * as productsRepo from '../src/repositories/products.repository';
import * as suppliersRepo from '../src/repositories/suppliers.repository';
import {
    PurchaseOrdersController,
} from '../src/modules/purchase-orders/purchase-orders.controller';
import { PERMISSION_KEY } from '../src/modules/identity/decorators/require-permission.decorator';
import {
    cancelPurchaseOrderSchema,
    createPurchaseOrderSchema,
    updateProductSchema,
} from '../src/schemas';
import * as insights from '../src/services/insights.service';
import * as inventoryService from '../src/services/inventory.service';
import * as productsService from '../src/services/products.service';
import * as orders from '../src/services/purchase-orders.service';
import { previewReport } from '../src/services/report-export/export-report';
import { Batch, Product, Supplier } from '../src/types';
import { AppError } from '../src/utils/errors';
import { db } from '../src/utils/firestore';

/**
 * SPEC 75: pedido sugerido por proveedor. Reglas puras de asignación y costo,
 * sugerencia agrupada contra la de resurtido, folio, estados y exportación.
 */

const ts = (ms: number) => Timestamp.fromMillis(ms);
const product = (overrides: Partial<Product>): Product => ({
    id: 'p',
    name: 'Producto',
    sku: 'SKU',
    categoryId: 'c',
    unit: 'pieza',
    salePrice: 10,
    minStock: 0,
    hasIva: false,
    hasIvaZero: false,
    hasIeps: false,
    isActive: true,
    ...overrides,
}) as Product;
const batch = (overrides: Partial<Batch>): Batch => ({
    id: 'b',
    productId: 'p',
    lotNumber: 'L',
    expiryDate: ts(0),
    quantity: 1,
    createdAt: ts(0),
    updatedAt: ts(0),
    ...overrides,
}) as Batch;
const supplier = (id: string, isActive = true) =>
    [id, { id, name: id.toUpperCase(), isActive } as Supplier] as const;

describe('asignación de proveedor y costo (reglas puras)', () => {
    const suppliers = new Map([supplier('s1'), supplier('s2'), supplier('off', false)]);

    it('usa el preferido activo', () => {
        const p = product({ preferredSupplierId: 's1', lastCostSupplierId: 's2',
            lastCostPriceBySupplier: { s2: 5 } });
        expect(orders.assignSupplier(p, [], suppliers))
            .toEqual({ supplierId: 's1', supplierInactive: false });
    });

    it('preferido inactivo: pasa al del último costo y lo marca', () => {
        const p = product({ preferredSupplierId: 'off', lastCostSupplierId: 's2',
            lastCostPriceBySupplier: { s2: 5, s1: 4 } });
        expect(orders.assignSupplier(p, [], suppliers))
            .toEqual({ supplierId: 's2', supplierInactive: true });
    });

    it('sin preferido ni costo: «Sin proveedor», aunque tenga suppliers[]', () => {
        expect(orders.assignSupplier(product({ suppliers: ['s1'] }), [], suppliers))
            .toEqual({ supplierId: null, supplierInactive: false });
    });

    it('producto anterior al sello: deduce el último costo por lote o por suppliers[]', () => {
        const p = product({ suppliers: ['s1', 's2'], lastCostPriceBySupplier: { s1: 4, s2: 5 } });
        expect(orders.lastCostSupplierOf(p, [])).toBe('s2');
        expect(orders.lastCostSupplierOf(p, [
            batch({ supplierId: 's1', createdAt: ts(2000) }),
            batch({ supplierId: 's2', createdAt: ts(1000) }),
        ])).toBe('s1');
        expect(orders.lastCostSupplierOf(product({ lastCostPriceBySupplier: { s1: 4 } }), []))
            .toBe('s1');
    });

    it('costo: último del proveedor, si no promedio ponderado de lotes, si no null', () => {
        const p = product({ lastCostPriceBySupplier: { s1: 12.5 } });
        expect(orders.estimateUnitCost(p, 's1', [])).toBe(12.5);
        expect(orders.estimateUnitCost(p, 's2', [
            batch({ quantity: 1, costPrice: 10 }),
            batch({ quantity: 3, costPrice: 20 }),
            batch({ quantity: 5 }),
        ])).toBe(17.5);
        expect(orders.estimateUnitCost(p, null, [])).toBeNull();
    });

    it('totales en centavos y renglones sin costo', () => {
        expect(orders.summarizeOrderItems([
            { quantity: 3, estimatedUnitCost: 0.1 },
            { quantity: 7, estimatedUnitCost: 0.2 },
            { quantity: 2, estimatedUnitCost: null },
        ])).toEqual({ estimatedTotal: 1.7, itemsWithoutCost: 1 });
    });

    it('folio consecutivo con seis dígitos', () => {
        expect(orders.buildPurchaseOrderFolio(42)).toBe('OC-000042');
    });
});

describe('permisos de las rutas', () => {
    it('todas usan el área inventory: lectura para consultar, escritura para cambiar', () => {
        const reflector = new Reflector();
        const proto = PurchaseOrdersController.prototype as unknown as
            Record<string, () => unknown>;
        const permissions = Object.fromEntries(
            ['suggestions', 'list', 'create', 'update', 'send', 'cancel'].map((name) => [
                name,
                reflector.get(PERMISSION_KEY, proto[name]),
            ]),
        );
        expect(permissions).toEqual({
            suggestions: { area: 'inventory', level: 'read' },
            list: { area: 'inventory', level: 'read' },
            create: { area: 'inventory', level: 'write' },
            update: { area: 'inventory', level: 'write' },
            send: { area: 'inventory', level: 'write' },
            cancel: { area: 'inventory', level: 'write' },
        });
    });
});

describe('esquemas', () => {
    it('el alta descarta nombre y costo que mande el cliente', () => {
        const parsed = createPurchaseOrderSchema.parse({
            supplierId: 's1',
            params: { windowDays: 30, coverDays: 7 },
            items: [{ productId: 'p', quantity: 2, productName: 'X', estimatedUnitCost: 1 }],
        });
        expect(parsed.items[0]).toEqual({ productId: 'p', quantity: 2 });
    });

    it('rechaza productos repetidos y cancelar sin motivo', () => {
        expect(createPurchaseOrderSchema.safeParse({
            supplierId: 's1',
            params: { windowDays: 30, coverDays: 7 },
            items: [{ productId: 'p', quantity: 1 }, { productId: 'p', quantity: 2 }],
        }).success).toBe(false);
        expect(cancelPurchaseOrderSchema.safeParse({ reason: ' ' }).success).toBe(false);
    });

    it('el producto acepta preferredSupplierId y null para quitarlo', () => {
        expect(updateProductSchema.safeParse({ preferredSupplierId: null }).success).toBe(true);
    });
});

const unique = (label: string) => `${label}-${Math.random().toString(36).slice(2, 8)}`;

const expectStatus = async (promise: Promise<unknown>, status: number) => {
    await expect(promise).rejects.toBeInstanceOf(AppError);
    await expect(promise).rejects.toMatchObject({ statusCode: status });
};

describe('pedido sugerido contra el emulador', () => {
    let categoryId: string;
    let s1: Supplier;
    let s2: Supplier;

    const newProduct = (data: Partial<Product>) => productsRepo.createProduct({
        name: unique('Prod'),
        sku: unique('SKU'),
        categoryId,
        unit: 'pieza',
        salePrice: 30,
        minStock: 0,
        totalStock: 0,
        hasIva: false,
        hasIvaZero: false,
        hasIeps: false,
        isActive: true,
        suppliers: [],
        ...data,
    } as Omit<Product, 'id' | 'createdAt' | 'updatedAt'>);

    beforeAll(async () => {
        categoryId = (await categoriesRepo.createCategory({ name: unique('Cat'), isActive: true }))
            .id;
        s1 = await suppliersRepo.createSupplier({ name: 'Alfa', isActive: true });
        s2 = await suppliersRepo.createSupplier({ name: 'Beta', isActive: true });
    });

    it('agrupa por proveedor y suma las mismas piezas que la sugerencia de resurtido', async () => {
        const preferred = await newProduct({ minStock: 5, preferredSupplierId: s1.id,
            suppliers: [s2.id], lastCostSupplierId: s2.id,
            lastCostPriceBySupplier: { [s2.id]: 8 } });
        const lastCost = await newProduct({ minStock: 3, suppliers: [s2.id],
            lastCostSupplierId: s2.id, lastCostPriceBySupplier: { [s2.id]: 4.5 } });
        const orphan = await newProduct({ minStock: 2 });
        const sold = await newProduct({ suppliers: [s1.id] });
        const inactive = await newProduct({ minStock: 9, isActive: false });
        const idle = await newProduct({});
        await db().collection('sales').add({
            createdAt: Timestamp.now(),
            voidedAt: null,
            total: 0,
            items: [{ kind: 'product', productId: sold.id, quantity: 30, unitPrice: 1 }],
        });

        const result = await orders.getSupplierSuggestions({ windowDays: 30, coverDays: 7 });
        const flat = await insights.getReorderSuggestions({ windowDays: 30, coverDays: 7 });

        const pieces = (lines: Array<{ suggestedQuantity: number }>) =>
            lines.reduce((sum, line) => sum + line.suggestedQuantity, 0);
        expect(pieces(result.data.flatMap((group) => group.items))).toBe(pieces(flat.items));
        expect(result.meta).toMatchObject({ windowDays: 30, coverDays: 7 });

        const byProduct = new Map(result.data.flatMap((group) =>
            group.items.map((item) => [item.productId, group.supplierId])));
        expect(byProduct.get(preferred.id)).toBe(s1.id);
        expect(byProduct.get(lastCost.id)).toBe(s2.id);
        expect(byProduct.get(orphan.id)).toBeNull();
        expect(byProduct.get(sold.id)).toBeNull();
        expect(byProduct.has(inactive.id)).toBe(false);
        expect(byProduct.has(idle.id)).toBe(false);

        const beta = result.data.find((group) => group.supplierId === s2.id)!;
        expect(beta.supplierName).toBe('Beta');
        expect(beta.estimatedTotal).toBe(13.5);
        const none = result.data[result.data.length - 1];
        expect(none).toMatchObject({ supplierId: null, supplierName: 'Sin proveedor',
            itemsWithoutCost: 2 });
        // 30 piezas en 30 días, 7 de cobertura: 7.
        expect(none.items.find((item) => item.productId === sold.id)).toMatchObject({
            suggestedQuantity: 7,
            supplierOptions: [{ supplierId: s1.id, supplierName: 'Alfa', lastCost: null }],
        });
    });

    it('sin tope de 50 renglones', async () => {
        // Directo al documento: 55 altas en paralelo se pelean los locks del emulador.
        const batchWrite = db().batch();
        for (let index = 0; index < 55; index += 1) {
            batchWrite.set(db().collection('products').doc(), {
                name: `Masivo ${index}`, sku: `M-${index}`, categoryId, unit: 'pieza',
                salePrice: 1, minStock: 1, totalStock: 0, isActive: true,
                createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
            });
        }
        await batchWrite.commit();
        const result = await orders.getSupplierSuggestions({ windowDays: 30, coverDays: 7 });
        expect(result.data.flatMap((group) => group.items).length).toBeGreaterThan(50);
    });

    it('alta: el servidor lee nombre, SKU, existencia y costo; flujo draft → sent → cancel',
        async () => {
            const p1 = await newProduct({ totalStock: 2,
                lastCostPriceBySupplier: { [s1.id]: 10.25 } });
            const p2 = await newProduct({});
            const order = await orders.createPurchaseOrder({
                supplierId: s1.id,
                params: { windowDays: 30, coverDays: 7 },
                items: [
                    { productId: p1.id, quantity: 4, suggestedQuantity: 3 },
                    { productId: p2.id, quantity: 1 },
                ],
                notes: '  urgente ',
                userId: 'uid-admin',
            });
            expect(order).toMatchObject({
                status: 'draft',
                supplierName: 'Alfa',
                notes: 'urgente',
                estimatedTotal: 41,
                itemsWithoutCost: 1,
                sentAt: null,
            });
            expect(order.folio).toMatch(/^OC-\d{6}$/);
            expect(order.items[0]).toEqual({
                productId: p1.id, productName: p1.name, sku: p1.sku, quantity: 4,
                estimatedUnitCost: 10.25, suggestedQuantity: 3, stockAtCreation: 2,
            });

            const edited = await orders.updatePurchaseOrder(order.id, {
                items: [{ productId: p1.id, quantity: 6 }],
            });
            expect(edited.items).toEqual([expect.objectContaining({
                quantity: 6, suggestedQuantity: 3 })]);
            expect(edited.estimatedTotal).toBe(61.5);

            const sent = await orders.sendPurchaseOrder(order.id);
            expect(sent.status).toBe('sent');
            expect(sent.sentAt).not.toBeNull();
            await expectStatus(orders.updatePurchaseOrder(order.id, { notes: 'x' }), 409);
            await expectStatus(orders.sendPurchaseOrder(order.id), 409);

            const cancelled = await orders.cancelPurchaseOrder(order.id,
                { reason: 'Ya no se necesita', userId: 'uid-admin' });
            expect(cancelled).toMatchObject({ status: 'cancelled',
                cancelReason: 'Ya no se necesita',
                cancelledBy: 'uid-admin' });
            await expectStatus(orders.cancelPurchaseOrder(order.id,
                { reason: 'otra vez', userId: 'uid-admin' }), 409);

            const preview = await previewReport({
                report: 'pedido-proveedor',
                query: { orderId: order.id },
                roleSlug: 'admin',
            });
            expect(preview.rows).toEqual([{
                sku: p1.sku, product: p1.name, quantity: 6, unitCost: 10.25, total: 61.5,
            }]);
            expect(preview.totals).toMatchObject({ quantity: 6, total: 61.5 });
        });

    it('rechaza proveedor inactivo y producto inexistente', async () => {
        const off = await suppliersRepo.createSupplier({ name: 'Baja', isActive: false });
        const p = await newProduct({});
        const base = { params: { windowDays: 30, coverDays: 7 }, userId: 'u' };
        await expectStatus(orders.createPurchaseOrder({ ...base, supplierId: off.id,
            items: [{ productId: p.id, quantity: 1 }] }), 400);
        await expectStatus(orders.createPurchaseOrder({ ...base, supplierId: s1.id,
            items: [{ productId: 'no-existe', quantity: 1 }] }), 404);
    });

    it('altas concurrentes reciben folios consecutivos sin repetir', async () => {
        const p = await newProduct({});
        const before = (await db().collection('counters').doc('purchaseOrders').get())
            .data()?.value as number ?? 0;
        const created = await Promise.all(Array.from({ length: 5 }, () =>
            orders.createPurchaseOrder({
                supplierId: s2.id,
                params: { windowDays: 30, coverDays: 7 },
                items: [{ productId: p.id, quantity: 1 }],
                userId: 'u',
            })));
        expect(created.map((order) => order.folio).sort()).toEqual(
            [1, 2, 3, 4, 5].map((n) => orders.buildPurchaseOrderFolio(before + n)),
        );

        const list = await orders.listPurchaseOrders({ supplierId: s2.id, status: 'draft' });
        expect(list.items).toHaveLength(5);
        const sent = await orders.listPurchaseOrders({ status: 'sent' });
        expect(sent.items.every((order) => order.status === 'sent')).toBe(true);
    });

    it('recordar proveedor: guarda preferredSupplierId con bitácora y null lo quita', async () => {
        const p = await newProduct({});
        await productsService.updateProduct(p.id, { preferredSupplierId: s2.id },
            { userId: 'uid-admin', roleSlug: 'admin' });
        expect((await productsRepo.getProductById(p.id))!.preferredSupplierId).toBe(s2.id);
        const audits = await db().collection('auditLogs')
            .where('entityId', '==', p.id).get();
        expect(audits.docs.map((doc) => doc.data().action)).toContain('product.updated');

        await productsService.updateProduct(p.id, { preferredSupplierId: null });
        expect((await productsRepo.getProductById(p.id))!.preferredSupplierId).toBeUndefined();
    });

    it('una entrada con costo deja lastCostSupplierId', async () => {
        const p = await newProduct({});
        const invoice = await invoicesRepo.createInvoice(invoicesRepo.generateInvoiceId(), {
            supplierId: s1.id,
            invoiceNumber: unique('FAC'),
            invoiceDate: Timestamp.now(),
            totalAmount: 100,
            hasInvoice: false,
        }, 'u');
        await inventoryService.recordEntry({
            invoiceId: invoice.id,
            userId: 'u',
            items: [{ productId: p.id, lotNumber: 'L1', quantity: 2, costPrice: 7,
                expiryDate: '2030-01-31' }],
        });
        expect((await productsRepo.getProductById(p.id))!.lastCostSupplierId).toBe(s1.id);
    });
});
