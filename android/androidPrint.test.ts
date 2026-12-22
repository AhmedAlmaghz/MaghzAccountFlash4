import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * Android print gate.
 *
 * The Android app is a thin WebView shell. Android WebView implements neither
 * window.print() nor printable window.open() popups, so the old web print
 * paths silently did nothing on a device. The contract now is:
 *
 * 1. The shell exposes a native JS bridge (`window.MaghzAndroid.printHtml`)
 *    that renders the document in an offscreen WebView and hands it to the
 *    system PrintManager (real printers + "Save as PDF").
 * 2. The web print pipeline detects that bridge before touching iframes or
 *    window.open.
 * 3. Every print/report entry point uses that pipeline — no window.open
 *    popup print pages remain.
 */
const root = resolve(__dirname, '..');
const mainActivity = readFileSync(
  resolve(root, 'android/app/src/main/java/com/maghzaccount/aierp/MainActivity.java'),
  'utf-8',
);
const strings = readFileSync(resolve(root, 'android/app/src/main/res/values/strings.xml'), 'utf-8');
const exporter = readFileSync(resolve(root, 'src/core/reports/pdf/reportPdfExporter.ts'), 'utf-8');

describe('Android native print bridge (WebView ↔ MainActivity ↔ web bundle)', () => {
  it('exposes the bridge to the page as window.MaghzAndroid', () => {
    expect(mainActivity).toContain('addJavascriptInterface(new PrintBridge(), "MaghzAndroid")');
    expect(mainActivity).toContain('@JavascriptInterface');
    expect(mainActivity).toContain('public void printHtml(final String html, final String filename)');
  });

  it('prints through the system PrintManager using a WebView print adapter', () => {
    expect(mainActivity).toContain('PrintManager printManager = (PrintManager) getSystemService(Context.PRINT_SERVICE)');
    expect(mainActivity).toContain('view.createPrintDocumentAdapter(jobName)');
    expect(mainActivity).toContain('printManager.print(jobName, adapter, null)');
    expect(mainActivity).toContain('loadDataWithBaseURL(START_URL, html, "text/html", "UTF-8", null)');
  });

  it('disables page JavaScript in the print document so legacy auto-print scripts are inert', () => {
    expect(mainActivity).toContain('printSettings.setJavaScriptEnabled(false)');
  });

  it('cleans up offscreen print WebViews on destroy', () => {
    expect(mainActivity).toContain('for (WebView printView : printViews)');
    expect(mainActivity).toContain('printViews.clear()');
  });

  it('has user-facing failure strings for print errors', () => {
    expect(strings).toContain('name="print_unavailable"');
    expect(strings).toContain('name="print_failed"');
  });

  it('web pipeline checks the Android bridge before iframe/window printing', () => {
    expect(exporter).toContain('MaghzAndroid');
    expect(exporter).toContain('export function isAndroidApp(): boolean');
    expect(exporter).toContain('android.printHtml(html, filename)');
  });

  it('no print/report page opens a window.open popup anymore', () => {
    const printFiles = [
      'src/core/utils/thermalPrinter.ts',
      'src/modules/pos/receipt.ts',
      'src/modules/accounting/components/FixedAssetsPage.tsx',
      'src/modules/accounting/components/YearEndClosePage.tsx',
      'src/modules/hr/components/EndOfServicePage.tsx',
      'src/modules/hr/components/LeavesPage.tsx',
      'src/modules/hr/components/PayrollPage.tsx',
      'src/modules/inventory/components/InventoryTransactionsPage.tsx',
      'src/modules/inventory/components/StockAdjustmentPage.tsx',
      'src/modules/manufacturing/components/BomPage.tsx',
      'src/modules/manufacturing/components/WorkOrdersPage.tsx',
    ];
    for (const rel of printFiles) {
      const source = readFileSync(resolve(root, rel), 'utf-8');
      expect(source, `${rel} still opens a print popup`).not.toMatch(/window\.open\s*\(\s*['"]{2}\s*,\s*['"]_blank['"]/);
    }
  });
});
