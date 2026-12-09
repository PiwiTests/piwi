import { describe, it, expect } from 'vitest';
import {
  buildOpenAiBody,
  postOpenAiWithFallbacks,
  type AiCallOptions,
  type OpenAiAttempt,
} from '../../server/utils/ai-provider';
import { buildOpenAiToolBody, type AiStepRequest } from '../../server/utils/ai-tool-calls';
import { parseEnvTemperature, rolesFromLegacy } from '../../server/utils/ai-settings';
import type { ResolvedAiRole } from '~~/types/api';

function role(temperature: number | null): ResolvedAiRole {
  return { provider: 'openai', apiKey: '', model: 'gpt-test', baseUrl: 'http://localhost:1234/v1', temperature };
}

const opts: AiCallOptions = { system: 'system prompt', user: 'user prompt' };
const attempt: OpenAiAttempt = {
  strictFormat: true,
  withImages: false,
  completionTokenParameter: 'max_tokens',
  reasoningEffortNone: false,
};

describe('buildOpenAiBody temperature', () => {
  it('omits temperature entirely when unset — required so reasoning models (o1/o3/GPT-5-class) do not reject the request', () => {
    const body = buildOpenAiBody(role(null), opts, attempt);
    expect('temperature' in body).toBe(false);
  });

  it('sends the exact configured value when set', () => {
    const body = buildOpenAiBody(role(0.3), opts, attempt);
    expect(body.temperature).toBe(0.3);
  });

  it('sends an explicit 0 when configured (a valid value for non-reasoning models)', () => {
    const body = buildOpenAiBody(role(0), opts, attempt);
    expect(body.temperature).toBe(0);
  });
});

describe('parseEnvTemperature', () => {
  it('reads a string or a number, including an explicit 0', () => {
    expect(parseEnvTemperature('0.3')).toBe(0.3);
    expect(parseEnvTemperature(0.3)).toBe(0.3);
    expect(parseEnvTemperature('0')).toBe(0);
    expect(parseEnvTemperature(0)).toBe(0);
  });

  it('is undefined when unset, empty or not a number', () => {
    expect(parseEnvTemperature(undefined)).toBeUndefined();
    expect(parseEnvTemperature(null)).toBeUndefined();
    expect(parseEnvTemperature('')).toBeUndefined();
    expect(parseEnvTemperature('warm')).toBeUndefined();
  });

  it('keeps an explicit 0 on the roles built from the runtime config', () => {
    const roles = rolesFromLegacy({
      provider: 'openai',
      model: 'gpt-test',
      temperature: 0,
      researchModel: 'research-model',
      researchTemperature: 0.5,
    });

    expect(roles.diagnosis?.temperature).toBe(0);
    expect(roles.research?.temperature).toBe(0.5);
  });
});

describe('reasoning_effort fallback for function tools', () => {
  const refusal =
    "Function tools with reasoning_effort are not supported for gpt-x in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
  const step: AiStepRequest = {
    system: 's',
    messages: [{ role: 'user', text: 'hi' }],
    tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
    toolChoice: 'auto',
    maxTokens: 100,
  };

  it('sends no reasoning_effort until the server asks for it', () => {
    expect('reasoning_effort' in buildOpenAiToolBody(role(null), step, attempt)).toBe(false);
    expect(buildOpenAiToolBody(role(null), step, { ...attempt, reasoningEffortNone: true }).reasoning_effort).toBe(
      'none',
    );
  });

  it('sends it on plain and JSON-schema bodies too, so the retry is never identical', () => {
    const on = { ...attempt, reasoningEffortNone: true };
    expect(buildOpenAiBody(role(null), opts, on).reasoning_effort).toBe('none');
    expect('reasoning_effort' in buildOpenAiBody(role(null), opts, attempt)).toBe(false);
  });

  it('retries once with reasoning_effort none after that 400', async () => {
    const sent: OpenAiAttempt[] = [];
    const { res } = await postOpenAiWithFallbacks(
      async (a) => {
        sent.push({ ...a });
        return sent.length === 1 ? new Response(refusal, { status: 400 }) : new Response('{}', { status: 200 });
      },
      { system: '', user: '' },
      'gpt-x',
    );
    expect(res.ok).toBe(true);
    expect(sent.map((a) => a.reasoningEffortNone)).toEqual([false, true]);
  });

  it('does not loop when the server still refuses', async () => {
    let calls = 0;
    const { res } = await postOpenAiWithFallbacks(
      async () => {
        calls++;
        return new Response(refusal, { status: 400 });
      },
      { system: '', user: '' },
      'gpt-x',
    );
    expect(res.status).toBe(400);
    expect(calls).toBe(2);
  });
});
