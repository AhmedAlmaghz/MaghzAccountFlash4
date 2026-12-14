import React from 'react';
import { cn } from '@/core/utils';

/**
 * Compact cell renderer for free-text columns (notes, descriptions).
 *
 * Why this exists: a notes field is unbounded user input. Rendering it raw in a
 * table row either blows the row height open when it is long, or collapses to
 * nothing when it is empty — and both break the vertical rhythm a list of
 * documents depends on for scanning.
 *
 * The rules it enforces, in one place:
 *   - single line, truncated — the row height never depends on content
 *   - the full value stays reachable via the native `title` tooltip, so nothing
 *     is lost, only deferred
 *   - an em dash for empty, so a blank cell reads as "intentionally empty"
 *     rather than "failed to load"
 *   - `unicode-bidi: plaintext` so a note that mixes Arabic and Latin
 *     identifiers in an RTL table keeps its own direction instead of having
 *     its punctuation jumped to the far end
 *
 * Truncation is done with CSS (`truncate`), not `slice()`, so the text remains
 * selectable and searchable in the DOM.
 */

export interface TruncatedTextProps {
  /** Raw cell value. `null`/`undefined`/blank renders the empty dash. */
  value?: string | null;
  /** Max width in pixels. Defaults to 220 — roughly one short sentence. */
  maxWidth?: number;
  /** Extra classes for the wrapper. */
  className?: string;
  /** Show the empty dash in a quieter tone (default true). */
  dimEmpty?: boolean;
}

const DASH = '—';

export const TruncatedText: React.FC<TruncatedTextProps> = ({
  value,
  maxWidth = 220,
  className,
  dimEmpty = true,
}) => {
  const text = typeof value === 'string' ? value.trim() : '';

  if (!text) {
    return (
      <span
        className={cn(
          'text-xs select-none',
          dimEmpty ? 'text-slate-300 dark:text-slate-600' : 'text-slate-400',
          className,
        )}
        aria-label="—"
      >
        {DASH}
      </span>
    );
  }

  return (
    <span
      className={cn(
        'block truncate text-xs text-slate-700 dark:text-slate-300 cursor-help',
        className,
      )}
      style={{ maxWidth, unicodeBidi: 'plaintext' }}
      title={text}
    >
      {text}
    </span>
  );
};

export default TruncatedText;
