import type { ToolDefinition } from '../../types';
import { hrApi } from '@/modules/hr/api';
import { coreApi } from '@/modules/core/api';
import {
  getDocumentSequences,
  updateDocumentSequence,
  createProductType,
  updateProductType,
  deleteProductType,
  createUnit,
  updateUnit,
  deleteUnit,
  createCashBox,
  updateCashBox,
  deleteCashBox,
  getCashBoxes,
  createCostCenter,
  updateCostCenter,
  deleteCostCenter,
  updateDefaultAccount,
  applyDefaultTemplate,
} from '@/core/api';
import {
  num,
  str,
} from './shared';
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { useAppStore } from '@/core/store';
import {
  BUILT_IN_THEMES,
  isBuiltInTheme,
  isValidHex,
  normalizeHex,
  withThemeDefaults,
  type ThemeDefinition,
  type ThemeFont,
} from '@/core/theme/themes';
import {
  THEME_STYLE_PRESETS,
  generateTheme,
} from '@/core/theme/themeGenerator';

/**
 * WRITE tools — الإعدادات (21 أداة).
 * Split from the former monolithic writeTools.ts (Phase 77): identical
 * behaviour, smaller merge-conflict surface. Shared helpers in ./shared;
 * every tool stays behind its confirmation-card gate (dangerLevel:
 * 'write') with central audit logging in the tool executor.
 */
export const settingsWriteTools: ToolDefinition[] = [
  // ─── ─── Settings: Update Company ─────────────────────────────────────── ───
  {
    name: 'settings.update_company',
    labelAr: 'تعديل بيانات الشركة',
    descriptionAr: 'يُحدّث معلومات الشركة — الاسم، الرقم الضريبي، العنوان، الهاتف، البريد الإلكتروني.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'اسم الشركة' },
        taxNumber: { type: 'string', description: 'الرقم الضريبي (يقبل taxId كبديل)' },
        taxId: { type: 'string', description: 'بديل لـ taxNumber' },
        address: { type: 'string', description: 'العنوان' },
        phone: { type: 'string', description: 'رقم الهاتف' },
        email: { type: 'string', description: 'البريد الإلكتروني' },
      },
    },
    summarizeArgs: (a) => `تعديل بيانات الشركة: ${String((a as Record<string, unknown>).name || '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      // Phase-0 fix: coreApi.updateCompany REQUIRES data.id (its guard
      // rejects without it), but this tool never set it — the tool was
      // dead in production while its mock-based test stayed green. The
      // company comes from the executor-injected ctx, never from the LLM.
      if (!ctx?.companyId) return { error: 'معرف الشركة غير متوفر في الجلسة' };
      const data: Record<string, unknown> = { id: ctx.companyId };
      if (args.name !== undefined) data.name = str(args.name);
      // P1 fix: the Company field is taxNumber — the old data.taxId was
      // never read by any update path, so the tax number could never be set
      // through the agent. Accept both spellings.
      if (args.taxNumber !== undefined) data.taxNumber = str(args.taxNumber);
      else if (args.taxId !== undefined) data.taxNumber = str(args.taxId);
      if (args.address !== undefined) data.address = str(args.address);
      if (args.phone !== undefined) data.phone = str(args.phone);
      if (args.email !== undefined) data.email = str(args.email);
      if (Object.keys(data).length === 1) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await coreApi.updateCompany(data as Parameters<typeof coreApi.updateCompany>[0]);
      if (!res.success) return { error: res.error || 'فشل تعديل بيانات الشركة' };
      return { updated: true, ...data };
    },
  },

  // ─── ─── Settings: Update Branch ──────────────────────────────────────── ───
  {
    name: 'settings.update_branch',
    labelAr: 'تعديل فرع',
    descriptionAr: 'يُحدّث بيانات فرع — الاسم، العنوان، الهاتف، حالة التفعيل. استخدم search.branches أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        branchId: { type: 'string', description: 'معرف الفرع (من search.branches)' },
        name: { type: 'string', description: 'الاسم الجديد' },
        address: { type: 'string', description: 'العنوان الجديد' },
        phone: { type: 'string', description: 'رقم الهاتف الجديد' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['branchId'],
    },
    summarizeArgs: (a) => `تعديل فرع: ${String((a as Record<string, unknown>).branchId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const branchId = str(args.branchId);
      if (!branchId) return { error: 'branchId مطلوب' };
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = str(args.name);
      if (args.address !== undefined) data.address = str(args.address);
      if (args.phone !== undefined) data.phone = str(args.phone);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      // P0-3 fix: the real signature is updateBranch(companyId, id, …) — the
      // swapped (branchId, companyId) form passed validation (both UUIDs) and
      // silently updated 0 rows while reporting { updated: true }.
      const res = await coreApi.updateBranch(ctx.companyId, branchId, data, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل تعديل الفرع' };
      return { updated: true, branchId };
    },
  },

  // ─── ─── Settings: Get Document Sequences ──────────────────────────────── ───
  {
    name: 'settings.get_document_sequences',
    labelAr: 'عرض تسلسلات المستندات',
    descriptionAr: 'يعرض قائمة تسلسلات المستندات (فواتير، أوامر، سندات) مع الأرقام الحالية والبادئات.',
    permission: 'settings.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {},
    },
    summarizeArgs: () => 'عرض تسلسلات المستندات',
    execute: async (_args, ctx) => {
      const res = await getDocumentSequences(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب تسلسلات المستندات' };
      return { sequences: res.data };
    },
  },

  // ─── ─── Settings: Update Document Sequence ────────────────────────────── ───
  {
    name: 'settings.update_document_sequence',
    labelAr: 'تعديل تسلسل مستند',
    descriptionAr: 'يُحدّث تسلسل مستند — البادئة، الرقم الحالي، خطوة الترقيم، التفعيل. استخدم settings.get_document_sequences أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        sequenceId: { type: 'string', description: 'معرف التسلسل (UUID)' },
        prefix: { type: 'string', description: 'البادئة الجديدة (مثل INV-)' },
        currentNumber: { type: 'number', description: 'الرقم الحالي' },
        incrementStep: { type: 'number', description: 'خطوة الترقيم' },
        isActive: { type: 'boolean', description: 'تفعيل التسلسل' },
      },
      required: ['sequenceId'],
    },
    summarizeArgs: (a) => `تعديل تسلسل مستند: ${String((a as Record<string, unknown>).sequenceId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const sequenceId = str(args.sequenceId);
      if (!sequenceId) return { error: 'sequenceId مطلوب — استخدم settings.get_document_sequences أولاً' };
      const data: Record<string, unknown> = {};
      if (args.prefix !== undefined) data.prefix = str(args.prefix);
      if (args.currentNumber !== undefined) {
        // P1 fix: a bad currentNumber/step locks numbering for the WHOLE
        // document type company-wide — getNextDocumentNumber fails 10
        // attempts on every document of that type forever. Validate here
        // (the API layer accepts anything).
        const n = num(args.currentNumber);
        if (!Number.isFinite(n) || n < 0) return { error: 'الرقم الحالي يجب أن يكون عدداً موجباً (0 أو أكثر)' };
        data.currentNumber = Math.floor(n);
      }
      if (args.incrementStep !== undefined) {
        const s = num(args.incrementStep);
        if (!Number.isFinite(s) || s < 1) return { error: 'خطوة الترقيم يجب أن تكون عدداً صحيحاً موجباً (1 أو أكثر) — القيمة 0 تقفل الترقيم نهائياً' };
        data.incrementStep = Math.floor(s);
      }
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await updateDocumentSequence(sequenceId, data, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل تسلسل المستند' };
      return { updated: true, sequenceId };
    },
  },

  // ─── ─── Settings: Create Product Type ─────────────────────────────────── ───
  {
    name: 'settings.create_product_type',
    labelAr: 'إضافة نوع منتج',
    descriptionAr: 'يُضيف نوع منتج جديد — الاسم (عربي/إنجليزي) وحالة التفعيل.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم النوع بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'اسم النوع بالإنجليزية' },
        isActive: { type: 'boolean', description: 'حالة التفعيل', default: true },
      },
      required: [],
    },
    summarizeArgs: (a) => `إضافة نوع منتج: ${String((a as Record<string, unknown>).nameAr ?? (a as Record<string, unknown>).name ?? '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      const nameAr = str(args.nameAr) ?? str(args.name);
      if (!nameAr) return { error: 'nameAr مطلوب (يقبل name كبديل)' };
      const data: Record<string, unknown> = { nameAr, companyId: ctx.companyId };
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      data.isActive = args.isActive !== undefined ? Boolean(args.isActive) : true;
      const res = await createProductType(data as Parameters<typeof createProductType>[0]);
      if (!res.success) return { error: res.error || 'فشل إضافة نوع المنتج' };
      return { created: true, id: res.id };
    },
  },

  // ─── ─── Settings: Update Product Type ─────────────────────────────────── ───
  {
    name: 'settings.update_product_type',
    labelAr: 'تعديل نوع منتج',
    descriptionAr: 'يُحدّث نوع منتج — الاسم (عربي/إنجليزي)، حالة التفعيل. استخدم settings.get_product_types أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        productTypeId: { type: 'string', description: 'معرف نوع المنتج (UUID)' },
        nameAr: { type: 'string', description: 'الاسم بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'الاسم بالإنجليزية' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['productTypeId'],
    },
    summarizeArgs: (a) => `تعديل نوع منتج: ${String((a as Record<string, unknown>).productTypeId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const productTypeId = str(args.productTypeId);
      if (!productTypeId) return { error: 'productTypeId مطلوب — استخدم settings.get_product_types أولاً' };
      const data: Record<string, unknown> = {};
      const updNameAr = str(args.nameAr) ?? str(args.name);
      if (updNameAr !== undefined) data.nameAr = updNameAr;
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await updateProductType(productTypeId, data, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل نوع المنتج' };
      return { updated: true, productTypeId };
    },
  },

  // ─── ─── Settings: Delete Product Type ─────────────────────────────────── ───
  {
    name: 'settings.delete_product_type',
    labelAr: 'حذف نوع منتج',
    descriptionAr: 'يحذف نوع منتج. استخدم settings.get_product_types أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        productTypeId: { type: 'string', description: 'معرف نوع المنتج (UUID)' },
      },
      required: ['productTypeId'],
    },
    summarizeArgs: (a) => `حذف نوع منتج: ${a.productTypeId}`,
    execute: async (args, ctx) => {
      const productTypeId = str(args.productTypeId);
      if (!productTypeId) return { error: 'productTypeId مطلوب — استخدم settings.get_product_types أولاً' };
      const res = await deleteProductType(productTypeId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف نوع المنتج' };
      return { deleted: true, productTypeId };
    },
  },

  // ─── ─── Settings: Create Unit ─────────────────────────────────────────── ───
  {
    name: 'settings.create_unit',
    labelAr: 'إضافة وحدة قياس',
    descriptionAr: 'يُضيف وحدة قياس جديدة — الاسم (عربي/إنجليزي)، معامل التحويل، رمز الوحدة، وحدة أساسية.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم الوحدة بالعربية (مثل: كيلوغرام)' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'اسم الوحدة بالإنجليزية (مثل: kg)' },
        code: { type: 'string', description: 'رمز الوحدة (مثل: كجم)' },
        conversionFactor: { type: 'number', description: 'معامل التحويل إلى الوحدة الأساسية' },
        baseUnitId: { type: 'string', description: 'معرف الوحدة الأساسية (UUID)' },
        isActive: { type: 'boolean', description: 'حالة التفعيل', default: true },
      },
      required: [],
    },
    summarizeArgs: (a) => `إضافة وحدة قياس: ${String((a as Record<string, unknown>).nameAr ?? (a as Record<string, unknown>).name ?? '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      const nameAr = str(args.nameAr) ?? str(args.name);
      if (!nameAr) return { error: 'nameAr مطلوب (يقبل name كبديل)' };
      const data: Record<string, unknown> = { nameAr, companyId: ctx.companyId };
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.code !== undefined) data.code = str(args.code);
      if (args.conversionFactor !== undefined) data.conversionFactor = num(args.conversionFactor);
      if (args.baseUnitId !== undefined) data.baseUnitId = str(args.baseUnitId);
      data.isActive = args.isActive !== undefined ? Boolean(args.isActive) : true;
      const res = await createUnit(data as Parameters<typeof createUnit>[0]);
      if (!res.success) return { error: res.error || 'فشل إضافة وحدة القياس' };
      return { created: true, id: res.id };
    },
  },

  // ─── ─── Settings: Update Unit ─────────────────────────────────────────── ───
  {
    name: 'settings.update_unit',
    labelAr: 'تعديل وحدة قياس',
    descriptionAr: 'يُحدّث وحدة قياس — الاسم، الرمز، معامل التحويل، التفعيل. استخدم settings.get_units أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        unitId: { type: 'string', description: 'معرف الوحدة (UUID)' },
        nameAr: { type: 'string', description: 'الاسم بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'الاسم بالإنجليزية' },
        code: { type: 'string', description: 'رمز الوحدة' },
        conversionFactor: { type: 'number', description: 'معامل التحويل' },
        baseUnitId: { type: 'string', description: 'معرف الوحدة الأساسية' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['unitId'],
    },
    summarizeArgs: (a) => `تعديل وحدة قياس: ${String((a as Record<string, unknown>).unitId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const unitId = str(args.unitId);
      if (!unitId) return { error: 'unitId مطلوب — استخدم settings.get_units أولاً' };
      const data: Record<string, unknown> = {};
      const updUnitName = str(args.nameAr) ?? str(args.name);
      if (updUnitName !== undefined) data.nameAr = updUnitName;
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.code !== undefined) data.code = str(args.code);
      if (args.conversionFactor !== undefined) data.conversionFactor = num(args.conversionFactor);
      if (args.baseUnitId !== undefined) data.baseUnitId = str(args.baseUnitId);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await updateUnit(unitId, data, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل وحدة القياس' };
      return { updated: true, unitId };
    },
  },

  // ─── ─── Settings: Delete Unit ─────────────────────────────────────────── ───
  {
    name: 'settings.delete_unit',
    labelAr: 'حذف وحدة قياس',
    descriptionAr: 'يحذف وحدة قياس. استخدم settings.get_units أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        unitId: { type: 'string', description: 'معرف الوحدة (UUID)' },
      },
      required: ['unitId'],
    },
    summarizeArgs: (a) => `حذف وحدة قياس: ${a.unitId}`,
    execute: async (args, ctx) => {
      const unitId = str(args.unitId);
      if (!unitId) return { error: 'unitId مطلوب — استخدم settings.get_units أولاً' };
      const res = await deleteUnit(unitId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف وحدة القياس' };
      return { deleted: true, unitId };
    },
  },

  // ─── ─── Settings: Create Cash Box ─────────────────────────────────────── ───
  {
    name: 'settings.create_cash_box',
    labelAr: 'إضافة صندوق نقدي',
    descriptionAr: 'يُضيف صندوق نقدي جديد — الاسم والرصيد الافتتاحي/الحالي وحالة التفعيل.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم الصندوق (إلزامي — يقبل name كبديل)' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        openingBalance: { type: 'number', description: 'الرصيد الافتتاحي/الحالي للصندوق', default: 0 },
        isActive: { type: 'boolean', description: 'حالة التفعيل', default: true },
      },
      required: [],
    },
    summarizeArgs: (a) => `إضافة صندوق نقدي: ${String((a as Record<string, unknown>).nameAr ?? (a as Record<string, unknown>).name ?? '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      const nameAr = str(args.nameAr) ?? str(args.name);
      if (!nameAr) return { error: 'nameAr مطلوب (يقبل name كبديل)' };
      // The CashBox column is `currentBalance`; the old payload passed
      // `openingBalance`, which the INSERT never read (the cast hid it) —
      // every box was created with a null/zero balance while reporting success.
      const data = {
        // CashBox has a single `name` column (no name_ar/name_en/description).
        name: nameAr,
        companyId: ctx.companyId,
        currentBalance: args.openingBalance !== undefined ? num(args.openingBalance) : 0,
        isActive: args.isActive !== undefined ? Boolean(args.isActive) : true,
      } as Parameters<typeof createCashBox>[0];
      const res = await createCashBox(data);
      if (!res.success) return { error: res.error || 'فشل إضافة الصندوق النقدي' };
      return { created: true, id: res.id, currentBalance: data.currentBalance };
    },
  },

  // ─── ─── Settings: Update Cash Box ─────────────────────────────────────── ───
  {
    name: 'settings.update_cash_box',
    labelAr: 'تعديل صندوق نقدي',
    descriptionAr: 'يُحدّث صندوق نقدي — الاسم، الرصيد الحالي، التفعيل (الحقول غير الممررة تبقى كما هي). استخدم settings.get_cash_boxes أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        cashBoxId: { type: 'string', description: 'معرف الصندوق (UUID)' },
        nameAr: { type: 'string', description: 'الاسم (يقبل name كبديل)' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        openingBalance: { type: 'number', description: 'الرصيد الحالي/الافتتاحي' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['cashBoxId'],
    },
    summarizeArgs: (a) => `تعديل صندوق نقدي: ${String((a as Record<string, unknown>).cashBoxId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const cashBoxId = str(args.cashBoxId);
      if (!cashBoxId) return { error: 'cashBoxId مطلوب — استخدم settings.get_cash_boxes أولاً' };
      const data: Record<string, unknown> = {};
      const updBoxName = str(args.nameAr) ?? str(args.name);
      // CashBox uses `name` (no nameAr/nameEn on the row).
      if (updBoxName !== undefined) data.name = updBoxName;
      // `currentBalance` is the real column (see create_cash_box).
      if (args.openingBalance !== undefined) data.currentBalance = num(args.openingBalance);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };

      // updateCashBox writes the FULL row: a partial payload would null the
      // name/code/account. Merge onto the current row first.
      const boxesRes = await getCashBoxes(ctx.companyId);
      const existing = boxesRes.success ? boxesRes.data?.find((b) => b.id === cashBoxId) : undefined;
      if (!existing) return { error: 'الصندوق غير موجود في هذه الشركة — استخدم settings.get_cash_boxes أولاً' };
      const merged = { ...existing, ...data, companyId: ctx.companyId };
      const res = await updateCashBox(cashBoxId, merged, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل الصندوق النقدي' };
      return { updated: true, cashBoxId };
    },
  },

  // ─── ─── Settings: Delete Cash Box ─────────────────────────────────────── ───
  {
    name: 'settings.delete_cash_box',
    labelAr: 'حذف صندوق نقدي',
    descriptionAr: 'يحذف صندوق نقدي. استخدم settings.get_cash_boxes أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        cashBoxId: { type: 'string', description: 'معرف الصندوق (UUID)' },
      },
      required: ['cashBoxId'],
    },
    summarizeArgs: (a) => `حذف صندوق نقدي: ${a.cashBoxId}`,
    execute: async (args, ctx) => {
      const cashBoxId = str(args.cashBoxId);
      if (!cashBoxId) return { error: 'cashBoxId مطلوب — استخدم settings.get_cash_boxes أولاً' };
      const res = await deleteCashBox(cashBoxId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف الصندوق النقدي' };
      return { deleted: true, cashBoxId };
    },
  },

  // ─── ─── Settings: Create Cost Center ──────────────────────────────────── ───
  {
    name: 'settings.create_cost_center',
    labelAr: 'إضافة مركز تكلفة',
    descriptionAr: 'يُضيف مركز تكلفة جديد — الاسم (عربي/إنجليزي)، الكود، الوصف، مركز تكلفة أب.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم المركز بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'اسم المركز بالإنجليزية' },
        code: { type: 'string', description: 'كود المركز' },
        description: { type: 'string', description: 'وصف المركز' },
        parentId: { type: 'string', description: 'معرف المركز الأب (UUID — اختياري)' },
        isActive: { type: 'boolean', description: 'حالة التفعيل', default: true },
      },
      required: [],
    },
    summarizeArgs: (a) => `إضافة مركز تكلفة: ${String((a as Record<string, unknown>).nameAr ?? (a as Record<string, unknown>).name ?? '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      const nameAr = str(args.nameAr) ?? str(args.name);
      if (!nameAr) return { error: 'nameAr مطلوب (يقبل name كبديل)' };
      const data: Record<string, unknown> = { nameAr, companyId: ctx.companyId };
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.code !== undefined) data.code = str(args.code);
      if (args.description !== undefined) data.description = str(args.description);
      if (args.parentId !== undefined) data.parentId = str(args.parentId);
      data.isActive = args.isActive !== undefined ? Boolean(args.isActive) : true;
      const res = await createCostCenter(data as Parameters<typeof createCostCenter>[0]);
      if (!res.success) return { error: res.error || 'فشل إضافة مركز التكلفة' };
      return { created: true, id: res.id };
    },
  },

  // ─── ─── Settings: Update Cost Center ──────────────────────────────────── ───
  {
    name: 'settings.update_cost_center',
    labelAr: 'تعديل مركز تكلفة',
    descriptionAr: 'يُحدّث مركز تكلفة — الاسم، الكود، الوصف، المركز الأب، التفعيل. استخدم settings.get_cost_centers أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        costCenterId: { type: 'string', description: 'معرف المركز (UUID)' },
        nameAr: { type: 'string', description: 'الاسم بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'الاسم بالإنجليزية' },
        code: { type: 'string', description: 'الكود' },
        description: { type: 'string', description: 'الوصف' },
        parentId: { type: 'string', description: 'معرف المركز الأب' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['costCenterId'],
    },
    summarizeArgs: (a) => `تعديل مركز تكلفة: ${String((a as Record<string, unknown>).costCenterId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const costCenterId = str(args.costCenterId);
      if (!costCenterId) return { error: 'costCenterId مطلوب — استخدم settings.get_cost_centers أولاً' };
      const data: Record<string, unknown> = {};
      const updCcName = str(args.nameAr) ?? str(args.name);
      if (updCcName !== undefined) data.nameAr = updCcName;
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.code !== undefined) data.code = str(args.code);
      if (args.description !== undefined) data.description = str(args.description);
      if (args.parentId !== undefined) data.parentId = str(args.parentId);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await updateCostCenter(costCenterId, data, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل مركز التكلفة' };
      return { updated: true, costCenterId };
    },
  },

  // ─── ─── Settings: Delete Cost Center ──────────────────────────────────── ───
  {
    name: 'settings.delete_cost_center',
    labelAr: 'حذف مركز تكلفة',
    descriptionAr: 'يحذف مركز تكلفة. استخدم settings.get_cost_centers أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        costCenterId: { type: 'string', description: 'معرف المركز (UUID)' },
      },
      required: ['costCenterId'],
    },
    summarizeArgs: (a) => `حذف مركز تكلفة: ${a.costCenterId}`,
    execute: async (args, ctx) => {
      const costCenterId = str(args.costCenterId);
      if (!costCenterId) return { error: 'costCenterId مطلوب — استخدم settings.get_cost_centers أولاً' };
      const res = await deleteCostCenter(costCenterId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف مركز التكلفة' };
      return { deleted: true, costCenterId };
    },
  },

  // ─── ─── Settings: Create Payroll Component ────────────────────────────── ───
  {
    name: 'settings.create_payroll_component',
    labelAr: 'إضافة عنصر راتب',
    descriptionAr: 'يُضيف عنصر راتب جديد — الاسم، النوع (إضافة/خصم)، طريقة الحساب، القيمة.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم العنصر بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'اسم العنصر بالإنجليزية' },
        type: { type: 'string', description: 'النوع: allowance/earning/إضافة/بدل/حافز (إضافة) أو deduction/خصم/استقطاع/غياب/تأخير/أقساط (خصم)' },
        calculationMethod: { type: 'string', enum: ['fixed', 'percentage'], description: 'طريقة الحساب: ثابت (fixed) أو نسبة (percentage)' },
        value: { type: 'number', description: 'القيمة (المبلغ الثابت أو النسبة المئوية)' },
        isActive: { type: 'boolean', description: 'حالة التفعيل', default: true },
      },
      required: ['type'],
    },
    summarizeArgs: (a) => `إضافة عنصر راتب: ${String((a as Record<string, unknown>).nameAr ?? (a as Record<string, unknown>).name ?? '').slice(0, 30)}`,
    execute: async (args, ctx) => {
      const nameAr = str(args.nameAr) ?? str(args.name);
      if (!nameAr) return { error: 'nameAr مطلوب (يقبل name كبديل)' };
      const rawType = str(args.type);
      if (!rawType) return { error: 'type مطلوب — allowance/إضافة أو deduction/خصم' };
      // Map Arabic + legacy tool vocabulary to the payroll_components enum.
      // Earning side: allowance/earning/إضافة/بدل/بدلات/حافز/حوافز/راتب/أساسي.
      // Deduction side: deduction/خصم/استقطاع/غياب/تأخير/أقساط/قسط/جزاء.
      const normType = normalizeArabic(rawType);
      const type = /deduction|خصم|استقطاع|غياب|تاخير|تأخير|اقساط|أقساط|قسط|جزاء|سلف/.test(normType)
        ? 'deduction' as const
        : 'earning' as const;
      const res = await hrApi.createPayrollComponent({
        companyId: ctx.companyId,
        nameAr,
        nameEn: str(args.nameEn),
        type,
        calculationMethod: str(args.calculationMethod) as 'fixed' | 'percentage' | undefined,
        defaultAmount: args.value !== undefined ? num(args.value) : 0,
        isActive: args.isActive !== undefined ? Boolean(args.isActive) : true,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إضافة عنصر الراتب' };
      return { created: true, id: res.id };
    },
  },

  // ─── ─── Settings: Update Payroll Component ────────────────────────────── ───
  {
    name: 'settings.update_payroll_component',
    labelAr: 'تعديل عنصر راتب',
    descriptionAr: 'يُحدّث عنصر راتب — الاسم، النوع، طريقة الحساب، القيمة، التفعيل. استخدم settings.get_payroll_components أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        componentId: { type: 'string', description: 'معرف العنصر (UUID)' },
        nameAr: { type: 'string', description: 'الاسم بالعربية' },
        name: { type: 'string', description: 'بديل لـ nameAr' },
        nameEn: { type: 'string', description: 'الاسم بالإنجليزية' },
        type: { type: 'string', description: 'النوع: allowance/إضافة أو deduction/خصم' },
        calculationMethod: { type: 'string', enum: ['fixed', 'percentage'], description: 'طريقة الحساب' },
        value: { type: 'number', description: 'القيمة' },
        isActive: { type: 'boolean', description: 'حالة التفعيل' },
      },
      required: ['componentId'],
    },
    summarizeArgs: (a) => `تعديل عنصر راتب: ${String((a as Record<string, unknown>).componentId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const componentId = str(args.componentId);
      if (!componentId) return { error: 'componentId مطلوب — استخدم settings.get_payroll_components أولاً' };
      const data: Parameters<typeof hrApi.updatePayrollComponent>[2] = {};
      const updNameAr = str(args.nameAr) ?? str(args.name);
      if (updNameAr !== undefined) data.nameAr = updNameAr;
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.type !== undefined) {
        const rawType = str(args.type) ?? '';
        data.type = /deduction|خصم|استقطاع|غياب|تاخير|تأخير|اقساط|أقساط|قسط|جزاء|سلف/.test(normalizeArabic(rawType))
          ? 'deduction'
          : 'earning';
      }
      if (args.calculationMethod !== undefined) data.calculationMethod = str(args.calculationMethod) as 'fixed' | 'percentage' | 'formula';
      if (args.value !== undefined) data.defaultAmount = num(args.value);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await hrApi.updatePayrollComponent(componentId, ctx.companyId, data, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل تعديل عنصر الراتب' };
      return { updated: true, componentId };
    },
  },

  // ─── ─── Settings: Deactivate Payroll Component ────────────────────────── ───
  {
    name: 'settings.deactivate_payroll_component',
    labelAr: 'تعطيل عنصر راتب',
    descriptionAr: 'يعطّل عنصر راتب (بدون حذف — العناصر المرتبطة بمسيرات سابقة تبقى سليمة). لن يستخدمه محرك الرواتب في الحسابات القادمة. استخدم settings.get_payroll_components أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        componentId: { type: 'string', description: 'معرف العنصر (UUID)' },
      },
      required: ['componentId'],
    },
    summarizeArgs: (a) => `تعطيل عنصر راتب: ${String((a as Record<string, unknown>).componentId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const componentId = str(args.componentId);
      if (!componentId) return { error: 'componentId مطلوب — استخدم settings.get_payroll_components أولاً' };
      const res = await hrApi.deactivatePayrollComponent(componentId, ctx.companyId, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل تعطيل عنصر الراتب' };
      return { deactivated: true, componentId, note: 'لن يستخدمه محرك الرواتب في الحسابات القادمة — المسيرات السابقة كما هي' };
    },
  },

  // ─── ─── Settings: Update Default Account ──────────────────────────────── ───
  {
    name: 'settings.update_default_account',
    labelAr: 'تعديل حساب افتراضي',
    descriptionAr: 'يُحدّث الحساب الافتراضي لنوع معين — يربط حساباً أو يفصل الحساب (بإرسال "none"). استخدم settings.get_default_accounts أولاً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        defaultAccountId: { type: 'string', description: 'معرف الحساب الافتراضي (UUID من settings.get_default_accounts)' },
        accountId: { type: ['string', 'null'], description: 'معرف الحساب من شجرة الحسابات (UUID — أرسل "none" أو null لفصل الحساب)' },
      },
      required: ['defaultAccountId', 'accountId'],
    },
    summarizeArgs: (a) => `تعديل حساب افتراضي: ${String((a as Record<string, unknown>).defaultAccountId || '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const defaultAccountId = str(args.defaultAccountId);
      if (!defaultAccountId) return { error: 'defaultAccountId مطلوب — استخدم settings.get_default_accounts أولاً' };
      // P2 fix: the old schema declared `type: 'string'` while the docs
      // promised "send null to unlink" — the model could never actually send
      // null, and a literal "null" string matched zero rows with success.
      // Accept explicit "none"/null/empty as unlink; anything else must be a
      // non-empty UUID string.
      const raw = args.accountId;
      const accountId =
        raw === null || raw === undefined || (typeof raw === 'string' && (raw.trim() === '' || raw.trim().toLowerCase() === 'none'))
          ? null
          : typeof raw === 'string' && raw.trim()
            ? raw.trim()
            : null;
      if (raw !== null && raw !== undefined && accountId === null && typeof raw !== 'string') {
        return { error: 'accountId يجب أن يكون UUID أو "none" للفصل' };
      }
      const res = await updateDefaultAccount(defaultAccountId, accountId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل تعديل الحساب الافتراضي' };
      return { updated: true, defaultAccountId };
    },
  },

  // ─── ─── Settings: Apply Default Template ────────────────────────────────── ───
  {
    name: 'settings.apply_default_template',
    labelAr: 'تطبيق نموذج حسابات افتراضي',
    descriptionAr: 'يطبق نموذج حسابات افتراضي على الحسابات الافتراضية للنظام. الخيارات: trading (تجاري)، manufacturing (تصنيعي)، services (خدمي). يحذّر: هذا يستبدل الحسابات الافتراضية الحالية.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        template: {
          type: 'string',
          enum: ['trading', 'manufacturing', 'services'],
          description: 'نموذج الحسابات: trading (تجاري)، manufacturing (تصنيعي)، services (خدمي)',
        },
      },
      required: ['template'],
    },
    summarizeArgs: (a) => `تطبيق نموذج ${(a as Record<string, unknown>).template}`,
    execute: async (args, ctx) => {
      const template = str(args.template);
      if (!template || !['trading', 'manufacturing', 'services'].includes(template)) {
        return { error: 'template يجب أن يكون واحداً من: trading، manufacturing، services' };
      }
      const res = await applyDefaultTemplate(ctx.companyId, template as 'trading' | 'manufacturing' | 'services');
      if (!res.success) return { error: res.error || 'فشل تطبيق نموذج الحسابات' };
      return { applied: true, template };
    },
  },

  // ─── ─── Settings: List Themes ─────────────────────────────────────────── ───
  {
    name: 'settings.list_themes',
    labelAr: 'عرض الثيمات',
    descriptionAr: 'يعرض كل الثيمات: المدمجة (زمردي فاتح/داكن) والمخصصة، مع تمييز الثيم النشط. استخدمه قبل التعديل أو التفعيل أو الحذف.',
    permission: 'settings.view',
    dangerLevel: 'read',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: async () => {
      const state = useAppStore.getState();
      const slim = (t: ThemeDefinition) => ({ id: t.id, nameAr: t.nameAr, nameEn: t.nameEn, mode: t.mode });
      return {
        activeThemeId: state.themeId,
        builtIn: BUILT_IN_THEMES.map(slim),
        custom: (state.customThemes || []).map(slim),
      };
    },
  },

  // ─── ─── Settings: Generate Theme ──────────────────────────────────────── ───
  {
    name: 'settings.generate_theme',
    labelAr: 'توليد ثيم',
    descriptionAr: 'يولّد ثيماً متناسقاً كاملاً من لون أساسي أو نمط جاهز (ocean/desert/forest/royal/sunset/rose) مع الوضع (فاتح/داكن) والخط، ثم يفعّله فوراً. الألوان المشتقة (الخلفيات، القائمة، الروابط) تُحسب تلقائياً.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم الثيم بالعربية' },
        nameEn: { type: 'string', description: 'اسم الثيم بالإنجليزية' },
        mode: { type: 'string', enum: ['light', 'dark'], description: 'الوضع: light (فاتح) أو dark (داكن)' },
        primary: { type: 'string', description: 'اللون الأساسي بصيغة hex (مثال #0B7A5E)' },
        accent: { type: 'string', description: 'لون التمييز بصيغة hex (يُشتق تلقائياً إن تُرك)' },
        style: { type: 'string', enum: Object.keys(THEME_STYLE_PRESETS), description: 'نمط جاهز يُستخدم عند غياب primary' },
        font: { type: 'string', enum: ['cairo', 'inter', 'plex', 'system'], description: 'الخط' },
      },
    },
    summarizeArgs: (a) => {
      const r = a as Record<string, unknown>;
      return `توليد ثيم: ${String(r.nameAr || r.style || r.primary || 'مخصص').slice(0, 30)} (${r.mode === 'dark' ? 'داكن' : 'فاتح'})`;
    },
    execute: async (args) => {
      const def = generateTheme({
        nameAr: str(args.nameAr),
        nameEn: str(args.nameEn),
        mode: args.mode === 'dark' ? 'dark' : 'light',
        primary: str(args.primary),
        accent: str(args.accent),
        style: str(args.style),
        font: str(args.font) as ThemeFont | undefined,
      });
      useAppStore.getState().addCustomTheme(def);
      return { created: true, activated: true, id: def.id, nameAr: def.nameAr, mode: def.mode, primary: def.primary, accent: def.accent };
    },
  },

  // ─── ─── Settings: Create Theme ────────────────────────────────────────── ───
  {
    name: 'settings.create_theme',
    labelAr: 'إنشاء ثيم يدوي',
    descriptionAr: 'ينشئ ثيماً مخصصاً من لوحة ألوان كاملة يحددها المستخدم (أساسي، تمييز، خلفية، سطح، قائمة، ترويسة، نصوص، خط). أي لون يُترك يُشتق تلقائياً من الأساسي. يُفعَّل فور إنشائه.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {
        nameAr: { type: 'string', description: 'اسم الثيم بالعربية (مطلوب)' },
        nameEn: { type: 'string', description: 'اسم الثيم بالإنجليزية' },
        mode: { type: 'string', enum: ['light', 'dark'], description: 'الوضع' },
        primary: { type: 'string', description: 'اللون الأساسي hex' },
        accent: { type: 'string', description: 'لون التمييز hex' },
        background: { type: 'string', description: 'لون الخلفية hex' },
        surface: { type: 'string', description: 'لون البطاقات hex' },
        sidebarBg: { type: 'string', description: 'خلفية القائمة الجانبية hex' },
        headerBg: { type: 'string', description: 'خلفية الترويسة hex' },
        navText: { type: 'string', description: 'لون نصوص التنقل hex' },
        navActive: { type: 'string', description: 'لون العنصر النشط hex' },
        navIcon: { type: 'string', description: 'لون الأيقونات hex' },
        font: { type: 'string', enum: ['cairo', 'inter', 'plex', 'system'], description: 'الخط' },
      },
      required: ['nameAr'],
    },
    summarizeArgs: (a) => `إنشاء ثيم: ${String((a as Record<string, unknown>).nameAr || '').slice(0, 30)}`,
    execute: async (args) => {
      const nameAr = str(args.nameAr);
      if (!nameAr) return { error: 'nameAr مطلوب' };
      const colorFields = ['primary', 'accent', 'background', 'surface', 'sidebarBg', 'headerBg', 'navText', 'navActive', 'navIcon'] as const;
      for (const f of colorFields) {
        const v = str((args as Record<string, unknown>)[f]);
        if (v !== undefined && !isValidHex(v)) return { error: `اللون ${f} غير صالح — استخدم صيغة hex مثل #0B7A5E` };
      }
      const base = generateTheme({
        nameAr,
        nameEn: str(args.nameEn),
        mode: args.mode === 'dark' ? 'dark' : 'light',
        primary: str(args.primary),
        accent: str(args.accent),
        font: str(args.font) as ThemeFont | undefined,
      });
      const overrides: Partial<ThemeDefinition> = {};
      for (const f of colorFields) {
        const v = str((args as Record<string, unknown>)[f]);
        if (v !== undefined) overrides[f] = normalizeHex(v, base[f]);
      }
      const def = withThemeDefaults({ ...base, ...overrides });
      useAppStore.getState().addCustomTheme(def);
      return { created: true, activated: true, id: def.id, nameAr: def.nameAr, mode: def.mode };
    },
  },

  // ─── ─── Settings: Update Theme ────────────────────────────────────────── ───
  {
    name: 'settings.update_theme',
    labelAr: 'تعديل ثيم',
    descriptionAr: 'يُحدّث ثيماً مخصصاً (الاسم، الألوان، الوضع، الخط). الثيمات المدمجة محمية — أنشئ نسخة عبر settings.generate_theme أولاً. استخدم settings.list_themes لمعرفة المعرفات.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {
        themeId: { type: 'string', description: 'معرف الثيم (من settings.list_themes)' },
        nameAr: { type: 'string', description: 'الاسم بالعربية' },
        nameEn: { type: 'string', description: 'الاسم بالإنجليزية' },
        mode: { type: 'string', enum: ['light', 'dark'], description: 'الوضع' },
        primary: { type: 'string', description: 'اللون الأساسي hex' },
        accent: { type: 'string', description: 'لون التمييز hex' },
        background: { type: 'string', description: 'لون الخلفية hex' },
        surface: { type: 'string', description: 'لون البطاقات hex' },
        sidebarBg: { type: 'string', description: 'خلفية القائمة hex' },
        headerBg: { type: 'string', description: 'خلفية الترويسة hex' },
        navText: { type: 'string', description: 'لون نصوص التنقل hex' },
        navActive: { type: 'string', description: 'لون العنصر النشط hex' },
        navIcon: { type: 'string', description: 'لون الأيقونات hex' },
        font: { type: 'string', enum: ['cairo', 'inter', 'plex', 'system'], description: 'الخط' },
      },
      required: ['themeId'],
    },
    summarizeArgs: (a) => `تعديل ثيم: ${String((a as Record<string, unknown>).themeId || '').slice(0, 20)}`,
    execute: async (args) => {
      const themeId = str(args.themeId);
      if (!themeId) return { error: 'themeId مطلوب — استخدم settings.list_themes أولاً' };
      if (isBuiltInTheme(themeId)) return { error: 'الثيمات المدمجة محمية من التعديل — ولّد نسخة عبر settings.generate_theme' };
      const patch: Partial<ThemeDefinition> = {};
      const nameAr = str(args.nameAr);
      const nameEn = str(args.nameEn);
      if (nameAr !== undefined) patch.nameAr = nameAr;
      if (nameEn !== undefined) patch.nameEn = nameEn;
      if (args.mode === 'light' || args.mode === 'dark') patch.mode = args.mode;
      const font = str(args.font);
      if (font !== undefined) {
        if (!['cairo', 'inter', 'plex', 'system'].includes(font)) return { error: 'font يجب أن يكون واحداً من: cairo، inter، plex، system' };
        patch.font = font as ThemeFont;
      }
      const colorFields = ['primary', 'accent', 'background', 'surface', 'sidebarBg', 'headerBg', 'navText', 'navActive', 'navIcon'] as const;
      for (const f of colorFields) {
        const v = str((args as Record<string, unknown>)[f]);
        if (v !== undefined) {
          if (!isValidHex(v)) return { error: `اللون ${f} غير صالح — استخدم صيغة hex مثل #0B7A5E` };
          patch[f] = normalizeHex(v, v);
        }
      }
      if (Object.keys(patch).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      useAppStore.getState().updateCustomTheme(themeId, patch);
      return { updated: true, themeId };
    },
  },

  // ─── ─── Settings: Activate Theme ──────────────────────────────────────── ───
  {
    name: 'settings.activate_theme',
    labelAr: 'تفعيل ثيم',
    descriptionAr: 'يفعّل ثيماً (مدمجاً أو مخصصاً) فيطبَّق فوراً على كل الواجهة. استخدم settings.list_themes لمعرفة المعرفات.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {
        themeId: { type: 'string', description: 'معرف الثيم (مثال emerald-dark أو custom-…)' },
      },
      required: ['themeId'],
    },
    summarizeArgs: (a) => `تفعيل ثيم: ${String((a as Record<string, unknown>).themeId || '').slice(0, 20)}`,
    execute: async (args) => {
      const themeId = str(args.themeId);
      if (!themeId) return { error: 'themeId مطلوب — استخدم settings.list_themes أولاً' };
      const state = useAppStore.getState();
      const known = BUILT_IN_THEMES.some((t) => t.id === themeId) || (state.customThemes || []).some((t) => t.id === themeId);
      if (!known) return { error: `لا يوجد ثيم بالمعرف ${themeId} — استخدم settings.list_themes` };
      state.setThemeId(themeId);
      return { activated: true, themeId };
    },
  },

  // ─── ─── Settings: Delete Theme ────────────────────────────────────────── ───
  {
    name: 'settings.delete_theme',
    labelAr: 'حذف ثيم',
    descriptionAr: 'يحذف ثيماً مخصصاً نهائياً (الثيمات المدمجة محمية). إن كان نشطاً يتراجع النظام تلقائياً لثيم مدمج بنفس الوضع.',
    permission: 'settings.edit',
    dangerLevel: 'write',
    route: '/settings/themes',
    parameters: {
      type: 'object',
      properties: {
        themeId: { type: 'string', description: 'معرف الثيم المخصص' },
      },
      required: ['themeId'],
    },
    summarizeArgs: (a) => `حذف ثيم: ${String((a as Record<string, unknown>).themeId || '').slice(0, 20)}`,
    execute: async (args) => {
      const themeId = str(args.themeId);
      if (!themeId) return { error: 'themeId مطلوب — استخدم settings.list_themes أولاً' };
      if (isBuiltInTheme(themeId)) return { error: 'الثيمات المدمجة محمية من الحذف' };
      useAppStore.getState().deleteCustomTheme(themeId);
      return { deleted: true, themeId };
    },
  },
];
