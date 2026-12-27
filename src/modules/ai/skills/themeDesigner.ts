import type { Skill } from './types';

/**
 * Skill: Theme designer (English canonical reference) — themes live in Zustand +
 * localStorage (device preference, NOT database), settings.*_theme tools act on store.
 */
export const themeDesignerSkill: Skill = {
  id: 'theme-designer',
  nameAr: 'مصمم الثيمات',
  descriptionAr: 'دليل توليد وإدارة ثيمات الواجهة: التشريح، أدوات settings.*_theme، وقواعد التصميم الآمن.',
  nameEn: 'UI Theme Designer',
  descriptionEn: 'Generating, customizing and managing UI themes via settings.*_theme tools (device-local store preferences).',
  loadingMode: 'trigger',
  triggers: [
    'ثيم', 'ثيمات', 'مظهر', 'المظهر', 'سمة', 'سمات', 'ألوان الواجهة', 'ألوان',
    'لون', 'تصميم الواجهة', 'الوضع الليلي', 'الوضع الداكن', 'داكن', 'فاتح',
    'theme', 'themes', 'dark mode', 'darkmode', 'appearance',
    'thème', 'couleur', 'apparence', 'thèmes', 'modo oscuro', 'tema', 'temas', 'colores',
  ],
  tags: ['settings', 'theme'],
  priority: 70,
  content: `## Theme Designer Guide

1. Theme anatomy (14 fields):
   - Identity: nameAr + nameEn (both required on manual create), mode (light/dark), font (cairo / inter / plex / system).
   - Nine colors (hex #rgb or #rrggbb): primary, accent, background, surface, sidebarBg, headerBg, navText, navActive, navIcon.
   - Built-in themes (emerald-light / emerald-dark) are protected: never update or delete them.

2. Tool map (all operate on the theme store — route /settings/themes):
   | Tool | When to use |
   |---|---|
   | settings.list_themes (read) | ALWAYS first for edit/activate/delete — learn real ids and current active theme |
   | settings.generate_theme (write) | Preferred path: name/mode/base color or preset style (ocean/desert/forest/royal/sunset/rose) — derives remaining colors and activates |
   | settings.create_theme (write) | Full manual palette — missing colors derive from primary |
   | settings.update_theme (write) | Custom tweaks only — rejected on built-ins |
   | settings.activate_theme (write) | Activate built-in or custom (preview = activate; reversible by activating previous) |
   | settings.delete_theme (delete) | Custom themes only — auto-rolls back to a built-in theme |

3. Safe generation rules:
   - Ask about mode (light/dark) and primary color ONLY if neither can be inferred from the request — never ask the user for all nine hex codes (derive them).
   - Validate hex format before calling (tools reject malformed hex).
   - After generate/create, report name, mode, primary color and that it is now active. Themes are device-local preferences (Zustand + localStorage), NOT company database rows — no companyId needed and they do not sync as accounting data.
   - Contrast ≥ 4.5:1 for readable text; dark mode uses deep charcoal surfaces (not inverted light grey-on-grey); accent complements primary (tool offsets hue by ~+35° automatically). Default font cairo for Arabic, inter for Latin-heavy interfaces.`,
  examples: [
    {
      user: 'اجعل الواجهة داكنة بلون أزرق',
      assistant: 'تم توليد وتفعيل الثيم الداكن الأزرق فوراً على جهازك — يمكنك رؤية الواجهة الآن أو الرجوع للثيم السابق من إعدادات الثيمات.',
    },
    {
      user: 'What themes are available right now?',
      assistant: 'Here are your built-in and custom themes, with the currently active one highlighted. Tell me which one to activate or what style you want me to generate.',
    },
  ],
};
