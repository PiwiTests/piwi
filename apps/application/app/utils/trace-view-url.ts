/**
 * The trace view's address holds its state: the action selected, the moment and the view of its page, the details tab
 * (`/test-run-cases/7/trace?action=call%4013&phase=before&view=aria&tab=network`) and, on the **Locator** tab, the
 * locator looked for (`locator=`). An action's id names it for as
 * long as the trace is stored: a trace is kept by its content. A link may name a moment instead of an action (`at`, epoch
 * ms on the trace's clock): the view opens on the action whose page it shows then.
 */
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import type { TracePageView } from '~/utils/trace-source';

/** The details tabs of the trace view, in their order. */
export const TRACE_DETAILS_TABS = [
  'call',
  'log',
  'locator',
  'console',
  'network',
  'source',
  'attachments',
  'metadata',
] as const;
export type TraceDetailsTab = (typeof TRACE_DETAILS_TABS)[number];

const PHASES: readonly SnapshotPhase[] = ['before', 'action', 'after'];
const VIEWS: readonly TracePageView[] = ['screenshot', 'dom', 'aria', 'video'];

/** What the trace view shows; a part left out is the view's own choice. */
export interface TraceViewState {
  action?: string | null;
  phase?: SnapshotPhase | null;
  view?: TracePageView | null;
  tab?: TraceDetailsTab | null;
  /** The locator the **Locator** tab looks for. */
  locator?: string | null;
  /** A moment, epoch ms on the trace's clock, whose action the view opens on when no action is named. */
  at?: number | null;
}

/** The longest action id an address may name. */
const MAX_ACTION_CHARS = 200;
/** The longest locator an address may name. */
const MAX_LOCATOR_CHARS = 1000;

function one<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/** The state an address's query names, each part only when it is one the view knows. */
export function traceViewStateFromQuery(query: Record<string, unknown>): TraceViewState {
  const { action, locator } = query;
  const at = typeof query.at === 'string' && /^\d{1,15}$/.test(query.at) ? Number(query.at) : undefined;
  return {
    action: typeof action === 'string' && action && action.length <= MAX_ACTION_CHARS ? action : undefined,
    phase: one(query.phase, PHASES),
    view: one(query.view, VIEWS),
    tab: one(query.tab, TRACE_DETAILS_TABS),
    locator: typeof locator === 'string' && locator.trim() && locator.length <= MAX_LOCATOR_CHARS ? locator : undefined,
    at,
  };
}

/** A state as the query keys of its address, a part left out as no key. */
export function traceViewQuery(state: TraceViewState): Record<string, string | undefined> {
  return {
    action: state.action ?? undefined,
    phase: state.phase ?? undefined,
    view: state.view ?? undefined,
    tab: state.tab ?? undefined,
    locator: state.locator?.trim() && state.locator.length <= MAX_LOCATOR_CHARS ? state.locator.trim() : undefined,
    at: state.at == null ? undefined : String(Math.round(state.at)),
  };
}

/** The trace view of an execution at a state. */
export function traceViewPath(testRunsCaseId: number, state: TraceViewState = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(traceViewQuery(state))) if (value) params.set(key, value);
  const query = params.toString();
  return `/test-run-cases/${testRunsCaseId}/trace${query ? `?${query}` : ''}`;
}
