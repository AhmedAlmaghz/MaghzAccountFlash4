import { describe, it, expect } from 'vitest';
import { planRequest } from './requestPlanner';
import { extractQuantityItemSpans } from './entityRequestExtractor';

describe('entityRequestExtractor — clean per-kind entity spans', () => {
  it('separates customer span from product span instead of feeding blob to both', () => {
    const p = planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 كرتون بسعر 500');
    expect(p.entityRequests).toEqual([
      { text: 'محمد الأحمدي', kind: 'customer' },
      { text: 'كرتون', kind: 'product' },
    ]);
    expect(p.entityRequests.every((e) => !e.text.includes('بسعر'))).toBe(true);
  });

  it('skips unmentioned cash_box/warehouse pre-resolution to avoid fake missing box verdicts', () => {
    const cash = planRequest('فاتورة نقدية للعميل أحمد 5 كرتون بسعر 100');
    expect(cash.entityRequests.find((e) => e.kind === 'cash_box')).toBeUndefined();
    const withBox = planRequest('سجل فاتورة نقدية للعميل أحمد من خزنة الصندوق الرئيسي 5 كرتون بسعر 100');
    const box = withBox.entityRequests.find((e) => e.kind === 'cash_box');
    if (box) expect(box.text).not.toContain('كرتون');
  });

  it('extracts bare preposition customer ("فاتورة لغدرة ب 5 كرتون") without trailing ب', () => {
    const p = planRequest('فاتورة لغدرة ب 5 كرتون');
    const cust = p.entityRequests.find((e) => e.kind === 'customer');
    expect(cust?.text).toBe('غدرة');
    const prod = p.entityRequests.find((e) => e.kind === 'product');
    expect(prod?.text).toBe('كرتون');
  });

  it('extracts multiple item spans and skips price-position numbers', () => {
    const items = extractQuantityItemSpans('10 كرتون بـ 500 و5 علب بـ 200');
    expect(items).toEqual(['كرتون', 'علب']);
  });

  it('handles English multi-line invoices, date stripping and clean spans', () => {
    const p = planRequest('Create a sales invoice for customer Ahmed Ali: 10 cartons of mango juice at 500 each and 5 boxes at 200 on 15 March 2026');
    expect(p.intent).toBe('sales.invoice');
    expect(p.slots.lines).toEqual([{ quantity: 10, unitPrice: 500 }, { quantity: 5, unitPrice: 200 }]);
    expect(p.slots.date).toBe('2026-03-15');
    expect(p.entityRequests).toEqual([
      { text: 'Ahmed Ali', kind: 'customer' },
      { text: 'mango juice', kind: 'product' },
      { text: 'boxes', kind: 'product' },
    ]);
  });

  it('handles French decimal comma prices and currency words', () => {
    const p = planRequest('Crée une facture de vente pour le client Ahmed 12 cartons à 12,50 € en espèces');
    expect(p.intent).toBe('sales.invoice');
    expect(p.slots.paymentType).toBe('cash');
    expect(p.slots.lines).toEqual([{ quantity: 12, unitPrice: 12.5 }]);
    expect(p.entityRequests).toEqual([
      { text: 'Ahmed', kind: 'customer' },
      { text: 'cartons', kind: 'product' },
    ]);
  });

  it('handles Spanish invoice and receipt commands', () => {
    const inv = planRequest('Crea una factura de venta para el cliente Carlos Pérez 8 cajas a 250 en efectivo');
    expect(inv.intent).toBe('sales.invoice');
    expect(inv.slots.paymentType).toBe('cash');
    expect(inv.entityRequests[0]).toEqual({ text: 'Carlos Pérez', kind: 'customer' });
    const rec = planRequest('Cobrar un recibo del cliente Ahmed por 800');
    expect(rec.intent).toBe('accounting.receipt');
    expect(rec.entityRequests).toEqual([{ text: 'Ahmed', kind: 'customer' }]);
  });

  it('never pre-resolves a NEW master name being created ("اسمه عمر") as an existing employee', () => {
    const emp = planRequest('أضف موظف جديد اسمه عمر');
    expect(emp.intent).toBe('hr.employee');
    expect(emp.entityRequests).toEqual([]);
    const prod = planRequest('Create a new product named Mango Juice');
    expect(prod.intent).toBe('inventory.product');
    expect(prod.entityRequests).toEqual([]);
  });

  it('strips Arabic question marks from entity queries and never builds legs from Latin Dr/Cr noise', () => {
    const q = planRequest('ما رصيد العميل أحمد؟');
    expect(q.entityRequests).toEqual([{ text: 'أحمد', kind: 'customer' }]);
    const j = planRequest('Debit 1000 Cash account, credit 1000 Sales account');
    expect(j.intent).toBe('accounting.journal');
    expect(j.slots.journalLegs).toEqual([
      { accountText: 'cash', debit: 1000 },
      { accountText: 'sales', credit: 1000 },
    ]);
  });
});
