// Every answer names this dashboard's wire version and the oldest it reads (`Piwi-Wire: 1; min=1`), so a tool warns
// of a gap from any of them. A tool that names a version outside that range is logged, once per version: nothing is
// refused.
import { getRequestHeader, setResponseHeader } from 'h3';
import {
  dashboardWireHeader,
  OLDEST_WIRE_VERSION,
  parseClientWire,
  WIRE_HEADER,
  WIRE_VERSION,
} from '@piwitests/core/wire-version';

const logged = new Set<number>();

export default defineEventHandler((event) => {
  if (event.path.startsWith('/_nuxt/')) return;
  setResponseHeader(event, WIRE_HEADER, dashboardWireHeader());
  const tool = parseClientWire(getRequestHeader(event, WIRE_HEADER));
  if (tool === null || (tool >= OLDEST_WIRE_VERSION && tool <= WIRE_VERSION) || logged.has(tool)) return;
  logged.add(tool);
  console.warn(
    tool < OLDEST_WIRE_VERSION
      ? `[wire] A tool of wire version ${tool} reached this dashboard, which reads ${OLDEST_WIRE_VERSION} to ${WIRE_VERSION}: it may send what this dashboard no longer reads. Update that tool.`
      : `[wire] A tool of wire version ${tool} reached this dashboard, which reads ${OLDEST_WIRE_VERSION} to ${WIRE_VERSION}: it may send what this dashboard does not read yet. Update this dashboard.`,
  );
});
