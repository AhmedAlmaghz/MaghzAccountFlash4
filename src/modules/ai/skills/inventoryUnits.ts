import type { Skill } from './types';

/**
 * Skill: Product units & UOM conversion (English canonical reference).
 */
export const inventoryUnitsSkill: Skill = {
  id: 'inventory-units',
  nameAr: 'خبير وحدات المنتجات',
  descriptionAr: 'دليل تعدد الوحدات: تعريف الوحدات لكل منتج، عوامل التحويل والأسعار الخاصة، والفوترة بالوحدات الكبيرة والصغيرة.',
  nameEn: 'Product Units & UOM Conversion',
  descriptionEn: 'Multi-unit definitions per product, conversion factors, unit-specific prices and multi-unit invoicing.',
  loadingMode: 'trigger',
  triggers: [
    'كرتون', 'كرتونة', 'كراتين', 'درزن', 'درازن', 'دستة', 'شدة', 'علبة', 'علب',
    'وحدة', 'وحدات', 'الوحدات', 'عامل التحويل', 'التحويل', 'بالجملة',
    'carton', 'cartons', 'dozen', 'unit', 'units', 'uom', 'box', 'boxes', 'pack', 'packs',
    'boîte', 'boîtes', 'cartons', 'unidades', 'caja', 'cajas', 'emballage',
  ],
  tags: ['inventory', 'units'],
  priority: 80,
  content: `## Product Units (UOM) Mastery

1. Two levels — never confuse them:
   - Global unit catalog (Settings → Units): company-wide unit names (piece, carton, dozen…). Creating a brand-new global catalog unit is NOT one of your tools — direct the user to the Units settings page (use search.units or search.product_types only to read available catalog units/types).
   - Product-specific units (product_units): links a product to units with a conversion factor, its own salePrice and purchasePrice, optional barcode, and base/default flags.

2. Three core concepts:
   - Base unit (isBase): inventory stock unit — all stock quantities are stored in it. Exactly one per product.
   - Default sale/purchase unit (isDefaultSale / isDefaultPurchase): preselected on invoices when no unit is passed. Default sale unit can be carton while default purchase is piece (or vice versa).
   - Factor: how many BASE units equal 1 of this unit (carton = 12 pieces → factor 12). Price is NEVER derived mechanically from factor — each unit row has its own price (carton 35,000 vs 12 × piece 3,300 = 39,600 — wholesale discount is normal).

3. Tools & invoice rules:
   - Read a product's units: search.product_units with productId (returns unitId, unitName/name, factor, salePrice, purchasePrice, isBase, isDefaultSale, isDefaultPurchase).
   - Define a unit on a product: inventory.create_product_unit (unit name + explicit factor — ask the user for the factor if unknown, NEVER guess 12/24/48!).
   - Edit factor/prices/defaults: inventory.update_product_unit with real row unitId. Delete extra unit: inventory.delete_product_unit (the sole remaining base unit is protected).
   - Invoicing with a pack unit (sales.create_invoice / purchases.create_invoice): resolve productId first (resolution or search.products), then pass line { productId, quantity, unitId } OR { productId, quantity, unitName } — NEVER pass both unitId and unitName on one line (validator rejects it).
   - Price: pass unitPrice ONLY if the user explicitly stated the price for that unit; otherwise omit unitPrice and the tool fills party last price for that unit then that unit's default price from server truth (do NOT multiply base price by factor yourself).
   - Without unitId/unitName the default unit is used — disclose briefly when default unit is a non-base pack unit.

4. Historical integrity & safety:
   - Old documents are frozen (snapshot): changing a factor later never rewrites historical invoices/stock postings — warn the user of this when editing a factor on a unit already used.
   - Never invent unitId or assume factor=1 for pack names. Barcode on a carton differs from piece barcode — use the unit row's barcode when scanned.`,
};
