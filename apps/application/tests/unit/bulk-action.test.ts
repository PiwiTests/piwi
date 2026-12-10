import { describe, expect, it } from 'vitest';
import { bulkActionToast, runBulkAction } from '~/utils/bulk-action';
import { searchTestRows } from '~/utils/test-list-search';
import { FLAKY_SEARCH_FIELDS } from '#shared/test-search';

describe('runBulkAction', () => {
  it('runs every item in order and keeps going past a failure', async () => {
    const seen: number[] = [];
    const result = await runBulkAction([1, 2, 3], async (n) => {
      seen.push(n);
      if (n === 2) throw new Error('nope');
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(result).toEqual({ succeeded: [1, 3], failed: [2] });
  });
});

describe('bulkActionToast', () => {
  it('is a success when nothing failed', () => {
    expect(bulkActionToast('3 tests released', 3, 0)).toEqual({ title: '3 tests released', color: 'success' });
  });
  it('warns on a partial failure and errors when nothing succeeded', () => {
    expect(bulkActionToast('2 tests released', 2, 1)).toMatchObject({
      color: 'warning',
      description: '1 could not be updated.',
    });
    expect(bulkActionToast('0 tests released', 0, 2).color).toBe('error');
  });
});

describe('searchTestRows', () => {
  const rows = [
    { title: 'adds an item', filePath: 'tests/cart.spec.ts', owner: 'shop' },
    { title: 'pays by card', filePath: 'tests/checkout.spec.ts', owner: 'payments' },
  ];
  const subject = (r: (typeof rows)[number]) => ({ title: r.title, filePath: r.filePath, owner: r.owner });

  it('keeps every row with no highlights while the search is empty', () => {
    expect(searchTestRows(rows, '  ', FLAKY_SEARCH_FIELDS, subject)).toEqual({ rows, highlights: null });
  });
  it('filters by free words and qualifiers', () => {
    expect(searchTestRows(rows, 'card', FLAKY_SEARCH_FIELDS, subject).rows).toEqual([rows[1]]);
    expect(searchTestRows(rows, 'owner:shop', FLAKY_SEARCH_FIELDS, subject).rows).toEqual([rows[0]]);
    expect(searchTestRows(rows, 'file:cart', FLAKY_SEARCH_FIELDS, subject).highlights).not.toBeNull();
  });
});
