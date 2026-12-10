/**
 * A list's bulk action: one request per selected row, one after the other, so
 * a row that fails leaves the others done. The toast names what was done and
 * how many rows could not be.
 */
export async function runBulkAction<T>(
  items: readonly T[],
  act: (item: T) => Promise<unknown>,
): Promise<{ succeeded: T[]; failed: T[] }> {
  const succeeded: T[] = [];
  const failed: T[] = [];
  for (const item of items) {
    try {
      await act(item);
      succeeded.push(item);
    } catch {
      failed.push(item);
    }
  }
  return { succeeded, failed };
}

/** The toast after a bulk action: `title` says what was done, the description what was not. */
export function bulkActionToast(title: string, succeeded: number, failed: number) {
  if (failed === 0) return { title, color: 'success' as const };
  return {
    title,
    description: `${failed} could not be updated.`,
    color: succeeded > 0 ? ('warning' as const) : ('error' as const),
  };
}
