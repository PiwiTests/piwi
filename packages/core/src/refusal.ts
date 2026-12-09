/**
 * The codes a dashboard names its refusals with, read from an answer's body, so every tool tells the same refusal in
 * its own words.
 */

/** The code of the dashboard's refusal of a write while it is read-only: it takes none for now, and reads still go. */
export const READ_ONLY_CODE = 'READ_ONLY';

/** The code of the dashboard's refusal of files once its storage reaches its quota: results are still kept. */
export const QUOTA_FILES_CODE = 'STORAGE_QUOTA_FILES_REFUSED';

/** The code of the dashboard's refusal of a new run once its storage is past its quota's ceiling. */
export const QUOTA_RUNS_CODE = 'STORAGE_QUOTA_EXCEEDED';

/**
 * The code of the dashboard's refusal (403) of a key that belongs to a connected app, on any route but that app's: the
 * key itself is refused, whatever the route.
 */
export const APP_KEY_ONLY_CODE = 'APP_KEY_ONLY';

/**
 * The code of the dashboard's own 404: what a route names (a project, a bug report) is not there. A route the dashboard
 * does not have answers a 404 without it.
 */
export const NOT_FOUND_CODE = 'NOT_FOUND';

/**
 * The code a page in front of a dashboard answers with (503, in a refusal's body) while no dashboard answers behind it:
 * one that is starting, or that whoever runs it stopped. The dashboard never sends it; a proxy's maintenance page may.
 */
export const NOT_RUNNING_CODE = 'INSTANCE_NOT_RUNNING';

/** Whether an answer of `status` whose body names `code` says that the instance is not running. */
export function notRunning(status: number, code: string | null | undefined): boolean {
  return status === 503 && code === NOT_RUNNING_CODE;
}

/**
 * The code the dashboard names a failed request with: the `data.errorCode` of its JSON body (`text`), as every refusal
 * of its own carries one (`{ statusCode, message, data: { errorCode } }`). Null for any other body.
 */
export function refusalCode(text: string): string | null {
  return refusalOf(text).code;
}

/**
 * What a failed request's body says: its `message` and its `data.errorCode`, each null when the body is not JSON or
 * lacks it. The code names a refusal of the dashboard; a `message` may come from any JSON body, a proxy's too.
 */
export function refusalOf(text: string): { message: string | null; code: string | null } {
  try {
    const body = JSON.parse(text) as { message?: unknown; data?: { errorCode?: unknown } | null } | null;
    const code = body?.data?.errorCode;
    const message = body?.message;
    return {
      message: typeof message === 'string' && message !== '' ? message : null,
      code: typeof code === 'string' && code !== '' ? code : null,
    };
  } catch {
    return { message: null, code: null };
  }
}
