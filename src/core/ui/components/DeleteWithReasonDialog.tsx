import React, { useEffect, useRef, useState } from 'react';
import { Modal } from './Modal';
import { Button } from './Button';
import { AlertTriangle, RotateCcw, Trash2 } from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { DELETE_REASON_MIN_LENGTH, validateDeleteReason } from '@/core/utils/softDelete';
import { cn } from '@/core/utils';

interface DeleteWithReasonDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called with the trimmed, validated reason. May be async. */
  onConfirm: (reason: string) => void | Promise<void>;
  title?: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  /** 'delete' (default) soft-deletes; 'restore' brings a document back. */
  mode?: 'delete' | 'restore';
  isLoading?: boolean;
}

/**
 * Confirmation dialog that REQUIRES a written reason before the destructive
 * action runs — the reason is persisted on the document (deleted_reason) and
 * is the audit trail for soft deletes/restores (migration 0018). The confirm
 * button stays disabled until the reason passes `validateDeleteReason`, and
 * the handler re-validates defensively.
 */
export const DeleteWithReasonDialog: React.FC<DeleteWithReasonDialogProps> = ({
  isOpen,
  onClose,
  onConfirm,
  title,
  message,
  confirmText,
  cancelText,
  mode = 'delete',
  isLoading,
}) => {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Fresh reason on every open; focus the field so the operator types at once.
  useEffect(() => {
    if (isOpen) {
      setReason('');
      setTouched(false);
      const id = window.setTimeout(() => textareaRef.current?.focus(), 60);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [isOpen]);

  const reasonError = validateDeleteReason(reason);
  const isValid = reasonError === null;
  const resolvedTitle = title ?? (mode === 'restore' ? t('softDelete.restoreTitle') : t('softDelete.title'));
  const resolvedConfirmText = confirmText ?? (mode === 'restore' ? t('softDelete.restore') : t('common.delete'));
  const resolvedCancelText = cancelText ?? t('common.cancel');

  const handleConfirm = () => {
    setTouched(true);
    if (!isValid || isLoading) return;
    void onConfirm(reason.trim());
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={resolvedTitle}
      size="sm"
      footer={
        <div className="flex items-center gap-2 justify-end w-full">
          <Button variant="secondary" onClick={onClose} disabled={isLoading}>
            {resolvedCancelText}
          </Button>
          <Button
            variant={mode === 'restore' ? 'primary' : 'danger'}
            onClick={handleConfirm}
            isLoading={isLoading}
            disabled={!isValid}
            leftIcon={mode === 'restore' ? <RotateCcw className="w-4 h-4" /> : <Trash2 className="w-4 h-4" />}
          >
            {resolvedConfirmText}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <div className={cn('p-2 rounded-lg bg-opacity-10', mode === 'restore' ? 'text-blue-600' : 'text-rose-600')}>
            {mode === 'restore' ? (
              <RotateCcw className="w-6 h-6 text-blue-600" />
            ) : (
              <AlertTriangle className="w-6 h-6 text-rose-600" />
            )}
          </div>
          <p className="text-slate-700 dark:text-slate-300 text-sm leading-relaxed">
            {message ?? (mode === 'restore' ? t('softDelete.restoreHint') : t('softDelete.hint'))}
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="soft-delete-reason" className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
            {mode === 'restore' ? t('softDelete.restoreReasonLabel') : t('softDelete.reasonLabel')}
            <span className="text-danger-500 ms-1">*</span>
          </label>
          <textarea
            ref={textareaRef}
            id="soft-delete-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onBlur={() => setTouched(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) handleConfirm();
            }}
            rows={3}
            placeholder={
              mode === 'restore'
                ? t('softDelete.restoreReasonPlaceholder')
                : t('softDelete.reasonPlaceholder')
            }
            className={cn(
              'w-full bg-white dark:bg-zinc-900 border rounded-xl outline-none transition-all duration-150 resize-y',
              'px-3.5 py-2.5 text-base sm:text-sm text-zinc-900 dark:text-zinc-50',
              'focus:ring-2 focus:ring-primary-500/20 dark:focus:ring-primary-400/20',
              touched && !isValid
                ? 'border-danger-500 focus:border-danger-500'
                : 'border-zinc-200 dark:border-zinc-700 focus:border-primary-500 dark:focus:border-primary-400',
            )}
          />
          {touched && !isValid && (
            <p className="text-xs text-danger-500">
              {t('softDelete.reasonRequired')} ({DELETE_REASON_MIN_LENGTH}+)
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
};

export default DeleteWithReasonDialog;
