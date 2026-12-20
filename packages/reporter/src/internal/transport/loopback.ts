/** Whether `hostname` names this machine: `localhost`, a `.localhost` name, `127.0.0.1` or `::1`. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  );
}
