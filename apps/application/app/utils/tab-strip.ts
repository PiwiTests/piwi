/** What a tab strip's keyboard reads of a key event. */
export interface TabStripKey {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

/**
 * The tab a key moves an ARIA tab strip to: ArrowRight and ArrowLeft the next and the previous (wrapping), Home and
 * End the first and the last, by index among `count` tabs from `at`, the selected one's. A selected tab the strip does
 * not hold (`at` -1) reads as before the first. -1 for any other key, a key held with Alt, Ctrl or Meta (the
 * browser's: Alt+ArrowLeft goes back) or an empty strip.
 */
export function tabStripTarget(event: TabStripKey, at: number, count: number): number {
  if (event.altKey || event.ctrlKey || event.metaKey || count === 0) return -1;
  switch (event.key) {
    case 'ArrowRight':
      return (at + 1) % count;
    case 'ArrowLeft':
      return at < 0 ? count - 1 : (at - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return -1;
  }
}

/** The tab a strip shows: the one selected when the strip holds it, else its first, else the one selected. */
export function shownTab<T>(selected: T, shown: readonly T[]): T {
  return shown.includes(selected) ? selected : (shown[0] ?? selected);
}
