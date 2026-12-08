/**
 * Client-side saved dashboards for demo mode: the dashboards CRUD, one
 * widget of a dashboard, the editor's preview and the instance default
 * (`server/api/dashboards`, `widgets/preview`,
 * `settings/default-dashboard`), through the same shared handler
 * over the in-browser database. The demo keeps no widget cache: every widget
 * request runs its handler.
 */
import { eq } from 'drizzle-orm';
import { users } from '~~/server/database/schema.sqlite';
import { getDemoDb } from '../db.client';
import { demoHttpError } from './http-error';
import { getUserAccess } from '#shared/handlers/role-bindings';
import { listEntityShareLinks } from '#shared/handlers/share-links';
import type { ProjectAccess } from '#shared/handlers/analytics/common';
import {
  createDashboard,
  dashboardDuplicateSchema,
  dashboardInputSchema,
  dashboardPatchSchema,
  DashboardError,
  dashboardActorFor,
  deleteDashboard,
  duplicateDashboard,
  getDashboard,
  getDashboardWidgetData,
  prepareDashboardWidgets,
  batchWidgetKeys,
  dashboardWidgetStream,
  listDashboards,
  loadDashboardDefinition,
  parseDashboardBody,
  previewDashboardWidget,
  saveDashboard,
  setInstanceDefaultDashboard,
  viewerScope,
  type DashboardActor,
} from '#shared/handlers/dashboards';

/** The "act as" identity; with nobody acting, authentication is off and everything is shared. */
export async function demoActor(actingUserId: number | null): Promise<DashboardActor> {
  if (!actingUserId) return dashboardActorFor(null, null);
  const db = await getDemoDb();
  const [row] = await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, actingUserId));
  // An unknown identity acts as an administrator, like the rest of the demo router.
  if (!row) return dashboardActorFor(null, null);
  return dashboardActorFor(actingUserId, await getUserAccess(db, row));
}

export async function demoDashboard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DashboardError) throw demoHttpError(error.statusCode, error.message);
    throw error;
  }
}

/** GET /api/dashboards */
export async function apiListDashboards(actingUserId: number | null) {
  return demoDashboard(async () => listDashboards(await getDemoDb(), await demoActor(actingUserId)));
}

/** POST /api/dashboards */
export async function apiCreateDashboard(body: unknown, actingUserId: number | null, access: ProjectAccess) {
  return demoDashboard(async () =>
    createDashboard(
      await getDemoDb(),
      parseDashboardBody(dashboardInputSchema, body),
      await demoActor(actingUserId),
      access,
    ),
  );
}

/** GET /api/dashboards/:id */
export async function apiGetDashboard(
  id: string,
  query: URLSearchParams | undefined,
  actingUserId: number | null,
  access: ProjectAccess,
) {
  return demoDashboard(async () => {
    const db = await getDemoDb();
    const actor = await demoActor(actingUserId);
    const { definition } = await loadDashboardDefinition(db, id, actor);
    return getDashboard(db, id, actor, access, { scope: viewerScope(definition, query), touch: true });
  });
}

/** GET /api/dashboards/:id/share-links: the links of a saved dashboard the viewer may open. */
export async function apiDashboardShareLinks(id: string, actingUserId: number | null) {
  return demoDashboard(async () => {
    const db = await getDemoDb();
    await loadDashboardDefinition(db, id, await demoActor(actingUserId));
    return { items: await listEntityShareLinks(db, 'dashboard', Number(id)) };
  });
}

/** PATCH /api/dashboards/:id */
export async function apiSaveDashboard(id: string, body: unknown, actingUserId: number | null, access: ProjectAccess) {
  return demoDashboard(async () =>
    saveDashboard(
      await getDemoDb(),
      id,
      parseDashboardBody(dashboardPatchSchema, body),
      await demoActor(actingUserId),
      access,
    ),
  );
}

/** DELETE /api/dashboards/:id */
export async function apiDeleteDashboard(id: string, actingUserId: number | null) {
  return demoDashboard(async () => deleteDashboard(await getDemoDb(), id, await demoActor(actingUserId)));
}

/** POST /api/dashboards/:id/duplicate */
export async function apiDuplicateDashboard(
  id: string,
  body: unknown,
  actingUserId: number | null,
  access: ProjectAccess,
) {
  return demoDashboard(async () =>
    duplicateDashboard(await getDemoDb(), id, await demoActor(actingUserId), {
      ...parseDashboardBody(dashboardDuplicateSchema, body),
      access,
    }),
  );
}

/** GET /api/dashboards/:id/widgets/:key */
export async function apiGetDashboardWidget(
  id: string,
  key: string,
  query: URLSearchParams | undefined,
  actingUserId: number | null,
  access: ProjectAccess,
) {
  return demoDashboard(async () =>
    getDashboardWidgetData(await getDemoDb(), id, key, query, await demoActor(actingUserId), access),
  );
}

/** GET /api/dashboards/[id]/widgets?keys=… */
export async function apiGetDashboardWidgets(
  id: string,
  query: URLSearchParams | undefined,
  actingUserId: number | null,
  access: ProjectAccess,
) {
  const db = await getDemoDb();
  const widgets = await demoDashboard(async () =>
    prepareDashboardWidgets(db, id, batchWidgetKeys(query), query, await demoActor(actingUserId), access),
  );
  return new Response(
    dashboardWidgetStream(widgets, (request) => request.run()),
    { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } },
  );
}

/** POST /api/widgets/preview */
export async function apiPreviewWidget(body: unknown, access: ProjectAccess) {
  return demoDashboard(async () => previewDashboardWidget(await getDemoDb(), body, access));
}

/** PUT /api/settings/default-dashboard */
export async function apiSetDefaultDashboard(body: unknown) {
  const value = (body as { dashboard?: unknown } | null)?.dashboard ?? null;
  return demoDashboard(async () => setInstanceDefaultDashboard(await getDemoDb(), value));
}
