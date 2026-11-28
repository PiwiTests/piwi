import { auditActorLabel, describeAuditEvent, type AuditEventEntry } from '#shared/audit-events';

/** Audit events as a one-sheet workbook, one row per event, newest first; `withAddress` adds the client's address. */
export async function auditEventsXlsx(items: AuditEventEntry[], withAddress: boolean): Promise<Blob> {
  const { plainXlsxTable, renderXlsx, XLSX_CONTENT_TYPE } = await import('#shared/reports/render-xlsx');
  const header = ['Time (UTC)', 'Who', ...(withAddress ? ['Address'] : []), 'What', 'Action', 'Project'];
  const rows = items.map((item) => [
    item.createdAt,
    auditActorLabel(item),
    ...(withAddress ? [item.ip] : []),
    describeAuditEvent(item),
    item.action,
    item.details?.allProjects ? 'All projects' : item.projectName,
  ]);
  const bytes = await renderXlsx([plainXlsxTable('Audit log', header, rows)]);
  return new Blob([bytes as BlobPart], { type: XLSX_CONTENT_TYPE });
}
