import { useEffect, useRef, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bot,
  History,
  Plus,
  Settings,
  Trash2,
  Download,
  FileJson,
  FileText,
  Sparkles,
  Stethoscope,
  X,
} from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { usePermission } from '@/modules/auth/hooks/usePermission';
import { aiApi } from '../api';
import { aiPersistence } from '../api/persistence';
import { getChatEngine } from '../engine/chatEngine';
import { stripImitationToolBlocks } from '../engine/claims';
import { localToday } from '../engine/dateUtils';
import { useAiStore } from '../store';
import { ChatPanel } from './ChatPanel';
import { isHiddenAnalyticsTool } from './silentTools';
import { SessionsDrawer } from './SessionsDrawer';
import { Button } from '@/core/ui/components/Button';
import { Card } from '@/core/ui/components/Card';
import { useToastStore } from '@/core/store/toastStore';
import { useIsMobile, useBodyScrollLock, useEscapeKey } from '@/core/hooks/useResponsive';
import { cn } from '@/core/utils';

export default function AiChatPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const company = useAppStore((s) => s.activeCompany);
  const canUse = usePermission('ai.use');
  const canConfigure = usePermission('ai.settings');
  // Phase-1: subscribe to the COUNT only. The header/toolbar must not
  // re-render on every streamed chunk; export handlers read the live array
  // via getState() at click time instead.
  const messageCount = useAiStore((s) => s.messages.length);
  const sessionId = useAiStore((s) => s.sessionId);
  const isProcessing = useAiStore((s) => s.isProcessing);
  const [configStatus, setConfigStatus] = useState<'loading' | 'configured' | 'not_configured'>('loading');
  const [configData, setConfigData] = useState<import('../types').AiPublicConfig | null>(null);
  const [showSessions, setShowSessions] = useState(false);
  const [sessionsKey, setSessionsKey] = useState(0);
  const [exportOpen, setExportOpen] = useState(false);
  const exportRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();

  useBodyScrollLock(showSessions && isMobile);
  useEscapeKey(exportOpen, () => setExportOpen(false));

  // Check if AI is configured — keep last config to surface the exact reason
  useEffect(() => {
    let cancelled = false;
    async function check() {
      if (!company?.id) {
        setConfigStatus('not_configured');
        setConfigData(null);
        return;
      }
      const res = await aiApi.getConfig(company.id);
      if (cancelled) return;
      if (res.success && res.data) setConfigData(res.data);
      else setConfigData(null);
      if (res.success && res.data?.enabled && res.data?.hasApiKey) {
        setConfigStatus('configured');
      } else {
        setConfigStatus('not_configured');
      }
    }
    check();
    return () => { cancelled = true; };
  }, [company?.id]);

  // PII retention sweep (fire-and-forget): transcripts carry customer names
  // and balances — old ones are purged per the retention window (default 90
  // days) whenever the chat page opens. Never blocks the UI.
  useEffect(() => {
    const companyId = useAppStore.getState().activeCompany?.id;
    const userId = useAuthStore.getState().user?.id;
    if (!companyId || !userId) return;
    void aiApi.purgeOldSessions(companyId, userId).catch(() => { /* best-effort sweep */ });
  }, []);

  // Close export dropdown on outside click
  useEffect(() => {
    if (!exportOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) {
        setExportOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [exportOpen]);

  const handleNewChat = () => {
    // P2 fix: reset() mid-cycle wipes history under a live runLoop — its next
    // iteration builds provider messages with no system prompt and lands
    // replies in the NEW empty conversation. Block while processing.
    if (isProcessing) return;
    // Persist the current conversation in the background — the save snapshots
    // the store synchronously, so resetting immediately afterwards is safe and
    // the UI never waits on the DB round-trip.
    void aiPersistence.saveCurrentSession();
    getChatEngine().reset();
    setSessionsKey((k) => k + 1);
    setShowSessions(false);
  };

  const handleClear = () => {
    // P2 fix: same mid-cycle hazard as new-chat, plus this is destructive
    // with no confirmation and no save — unsaved messages since the last
    // autosave would vanish silently. Block while processing; confirm first.
    if (isProcessing) return;
    if (messageCount > 0 && typeof window !== 'undefined' && !window.confirm(t('ai.clearConfirm'))) return;
    getChatEngine().reset();
  };

  const handleGoToSettings = () => {
    navigate('/settings/ai');
  };

  const handleCopyDiagnostics = useCallback(async () => {
    // PII-free by construction (phases + counters only — see
    // getDiagnosticsSnapshot): safe to paste into a support ticket.
    try {
      const snap = getChatEngine().getDiagnosticsSnapshot();
      await navigator.clipboard.writeText(JSON.stringify(snap, null, 2));
      useToastStore.getState().addToast('success', t('ai.diagnostics.copied'));
    } catch {
      useToastStore.getState().addToast('error', t('ai.diagnostics.copyFailed'));
    }
  }, [t]);

  const handleSelectSession = async (sid: string) => {
    // Never switch sessions mid-cycle: reset() invalidates in-flight work,
    // and loading another conversation while a write is running would let a
    // late tool result land in the new session. Block while processing.
    if (isProcessing) return;
    // Background save of the conversation we're leaving (snapshot is taken
    // synchronously inside the persistence layer) — never block the switch.
    void aiPersistence.saveCurrentSession();
    setShowSessions(false);
    // Reset (clears engine LLM history + store), then restore the
    // saved messages into the store. Engine history starts fresh — the
    // system prompt is re-injected on the next send.
    getChatEngine().reset();
    const loaded = await aiPersistence.loadSession(sid);
    if (!loaded) return;
    // Rebuild LLM history from persisted messages so the model has context
    await getChatEngine().restoreHistorySync(useAiStore.getState().messages);
  };

  const handleRenameSession = async (sid: string, newTitle: string) => {
    await aiPersistence.renameSession(sid, newTitle);
    setSessionsKey((k) => k + 1);
  };

  const handleDeleteSession = async (sid: string) => {
    // Same mid-cycle hazard as session switching — block while processing.
    if (isProcessing) return;
    await aiPersistence.deleteSession(sid);
    if (sid === sessionId) getChatEngine().reset();
    setSessionsKey((k) => k + 1);
  };

  // ── Export actions (moved here from the old in-chat header) ────────────────
  const exportJson = useCallback(() => {
    setExportOpen(false);
    const json = JSON.stringify(useAiStore.getState().messages, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ai-chat-${localToday()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const exportMarkdown = useCallback(() => {
    setExportOpen(false);
    const lines: string[] = [`# ${t('ai.title')}\n`];
    for (const msg of useAiStore.getState().messages) {
      const role = msg.role === 'user' ? t('ai.you') || 'You' : t('ai.title');
      if (msg.content) {
        // Defense-in-depth: internal history markers ([TOOL_RESULT:], fenced
        // untrusted/attachment blocks) must never leak into an exported file
        // even if one ever slips into a stored bubble.
        lines.push(`**${role}:** ${stripImitationToolBlocks(msg.content)}\n`);
      }
      // Hidden thinking-phase steps (analytics.*) stay out of transcripts too.
      if (msg.toolCall && !(msg.toolCall.dangerLevel === 'read' && isHiddenAnalyticsTool(msg.toolCall.toolName))) {
        lines.push(`> *${msg.toolCall.label}: ${msg.toolCall.resultSummary || msg.toolCall.status}*\n`);
      }
    }
    const md = lines.join('\n');
    // Explicit UTF-8 charset: without it some viewers guess Latin-1 and
    // Arabic comes out as mojibake (seen live on exported tool labels).
    const blob = new Blob(['\uFEFF' + md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ai-chat-${localToday()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }, [t]);

  if (!canUse) {
    return (
      <div className="h-full flex flex-col items-center justify-center text-sm text-zinc-500 dark:text-zinc-400 px-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center mb-4">
          <Bot size={26} className="text-zinc-400" />
        </div>
        {t('ai.noPermission')}
      </div>
    );
  }

  // Not configured state — surface the exact reason instead of a generic card
  if (configStatus === 'not_configured') {
    const reason = !company?.id
      ? 'no_company'
      : configData && !configData.hasApiKey && configData.keyStorage === 'foreign-envelope'
        ? 'foreign_key'
        : configData && !configData.hasApiKey
          ? 'no_key'
          : configData && configData.hasApiKey && !configData.enabled
            ? 'disabled'
            : 'unknown';
    return (
      <div className="h-full flex flex-col items-center justify-center p-4 sm:p-6">
        <Card className="max-w-md w-full text-center">
          <div className="py-8 px-6">
            <div className="w-16 h-16 rounded-2xl bg-primary-50 dark:bg-primary-950/50 flex items-center justify-center mx-auto mb-4">
              <Bot size={30} className="text-primary-600 dark:text-primary-400" />
            </div>
            <h2 className="text-lg font-bold text-zinc-900 dark:text-zinc-50 mb-2">
              {reason === 'no_company' ? t('ai.notConfiguredNoCompany', { default: 'لا توجد شركة نشطة' })
                : reason === 'foreign_key' ? t('ai.notConfiguredForeignKey', { default: 'المفتاح محفوظ على جهاز آخر' })
                : reason === 'no_key' ? t('ai.notConfiguredNoKey', { default: 'لم يتم ضبط مفتاح API' })
                : reason === 'disabled' ? t('ai.notConfiguredDisabled', { default: 'المساعد معطّل' })
                : t('ai.notConfigured')}
            </h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 mb-2 leading-relaxed">
              {reason === 'no_company'
                ? t('ai.notConfiguredNoCompanyDesc', { default: 'اختر شركة من الإعدادات ثم افتح المساعد مجدداً.' })
                : reason === 'foreign_key'
                  ? t('ai.notConfiguredForeignKeyDesc', { default: 'إعدادات المزود والنموذج محفوظة ومشتركة، لكن مفتاح API مشفّر لجهاز آخر. الصقه مرة واحدة في الإعدادات هنا وسيعمل المساعد فوراً.' })
                  : reason === 'no_key'
                  ? t('ai.notConfiguredNoKeyDesc', { default: 'أدخل مفتاح API في إعدادات الذكاء الاصطناعي ثم احفظ — المفاتيح القديمة غير المشفرة تُقبل الآن تلقائياً.' })
                  : reason === 'disabled'
                    ? t('ai.notConfiguredDisabledDesc', { default: 'المساعد معطّل لهذه الشركة — فعّله من إعدادات الذكاء الاصطناعي.' })
                    : t('ai.notConfiguredDesc')}
            </p>
            {configData && (
              <p className="text-xs text-zinc-400 dark:text-zinc-500 mb-6 font-mono">
                {configData.provider} · {configData.model} · {configData.hasApiKey ? (configData.maskedKey || '****') : t('ai.settings.noKey', { default: 'بلا مفتاح' })} · {configData.enabled ? t('common.enabled', { default: 'مفعّل' }) : t('common.disabled', { default: 'معطّل' })}
              </p>
            )}
            {canConfigure ? (
              <Button onClick={handleGoToSettings} leftIcon={<Settings size={16} />}>
                {t('ai.goToSettings')}
              </Button>
            ) : (
              <p className="text-xs text-amber-600 dark:text-amber-400">{t('ai.noPermission', { default: 'ليس لديك صلاحية إعداد المساعد — اطلب من المسؤول منحك ai.settings' })}</p>
            )}
          </div>
        </Card>
      </div>
    );
  }

  // Loading
  if (configStatus === 'loading') {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="animate-spin w-8 h-8 border-2 border-primary-600 border-t-transparent rounded-full" />
      </div>
    );
  }

  const hasMessages = messageCount > 0;

  // ── Shared toolbar buttons ─────────────────────────────────────────────────
  const toolbarButtons = (
    <>
      {/* Export dropdown — downloads the current conversation */}
      {hasMessages && (
        <div ref={exportRef} className="relative">
          <button
            onClick={() => setExportOpen((v) => !v)}
            className="p-2.5 rounded-xl text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            title={t('ai.messageActions.exportAs')}
            aria-label={t('ai.messageActions.exportAs')}
            aria-expanded={exportOpen}
          >
            <Download size={18} />
          </button>
          {exportOpen && (
            <div className="absolute top-full end-0 mt-1 z-50 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-float py-1.5 min-w-40 animate-scale-in">
              <button
                onClick={exportJson}
                className="flex w-full items-center gap-2.5 px-3.5 py-2.5 min-h-11 text-sm font-medium text-start text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                <FileJson size={15} className="text-primary-600 dark:text-primary-400" />
                {t('ai.messageActions.exportJson')}
              </button>
              <button
                onClick={exportMarkdown}
                className="flex w-full items-center gap-2.5 px-3.5 py-2.5 min-h-11 text-sm font-medium text-start text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                <FileText size={15} className="text-primary-600 dark:text-primary-400" />
                {t('ai.messageActions.exportMarkdown')}
              </button>
            </div>
          )}
        </div>
      )}

      <button
        onClick={handleNewChat}
        disabled={isProcessing}
        className="p-2.5 rounded-xl text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors disabled:opacity-40"
        title={t('ai.newChat')}
        aria-label={t('ai.newChat')}
      >
        <Plus size={18} />
      </button>
      <button
        onClick={() => setShowSessions((v) => !v)}
        className={cn(
          'p-2.5 rounded-xl transition-colors',
          showSessions
            ? 'bg-primary-100 dark:bg-primary-950/50 text-primary-700 dark:text-primary-300'
            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100'
        )}
        title={t('ai.sessions.title')}
        aria-label={t('ai.sessions.title')}
        aria-expanded={showSessions}
      >
        <History size={18} />
      </button>
      {hasMessages && (
        <button
          onClick={handleClear}
          disabled={isProcessing}
          className="p-2.5 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/20 transition-colors disabled:opacity-40"
          title={t('ai.clearChat')}
          aria-label={t('ai.clearChat')}
        >
          <Trash2 size={18} />
        </button>
      )}
      {canConfigure && (
        <button
          onClick={handleGoToSettings}
          className="p-2.5 rounded-xl text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
          title={t('ai.settings.title')}
          aria-label={t('ai.settings.title')}
        >
          <Settings size={18} />
        </button>
      )}
      <button
        onClick={() => void handleCopyDiagnostics()}
        className="p-2.5 rounded-xl text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
        title={t('ai.diagnostics.copy')}
        aria-label={t('ai.diagnostics.copy')}
      >
        <Stethoscope size={18} />
      </button>
    </>
  );

  // ── Main chat view ─────────────────────────────────────────────────────────
  return (
    <div className="h-full flex flex-col bg-zinc-50/50 dark:bg-zinc-900">
      {/* Header — professional gradient bar.
          NOTE: no overflow-hidden here — the export dropdown below is
          absolutely positioned (top-full) and any clipping ancestor would
          cut it off behind the chat body. The decorative glows are clipped
          by their own inner wrapper instead. z-20 keeps the whole header
          (and its dropdown) above the body's stacking contexts. */}
      <div className="relative z-20 shrink-0 bg-gradient-to-l from-primary-600 via-primary-700 to-primary-800 text-white">
        {/* Decorative glow — self-clipped so it never leaks outside the bar */}
        <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden="true">
          <div className="absolute -top-16 start-1/4 w-48 h-48 rounded-full bg-primary-400/30 blur-3xl" />
          <div className="absolute -bottom-20 end-10 w-56 h-40 rounded-full bg-gold-400/20 blur-3xl" />
        </div>

        <div className="relative flex items-center justify-between gap-2 px-3 sm:px-5 py-3 sm:py-3.5">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-2xl bg-white/15 backdrop-blur flex items-center justify-center shrink-0 border border-white/20">
              <Sparkles size={19} className="text-white" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base font-bold text-white truncate">{t('ai.title')}</h1>
              <p className="text-[11px] sm:text-xs text-white/70 truncate hidden sm:block">{t('ai.subtitle')}</p>
            </div>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
            {toolbarButtons}
          </div>
        </div>
      </div>

      {/* Body: sessions drawer (desktop side panel / mobile sheet) + chat */}
      <div className="flex-1 flex overflow-hidden relative">
        {/* Desktop side panel */}
        {showSessions && (
          <div className="hidden md:block w-72 shrink-0 border-e border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-y-auto">
            <div className="px-4 py-2.5 text-[11px] font-semibold text-zinc-400 dark:text-zinc-500 border-b border-zinc-100 dark:border-zinc-800 uppercase tracking-wide">
              {t('ai.sessions.title')}
            </div>
            <SessionsDrawer
              key={sessionsKey}
              onSelect={handleSelectSession}
              onDelete={handleDeleteSession}
              onRename={handleRenameSession}
              currentSessionId={sessionId}
            />
          </div>
        )}

        {/* Mobile sessions sheet */}
        {showSessions && isMobile && (
          <div className="md:hidden fixed inset-0 z-50">
            <div
              className="absolute inset-0 bg-zinc-950/50 backdrop-blur-sm"
              onClick={() => setShowSessions(false)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-label={t('ai.sessions.title')}
              className="absolute inset-x-0 bottom-0 top-16 bg-white dark:bg-zinc-900 rounded-t-3xl shadow-float flex flex-col animate-sheet-up overflow-hidden"
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200/70 dark:border-zinc-800 shrink-0">
                <div className="flex items-center gap-2">
                  <History size={18} className="text-primary-600 dark:text-primary-400" />
                  <span className="text-sm font-bold text-zinc-900 dark:text-zinc-50">{t('ai.sessions.title')}</span>
                </div>
                <button
                  onClick={() => setShowSessions(false)}
                  className="p-2.5 -me-1 rounded-xl text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors"
                  aria-label={t('common.close')}
                >
                  <X size={20} />
                </button>
              </div>
              <div className="flex-1 overflow-hidden">
                <SessionsDrawer
                  key={sessionsKey}
                  onSelect={handleSelectSession}
                  onDelete={handleDeleteSession}
                  onRename={handleRenameSession}
                  currentSessionId={sessionId}
                />
              </div>
            </div>
          </div>
        )}

        {/* Chat fills the remaining space (full-bleed on mobile) */}
        <div className="flex-1 min-w-0 overflow-hidden">
          <ChatPanel />
        </div>
      </div>
    </div>
  );
}
