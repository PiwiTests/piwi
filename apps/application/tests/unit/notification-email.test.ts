import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { renderNotificationEmail } from '../../server/utils/email';
import { escapeHtml } from '#shared/email-layout';
import {
  NOTIFICATION_EVENTS,
  renderEventSubject,
  type ClusterFixedPayload,
  type ClusterNewPayload,
  type ClusterRegressedPayload,
  type NotificationEvent,
  type NotificationPayload,
} from '#shared/notification-events';

const SITE = 'https://piwi.example.com';

const fixed: ClusterFixedPayload = {
  clusterId: 42,
  projectId: 2,
  projectName: 'checkout',
  signature: 'TimeoutError: locator.click',
  title: 'Pay button never enables',
  runId: 9,
  verification: 'stopped-failing',
};

const regressed: ClusterRegressedPayload = {
  clusterId: 42,
  projectId: 2,
  projectName: 'checkout',
  signature: 'TimeoutError: locator.click',
  title: 'Pay button never enables',
  runId: 10,
  fixLandedRunId: 9,
  fixIdentified: true,
};

const knownIssue = { key: 'PAY-17', url: 'https://tracker.example.com/browse/PAY-17' };

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

let previousSiteUrl: string | undefined;

beforeEach(() => {
  previousSiteUrl = process.env.PIWI_SITE_URL;
  process.env.PIWI_SITE_URL = SITE;
});

afterEach(() => {
  if (previousSiteUrl === undefined) delete process.env.PIWI_SITE_URL;
  else process.env.PIWI_SITE_URL = previousSiteUrl;
});

describe('cluster.fixed email', () => {
  test('carries the verdict, project, cluster title, signature and a link to the cluster', () => {
    const { html, text } = renderNotificationEmail('cluster.fixed', fixed);
    expect(html).toContain('Cluster stopped failing');
    expect(html).toContain('checkout');
    expect(html).toContain('Pay button never enables');
    expect(html).toContain('TimeoutError: locator.click');
    expect(html).toContain(`href="${SITE}/failure-clusters/42"`);
    expect(text).toContain('Cluster stopped failing — checkout');
    expect(occurrences(text, 'Pay button never enables')).toBe(1);
    expect(text).toContain('TimeoutError: locator.click');
    expect(text).toContain(`Open the cluster: ${SITE}/failure-clusters/42`);
  });

  test('names the known issue with a link when the payload has one', () => {
    const { html, text } = renderNotificationEmail('cluster.fixed', { ...fixed, knownIssue });
    expect(html).toContain('>Tracked in</td>');
    expect(html).toContain(`<a href="${knownIssue.url}"`);
    expect(html).toContain('>PAY-17</a>');
    expect(text).toContain(`Tracked in: PAY-17 (${knownIssue.url})`);
  });

  test('omits the known-issue line when the payload has none', () => {
    const { html, text } = renderNotificationEmail('cluster.fixed', fixed);
    expect(html).not.toContain('Tracked in');
    expect(text).not.toContain('Tracked in');
  });

  test('says when the verdict resolved the cluster, and a verified fix names itself', () => {
    const { html, text } = renderNotificationEmail('cluster.fixed', {
      ...fixed,
      verification: 'diagnosis-verified',
      resolved: true,
    });
    expect(html).toContain('Diagnosis verified');
    expect(html).toContain('Triage status set to resolved.');
    expect(text).toContain('Triage status set to resolved.');
    expect(renderNotificationEmail('cluster.fixed', fixed).html).not.toContain('Triage status');
  });

  test('shows the signature once when there is no title, or the title is the signature', () => {
    const noTitle = renderNotificationEmail('cluster.fixed', { ...fixed, title: null });
    expect(occurrences(noTitle.html, fixed.signature)).toBe(1);
    expect(occurrences(noTitle.text, fixed.signature)).toBe(1);
    const same = renderNotificationEmail('cluster.fixed', { ...fixed, title: fixed.signature });
    expect(occurrences(same.html, fixed.signature)).toBe(1);
    expect(same.text).not.toContain(`${fixed.signature}\n${fixed.signature}`);
  });
});

describe('cluster.regressed email', () => {
  test('carries the regression, cluster, known issue and link', () => {
    const { html, text } = renderNotificationEmail('cluster.regressed', { ...regressed, knownIssue });
    expect(html).toContain('Fix regressed');
    expect(html).toContain('Pay button never enables');
    expect(html).toContain('TimeoutError: locator.click');
    expect(html).toContain('>PAY-17</a>');
    expect(html).toContain(`href="${SITE}/failure-clusters/42"`);
    expect(html).not.toContain('Triage status');
    expect(text).toContain('Fix regressed — checkout');
    expect(text).toContain(`Tracked in: PAY-17 (${knownIssue.url})`);
  });

  test('claims no fix when none was identified', () => {
    const { text } = renderNotificationEmail('cluster.regressed', { ...regressed, fixIdentified: false });
    expect(text).toContain('Failing again — checkout');
    expect(text).toContain('Every affected test passed in run #9, and the error is back in run #10.');
    expect(text).not.toMatch(/fix/i);
  });

  test('says when the regression reopened the cluster', () => {
    const { html, text } = renderNotificationEmail('cluster.regressed', { ...regressed, reopened: true });
    expect(html).toContain('Triage status set back to open.');
    expect(text).toContain('Triage status set back to open.');
  });
});

describe('notification email escaping', () => {
  const hostile = '<img src=x onerror=alert(1)> & "quoted"';
  const escaped = '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;';

  test('cluster.fixed escapes the project, title, signature and known issue', () => {
    const { html } = renderNotificationEmail('cluster.fixed', {
      ...fixed,
      projectName: hostile,
      title: hostile,
      signature: `${hostile} sig`,
      knownIssue: { key: hostile, url: 'https://tracker.example.com/?a=1&b="2"' },
    });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escaped);
    expect(html).toContain('href="https://tracker.example.com/?a=1&amp;b=&quot;2&quot;"');
    expect(html).toContain(`<title>Cluster stopped failing — ${escaped}</title>`);
  });

  test('cluster.regressed escapes the project and title', () => {
    const { html } = renderNotificationEmail('cluster.regressed', {
      ...regressed,
      projectName: hostile,
      title: hostile,
    });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escaped);
  });

  test('cluster.new escapes the title, project and known-issue link', () => {
    const payload: ClusterNewPayload = {
      clusterId: 5,
      projectId: 2,
      projectName: hostile,
      signature: 'sig',
      title: hostile,
      runId: 1,
      knownIssue: { key: 'K-1', url: 'https://tracker.example.com/?a=1&b="2"' },
    };
    const { html } = renderNotificationEmail('cluster.new', payload);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('href="https://tracker.example.com/?a=1&amp;b=&quot;2&quot;"');
    expect(html).toContain(`<title>New failure cluster — ${escaped}</title>`);
  });

  test('every event has its own email, which escapes the project in its banner and title', () => {
    const run = {
      runId: 3,
      projectId: 1,
      projectName: hostile,
      status: 'failed',
      totalTests: 4,
      failedTests: 1,
      passedTests: 3,
      flakyTests: 1,
    };
    const payloads: Record<NotificationEvent, NotificationPayload> = {
      'run.finished': run,
      'run.failed': run,
      'run.failed.default_branch': run,
      'run.interrupted': { ...run, status: 'interrupted' },
      'flakiness.spike': run,
      'perf.regression': { ...run, durationMs: 9000, baselineDurationMs: 6000, regressionPct: 50 },
      'cluster.new': { clusterId: 5, projectId: 1, projectName: hostile, signature: hostile, runId: 3 },
      'cluster.fixed': { ...fixed, projectName: hostile },
      'cluster.regressed': { ...regressed, projectName: hostile },
      'diagnosis.completed': { clusterId: 5, projectId: 1, summary: hostile, rootCause: hostile },
      'auto_heal.pr_opened': {
        projectId: 1,
        projectName: hostile,
        runId: 3,
        prNumber: 7,
        prUrl: 'https://example.com/pr/7',
        branch: hostile,
        editCount: 2,
      },
      'bug.looks_fixed': {
        projectId: 1,
        projectName: hostile,
        runId: 3,
        tests: [{ title: hostile, filePath: hostile, executionId: 9, testCaseId: 4 }],
      },
      'environment.incident': {
        ...run,
        rule: 'host-unreachable',
        reason: hostile,
        host: hostile,
        otherProjects: 0,
        incidentKey: 'k',
      },
      'test.stuck': {
        runId: 3,
        projectId: 1,
        projectName: hostile,
        testTitle: hostile,
        location: hostile,
        browserName: hostile,
        startedAt: 1_700_000_000_000,
        elapsedMs: 300_000,
        usualMs: 8000,
      },
      'target.crossed': {
        projectId: 1,
        projectName: hostile,
        target: 'testPassRate',
        metric: 'test-pass-rate',
        direction: 'min',
        goal: 98,
        actual: 95.5,
        met: false,
        day: '2026-12-01',
      },
    };
    for (const event of NOTIFICATION_EVENTS) {
      const { html, text } = renderNotificationEmail(event, payloads[event]);
      expect(html, event).toMatch(/^<!DOCTYPE html>/);
      expect(html, event).not.toContain('<img src=x');
      expect(html, event).toContain(`<title>${escapeHtml(renderEventSubject(event, payloads[event]))}</title>`);
      expect(text, event).toContain(renderEventSubject(event, payloads[event]).split(' — ')[0]);
    }
  });
});
