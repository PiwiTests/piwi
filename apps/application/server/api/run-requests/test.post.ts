import { eq } from 'drizzle-orm';
import { createTestRequest, testRequestBodySchema } from '#shared/handlers/run-requests';
import { getDatabase } from '../../database';
import { runRequests } from '../../database/schema';
import { refuseApiKey, requireAuth } from '../../utils/auth';
import { publishRunRequest } from '../../utils/run-target-events';
import {
  limitRunRequestRate,
  newRunRequestId,
  requireSignInForRunRequests,
  runRequestView,
} from '../../utils/run-requests';

defineRouteMeta({
  openAPI: {
    tags: ['Run requests'],
    summary: 'Send a test request to one of your connected apps',
    description:
      'Stores a test request (kind `test`) for one of the caller’s own connected apps that run tests (the desktop app, Piwi Runner), named by `targetId`: the app shows it in its window, naming the instance and the caller, and the person answers **It works** or **Not now** there. An app takes one test request at a time. Nothing runs and no project is involved: the request has no project, no test and no source. Follow it with `GET /api/run-requests/{id}`: `waiting` until the app claims it, `claimed` while the app shows it, then `ended` with outcome `passed` after **It works**, `declined` after **Not now**, `expired` when the app did not claim it within 2 minutes. An app that cannot answer a test request is never offered one: the request keeps waiting, with `detail` saying to update the app, until it expires. It counts in the caller’s 5 waiting requests and in the rate limit of `POST /api/run-requests`. Needs sign-in turned on and a signed-in session (an API key is refused); **Run on my machine** need not be on for any project.',
    'x-required-permission': 'signed-in',
    responses: {
      200: { description: 'The stored request, as `GET /api/run-requests/{id}` answers it' },
      400: { description: 'The body names no `targetId`' },
      403: { description: 'Sign-in is off, or the caller used an API key' },
      404: { description: 'No connected app of the caller has this id' },
      409: { description: 'A test request to this app has not ended yet' },
      429: { description: 'Too many requests from this user, or 5 of theirs are already waiting' },
    },
  },
});

export default eventHandler(async (event) => {
  requireSignInForRunRequests(event);
  const user = await requireAuth(event);
  refuseApiKey(event);
  limitRunRequestRate(event, user.id);

  const parsed = testRequestBodySchema.safeParse(await readBody(event));
  if (!parsed.success) {
    throw apiError({ statusCode: 400, message: 'Invalid request body', data: parsed.error.issues });
  }
  const db = await getDatabase();
  const created = await createTestRequest(db, {
    id: newRunRequestId(),
    requesterId: user.id,
    targetId: parsed.data.targetId,
  });
  if (!created.ok) throw apiError({ statusCode: created.statusCode, message: created.message });
  // The app hears it at once when its stream is open; an app that cannot answer it makes it say so.
  await publishRunRequest(db, created.row).catch(() => {});
  const [stored] = await db.select().from(runRequests).where(eq(runRequests.id, created.row.id));
  return runRequestView(db, stored ?? created.row);
});
