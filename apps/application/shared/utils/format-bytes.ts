/**
 * Human-readable byte sizes, shared by the app (storage stats, file lists) and
 * the server (upload-limit messages) so a size reads identically wherever it
 * appears — including when the server's rejection quotes the same limit the
 * import page showed before uploading. Bytes are whole (`27 B`); every larger unit
 * keeps two decimals (`1.50 KB`).
 */
export function formatBytes(bytes?: number | null): string {
  if (!bytes || bytes === 0) return '0 B';

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.max(0, Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k))));

  if (i === 0) return `${Math.round(bytes)} B`;
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}
