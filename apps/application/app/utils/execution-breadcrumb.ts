import type { BreadcrumbItem } from '@nuxt/ui';
import { testLabel } from '#shared/utils/test-label';

/** The fields of an execution its breadcrumb reads. */
export interface ExecutionCrumbs {
  title: string;
  displayTitle?: string | null;
  testRun?: { id: number; project?: { id: number; name?: string | null; label?: string | null } | null } | null;
}

/**
 * An execution's breadcrumb, from Home down to the execution itself: its project and its run, or a plain level for
 * each one not loaded yet. `to` links the execution's crumb, for a page under it.
 */
export function executionBreadcrumb(
  execution: ExecutionCrumbs | null | undefined,
  id: number | string,
  to?: string,
): BreadcrumbItem[] {
  const project = execution?.testRun?.project;
  const run = execution?.testRun;
  return [
    { label: 'Home', icon: 'i-lucide-house', to: '/' },
    { label: 'Projects', to: '/projects' },
    project?.id
      ? { label: project.label || project.name || 'Project', to: `/projects/${project.id}` }
      : { label: 'Project' },
    run?.id ? { label: `Run #${run.id}`, to: `/test-runs/${run.id}` } : { label: 'Test run' },
    { label: (execution ? testLabel(execution) : '') || `Execution #${id}`, ...(to ? { to } : {}) },
  ];
}
