import { getDatabase } from '../../../../database';
import { requireAuth } from '../../../../utils/auth';
import { getProjectScope } from '../../../../utils/project-access';
import { dashboardActor, dashboardRoute } from '../../../../utils/dashboards';
import { cachedDashboardWidget } from '../../../../utils/dashboard-widget-cache';
import { batchWidgetKeys, dashboardWidgetStream, prepareDashboardWidgets } from '#shared/handlers/dashboards';

defineRouteMeta({
  openAPI: {
    tags: ['Analytics'],
    summary: 'Several widgets of a dashboard',
    description:
      'The data of the widgets `keys` names (comma-separated, at most 100) of a dashboard (`id` a built-in key or a saved id), as newline-delimited JSON: one line per widget as it completes, `{ "key", "data" }` with the JSON `GET /api/dashboards/[id]/widgets/[key]` returns, or `{ "key", "error": { "statusCode", "message" } }`. The widgets share one read of the definition and of the scope; each answer is cached as the single-widget route caches it. The query carries the viewer’s scope with the keys of `GET /api/widgets/[widget]`. 400 without keys or past 100.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
      {
        name: 'keys',
        in: 'query',
        required: true,
        schema: { type: 'string' },
        description: 'The widget keys, comma-separated',
      },
    ],
    responses: { 200: { description: 'One JSON object per line', content: { 'application/x-ndjson': {} } } },
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();
  const access = await getProjectScope(db, user as any);
  const query = getQuery(event);
  const widgets = await dashboardRoute(async () =>
    prepareDashboardWidgets(
      db as any,
      getRouterParam(event, 'id'),
      batchWidgetKeys(query),
      query,
      await dashboardActor(event, user as any),
      access,
    ),
  );
  setResponseHeader(event, 'Content-Type', 'application/x-ndjson; charset=utf-8');
  setResponseHeader(event, 'Cache-Control', 'no-store');
  return dashboardWidgetStream(widgets, (request) => cachedDashboardWidget(request, access));
});
