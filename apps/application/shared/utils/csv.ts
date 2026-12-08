/**
 * CSV for machine consumers (`/api/rollups`). A cell starting with `=`, `+`,
 * `-`, `@`, a tab or a carriage return is prefixed with `'`, so a spreadsheet
 * never executes a value as a formula.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell: formula-guarded, quoted when it holds a separator, a quote or a line break. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value !== 'number' && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows (a header first) as one CSV. */
export function renderRowsCsv(rows: Array<Array<string | number | null | undefined>>): string {
  return `${rows.map((cells) => cells.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
