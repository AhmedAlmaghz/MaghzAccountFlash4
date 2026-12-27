import { describe, it, expect } from 'vitest';
import {
  detectTextLanguage, resolveResponseLanguage, renderLanguageContract, detectExplicitLanguageRequest,
} from './languagePolicy';
import type { LlmMessage } from '../types';

describe('languagePolicy — multilingual reply language & UI harmony', () => {
  it('detects Arabic, English, French and Spanish natural commands', () => {
    expect(detectTextLanguage('سجل فاتورة لأحمد 10 كرتون')).toBe('ar');
    expect(detectTextLanguage('Create an invoice for customer Ahmed')).toBe('en');
    expect(detectTextLanguage('Crée une facture pour le client Ahmed et envoie la facture')).toBe('fr');
    expect(detectTextLanguage('Crea una factura para el cliente Carlos en efectivo')).toBe('es');
  });

  it('handles mixed French entity names in Arabic sentences and quoted entities', () => {
    expect(detectTextLanguage('سجل فاتورة من شركة Lumière للمورد')).toBe('ar');
    expect(detectTextLanguage('Reply in English for customer "الشجاع"')).toBe('en');
  });

  it('honors explicit reply-in-X instructions in English, Arabic and French', () => {
    expect(resolveResponseLanguage('أجب بالفرنسية: كم المبيعات؟', [], 'ar')).toBe('fr');
    expect(resolveResponseLanguage('Réponds en anglais et crée une facture', [], 'ar')).toBe('en');
    expect(resolveResponseLanguage('Please reply in Spanish with the invoice total', [], 'ar')).toBe('es');
    expect(detectExplicitLanguageRequest('رد بالعربية من فضلك')).toBe('ar');
  });

  it('short acknowledgements inherit the previous substantive user message language', () => {
    const hist: LlmMessage[] = [
      { role: 'user', content: 'Crée une facture de vente pour Ahmed' },
      { role: 'assistant', content: 'Quelle quantité ?' },
    ];
    expect(resolveResponseLanguage('OK', hist, 'ar')).toBe('fr');
    expect(resolveResponseLanguage('100', hist, 'ar')).toBe('fr');
    expect(resolveResponseLanguage('oui', hist, 'ar')).toBe('fr');
  });

  it('falls back to UI language when no language signal exists in current or prior turns', () => {
    expect(resolveResponseLanguage('12345', [], 'en')).toBe('en');
    expect(resolveResponseLanguage('12345', [], 'ar')).toBe('ar');
  });

  it('ignores <system_context> Arabic blocks appended to a French user message', () => {
    const msg = 'Crée une facture pour Ahmed\n\n<system_context>\n<entity_resolution>عميل أحمد فاتورة</entity_resolution>\n</system_context>';
    expect(detectTextLanguage(msg)).toBe('fr');
  });

  it('renderLanguageContract instructs target reply language and UI label language explicitly', () => {
    const c = renderLanguageContract('es', 'en');
    expect(c).toContain('Target reply language: Spanish (es)');
    expect(c).toContain('UI interface language: English (en)');
    expect(c).toContain('Never default to English or Arabic');
  });
});
