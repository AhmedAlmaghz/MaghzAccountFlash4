import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { DeleteWithReasonDialog } from './DeleteWithReasonDialog';

describe('DeleteWithReasonDialog', () => {
  it('keeps the destructive confirm disabled until a real reason is typed', () => {
    const onConfirm = vi.fn();
    render(
      <DeleteWithReasonDialog isOpen onClose={() => undefined} onConfirm={onConfirm} />,
    );
    const textarea = document.querySelector('textarea');
    expect(textarea).not.toBeNull();
    const confirm = screen.getByRole('button', { name: /حذف/ });
    expect(confirm).toBeDisabled();

    fireEvent.change(textarea as HTMLTextAreaElement, { target: { value: 'ab' } });
    expect(confirm).toBeDisabled();

    fireEvent.change(textarea as HTMLTextAreaElement, { target: { value: '  خطأ إدخال  ' } });
    expect(confirm).toBeEnabled();

    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith('خطأ إدخال');
  });

  it('restore mode asks for a restore reason and labels the action as restore', () => {
    const onConfirm = vi.fn();
    render(
      <DeleteWithReasonDialog isOpen mode="restore" onClose={() => undefined} onConfirm={onConfirm} />,
    );
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    const confirm = screen.getByRole('button', { name: /استعادة/ });
    expect(confirm).toBeDisabled();

    fireEvent.change(textarea, { target: { value: 'حُذف بالخطأ' } });
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith('حُذف بالخطأ');
  });

  it('never fires onConfirm while closed', () => {
    const onConfirm = vi.fn();
    render(<DeleteWithReasonDialog isOpen={false} onClose={() => undefined} onConfirm={onConfirm} />);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /حذف/ })).toBeNull();
  });
});
