import { requireSessionAuth, revokeUserSessions, setUserSession } from '../../../../utils/auth';
import { unlinkProvider } from '../../../../utils/oauth';
import { requestAuditActor } from '../../../../utils/audit';

defineRouteMeta({
  openAPI: {
    tags: ['Auth'],
    summary: 'Disconnect an OAuth provider',
    description:
      'Removes the OAuth provider link from the current user. Requires the account to have a password set so the user keeps a way to sign in. Takes a signed-in session: a request with an API key is refused (403).',
    parameters: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string' } }],
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  const user = await requireSessionAuth(event);

  const provider = getRouterParam(event, 'provider');
  if (!provider) {
    throw apiError({ statusCode: 400, message: 'Provider is required' });
  }

  await unlinkProvider(user.id, provider, requestAuditActor(event, user));

  // Removing a sign-in method revokes other sessions; keep the current device in.
  const epoch = await revokeUserSessions(user.id);
  await setUserSession(event, {
    userId: user.id,
    sessionEpoch: epoch,
  });

  return { success: true };
});
