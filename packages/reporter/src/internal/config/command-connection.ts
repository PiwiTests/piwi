import { applyRequestedRunEnv, namesRequestedRun } from './requested-run.js';

/**
 * The dashboard and the project a `piwi` command's own flags name, given to the run it starts as JSON: over the
 * config's options, the environment and every `.env`, so the run reports where the command reads from. Not an option.
 */
export const PIWI_COMMAND_CONNECTION_ENV = 'PIWI_COMMAND_CONNECTION';

export interface CommandConnection {
  serverUrl?: string;
  /** The key that goes with `serverUrl`, null for none: a key of the config or a `.env` never goes to that URL. */
  apiKey?: string | null;
  project?: string;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** What the command that started the run named, or null when it named nothing or no command started it. */
export function readCommandConnection(env: NodeJS.ProcessEnv): CommandConnection | null {
  const raw = env[PIWI_COMMAND_CONNECTION_ENV];
  if (!raw) return null;
  let named: Record<string, unknown> | null;
  try {
    named = JSON.parse(raw) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  const serverUrl = text(named?.serverUrl);
  const project = text(named?.project);
  if (!serverUrl && !project) return null;
  return {
    ...(serverUrl ? { serverUrl, apiKey: text(named?.apiKey) ?? null } : {}),
    ...(project ? { project } : {}),
  };
}

/**
 * Write in `env` what goes over the connection a config bridged into it: a requested run's (`applyRequestedRunEnv`),
 * else that of the command that started the run. The global setup and the workers, which load the config again, read
 * it there.
 */
export function applyRunOverrides(env: NodeJS.ProcessEnv): void {
  if (namesRequestedRun(env)) {
    applyRequestedRunEnv(env);
    return;
  }
  const command = readCommandConnection(env);
  if (command?.serverUrl) {
    env.PIWI_DASHBOARD_URL = command.serverUrl;
    if (command.apiKey) env.PIWI_API_KEY = command.apiKey;
    else delete env.PIWI_API_KEY;
    delete env.PIWI_USERNAME;
    delete env.PIWI_PASSWORD;
  }
  if (command?.project) env.PIWI_PROJECT_NAME = command.project;
}
