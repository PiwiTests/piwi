/**
 * The CI server part of a CI action's form: the editable state a stored target
 * opens as, the target a save sends, and the request preview the form shows.
 */
import { type CiActionTarget } from '#shared/ci-actions';
import { ciServerTargetOf } from '#shared/ci-targets';
import {
  CiTemplateError,
  CI_SERVER_PRESET_REGISTRY,
  ciAuthHeaderProblem,
  ciServerRequestTemplate,
  customizeCiServerTarget,
  isUnderBaseUrl,
  normalizeCiServerBaseUrl,
  renderCiRequest,
  resolveCiServerTarget,
  unknownCiPlaceholder,
  urlPathClimbs,
  type CiServerPreset,
  type CiServerTarget,
} from '#shared/ci-server';

/** The fields of the Jenkins preset the form edits, for the re-run and for Flake Lab. */
export interface CiServerPresetFields {
  job: string;
  ref: string;
  argsParameter: string;
  dispatchParameter: string;
}

export interface CiServerFormState {
  preset: CiServerPreset;
  baseUrl: string;
  /** The credential the requests carry; null for the instance's, under its URL. */
  credentialId: number | null;
  rerun: CiServerPresetFields;
  flakeLab: CiServerPresetFields;
  /** Custom only: the default branch, and the `custom` block as JSON text (`auth`, `rerun`, `flakeLab`). */
  customRef: string;
  customJson: string;
}

const fields = (input?: Record<string, string>): CiServerPresetFields => ({
  job: input?.job ?? '',
  ref: input?.ref ?? '',
  argsParameter: input?.argsParameter ?? '',
  dispatchParameter: input?.dispatchParameter ?? '',
});

type CiServerActionTarget = Extract<CiActionTarget, { type: 'ci-server' }>;

/** The state a stored target opens as; a new form starts on Jenkins. */
export function ciServerFormState(target: CiServerTarget | null | undefined): CiServerFormState {
  return {
    preset: target?.preset ?? 'jenkins',
    baseUrl: target?.baseUrl ?? '',
    credentialId: target?.credentialId ?? null,
    rerun: fields(target?.preset === 'custom' ? undefined : target?.rerun),
    flakeLab: fields(target?.preset === 'custom' ? undefined : target?.flakeLab),
    customRef: target?.preset === 'custom' ? (target.rerun.ref ?? '') : '',
    customJson: target?.custom ? JSON.stringify(target.custom, null, 2) : '',
  };
}

const trimmed = (input: CiServerPresetFields) =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value.trim()));

/**
 * The target a save sends, or why it cannot be saved: a Jenkins target needs
 * its job, a Custom one a re-run request in valid JSON with a header its
 * credential can go in, and a base URL, when given, must be an http(s) URL.
 * With `instanceUrl` given (null when the instance sets no CI server), a form
 * without a base URL and without a credential is refused when there is no
 * instance URL to fall back on.
 */
export function ciServerTargetFromForm(
  state: CiServerFormState,
  opts?: { instanceUrl: string | null },
): { target: CiServerTarget; error: null } | { target: null; error: string } {
  if (state.baseUrl.trim() && !normalizeCiServerBaseUrl(state.baseUrl)) {
    const error = urlPathClimbs(state.baseUrl)
      ? 'The base URL path cannot hold a segment that climbs once decoded, such as ..%2F.'
      : 'The base URL must be an http(s) URL, without a query.';
    return { target: null, error };
  }
  let custom: unknown;
  if (state.preset === 'custom') {
    try {
      custom = JSON.parse(state.customJson || '{}');
    } catch {
      return { target: null, error: 'The custom request is not valid JSON.' };
    }
  }
  const target = resolveCiServerTarget({
    preset: state.preset,
    baseUrl: state.baseUrl,
    credentialId: state.credentialId ?? undefined,
    rerun: state.preset === 'custom' ? { ref: state.customRef } : trimmed(state.rerun),
    flakeLab: state.preset === 'custom' ? undefined : trimmed(state.flakeLab),
    custom,
  });
  if (!target) {
    return {
      target: null,
      error:
        state.preset === 'custom'
          ? 'The custom request needs a re-run request with a POST or PUT method and a path.'
          : `${CI_SERVER_PRESET_REGISTRY[state.preset].label} needs the job to re-run.`,
    };
  }
  const authProblem = target.custom ? ciAuthHeaderProblem(target.custom.auth) : null;
  if (authProblem) return { target: null, error: `${authProblem}.` };
  const unknown = target.custom ? unknownCiPlaceholder(target.custom) : null;
  if (unknown) return { target: null, error: `The request names an unknown placeholder {{${unknown}}}.` };
  if (opts && !target.baseUrl && !target.credentialId && !opts.instanceUrl) {
    return { target: null, error: 'Set a base URL or pick a credential: the instance has no CI server.' };
  }
  return { target, error: null };
}

/** The form state a CI action's CI server target opens as; a new one starts on Jenkins. */
export function ciServerFormFromAction(target: CiServerActionTarget | null | undefined): CiServerFormState {
  return ciServerFormState(target ? ciServerTargetOf(target) : null);
}

/** The CI action target a form saves, or why it cannot be saved; the same checks as {@link ciServerTargetFromForm}. */
export function ciActionTargetFromForm(
  state: CiServerFormState,
  opts?: { instanceUrl: string | null },
): { target: CiServerActionTarget; error: null } | { target: null; error: string } {
  const resolved = ciServerTargetFromForm(state, opts);
  if (!resolved.target) return resolved;
  const { preset, baseUrl, credentialId, rerun, custom } = resolved.target;
  return {
    target: {
      type: 'ci-server',
      preset,
      ...(baseUrl ? { baseUrl } : {}),
      ...(credentialId ? { credentialId } : {}),
      fields: rerun,
      ...(custom ? { custom: { auth: custom.auth, request: custom.rerun } } : {}),
    },
    error: null,
  };
}

/**
 * The form state of a preset turned into Custom, sending the same requests and the action's `inputs` in them, and the
 * names of the inputs written there; null for a form that cannot be saved, or is Custom already.
 */
export function customizeCiServerForm(
  state: CiServerFormState,
  inputs: [string, string][] = [],
): { state: CiServerFormState; written: string[] } | null {
  const resolved = ciServerTargetFromForm(state);
  if (!resolved.target || resolved.target.preset === 'custom') return null;
  return {
    state: ciServerFormState(customizeCiServerTarget(resolved.target, inputs)),
    written: inputs.map(([name]) => name),
  };
}

/** The values a preview fills a request with, in place of a real dispatch's. */
export const CI_SERVER_PREVIEW_VALUES = {
  args: '"/tests/checkout.spec.ts:12" --project="chromium"',
  dispatchId: '0f3a9c2e7b5d4e1a',
  commit: '4e1f2a9',
};

/** The credential an action names, as the form knows it: no secret. */
export interface CiServerFormCredential {
  id: number;
  name: string;
  destination: string;
  customRequests: boolean;
  disabled: boolean;
  /** False when the variable its secret is read from is not set on the server. */
  secretEnvSet?: boolean | null;
  /** The action inputs a request carrying it may send; null for every input. */
  allowedInputs?: string[] | null;
}

/**
 * Whether the request a dispatch sends carries a credential: `credential` for
 * the one the action names, `refused` when that one would refuse it (a URL
 * outside its destination, a Custom request it does not allow, disabled, its
 * variable unset), the
 * instance's for a preset's request under the instance URL, or `none`. Decided
 * on the rendered request URL, as the server decides it.
 */
export type CiServerPreviewCredential = 'credential' | 'refused' | 'instance' | 'none';

export interface CiServerPreviewOptions {
  /** The instance's `PIWI_CI_SERVER_URL`, or null when it sets none. */
  instanceUrl: string | null;
  /** The branch the preview fills the request with. */
  branch?: string;
  /** The credential the action names, or null for none (or one the form cannot list). */
  credential?: CiServerFormCredential | null;
  /** The action's inputs, sent beside the arguments, as name and value pairs. */
  inputs?: [string, string][];
  /** The inputs a request carrying the instance's credential may send (`PIWI_CI_SERVER_ALLOWED_INPUTS`); null when unknown. */
  instanceAllowedInputs?: string[] | null;
}

export function ciServerPreviewCredential(
  preset: CiServerPreset,
  requestUrl: string,
  opts: CiServerPreviewOptions,
): CiServerPreviewCredential {
  const credential = opts.credential;
  if (credential) {
    const refused =
      credential.disabled ||
      credential.secretEnvSet === false ||
      !isUnderBaseUrl(credential.destination, requestUrl) ||
      (preset === 'custom' && !credential.customRequests);
    return refused ? 'refused' : 'credential';
  }
  if (preset !== 'custom' && opts.instanceUrl && isUnderBaseUrl(opts.instanceUrl, requestUrl)) return 'instance';
  return 'none';
}

/**
 * The request a dispatch would send, as text with the credential masked, its
 * URL, the credential it carries and whether its auth sends one at all, or why
 * it cannot be built. Its headers are
 * set as the server sets them: `Accept`, the body's `Content-Type`, the
 * template's headers, then the credential, each replacing an earlier one of the
 * same name. Its base URL is the form's, else the credential's destination,
 * else the instance's.
 */
export function ciServerRequestPreview(
  state: CiServerFormState,
  kind: 'rerun' | 'flakeLab',
  opts: CiServerPreviewOptions,
):
  | {
      text: string;
      url: string;
      credential: CiServerPreviewCredential;
      carriesAuth: boolean;
      /** The inputs left off because the credential the request carries does not allow them. */
      droppedInputs: string[];
      error: null;
    }
  | { text: null; url: null; credential: null; carriesAuth: null; droppedInputs: null; error: string } {
  const fail = (error: string) =>
    ({ text: null, url: null, credential: null, carriesAuth: null, droppedInputs: null, error }) as const;
  const resolved = ciServerTargetFromForm(state, { instanceUrl: opts.credential?.destination ?? opts.instanceUrl });
  if (!resolved.target) return fail(resolved.error);
  const spec = ciServerRequestTemplate(resolved.target, kind);
  if (!spec) return fail('No Flake Lab request is configured.');
  const baseUrl = resolved.target.baseUrl ?? opts.credential?.destination ?? opts.instanceUrl;
  if (!baseUrl) return fail('Set a base URL or pick a credential: the instance has no CI server.');
  const values = {
    ...CI_SERVER_PREVIEW_VALUES,
    args: kind === 'flakeLab' ? 'flake 12' : CI_SERVER_PREVIEW_VALUES.args,
    ref: opts.branch || resolved.target.rerun.ref || 'main',
  };
  try {
    const inputs = opts.inputs ?? [];
    let request = renderCiRequest(baseUrl, spec.template, values, inputs);
    const authName = spec.auth === 'none' ? null : typeof spec.auth === 'object' ? spec.auth.header : 'Authorization';
    const credential = authName ? ciServerPreviewCredential(resolved.target.preset, request.url, opts) : 'none';
    // As a dispatch: a request carrying a credential sends only the inputs it allows.
    const allowed =
      credential === 'credential'
        ? (opts.credential?.allowedInputs ?? null)
        : credential === 'instance'
          ? (opts.instanceAllowedInputs ?? null)
          : null;
    const droppedInputs = allowed ? inputs.map(([name]) => name).filter((name) => !allowed.includes(name)) : [];
    if (droppedInputs.length > 0) {
      request = renderCiRequest(
        baseUrl,
        spec.template,
        values,
        inputs.filter(([name]) => allowed!.includes(name)),
      );
    }
    const headers: [string, string][] = [];
    const setHeader = (name: string, value: string) => {
      const at = headers.findIndex(([n]) => n.toLowerCase() === name.toLowerCase());
      if (at >= 0) headers.splice(at, 1);
      headers.push([name, value]);
    };
    setHeader('Accept', 'application/json');
    if (request.body) setHeader('Content-Type', request.body.contentType);
    for (const [name, value] of request.headers) setHeader(name, value);
    if (authName && credential === 'credential') setHeader(authName, `•••••••• (${opts.credential!.name})`);
    if (authName && credential === 'instance') setHeader(authName, '•••••••• (the instance credential)');
    const lines = [`${request.method} ${request.url}`, ...headers.map(([name, value]) => `${name}: ${value}`)];
    if (request.body) lines.push('', request.body.text);
    return {
      text: lines.join('\n'),
      url: request.url,
      credential,
      carriesAuth: authName !== null,
      droppedInputs,
      error: null,
    };
  } catch (e) {
    return fail(e instanceof CiTemplateError ? e.message : 'The request cannot be built.');
  }
}
