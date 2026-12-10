import {
  compileTestSearch,
  parseTestSearch,
  testSearchHighlights,
  type TestSearchField,
  type TestSearchHighlights,
  type TestSearchSubject,
} from '#shared/test-search';

/** The rows a test search keeps, in their order, and what to mark in them; every row while the search is empty. */
export function searchTestRows<T>(
  rows: readonly T[],
  query: string,
  fields: readonly TestSearchField[],
  subjectOf: (row: T) => TestSearchSubject,
): { rows: T[]; highlights: TestSearchHighlights | null } {
  const parsed = parseTestSearch(query, fields);
  if (parsed.terms.length === 0) return { rows: [...rows], highlights: null };
  const matches = compileTestSearch(parsed);
  return { rows: rows.filter((row) => matches(subjectOf(row))), highlights: testSearchHighlights(parsed) };
}
