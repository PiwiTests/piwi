/**
 * The delivery of a `report.ready` outbox row: the snapshot's quality report
 * rendered for one channel. Email carries the trend as an inline PNG, Slack
 * and Microsoft Teams get blocks with the trend as an image or a text
 * sparkline, and a webhook the signed bundle JSON.
 */
import { loadSnapshotForDelivery } from '#shared/handlers/reports';
import { sparkline } from '#shared/reports/chart';
import { sentencesFor } from '#shared/reports/sentences';
import type { ReportBundle } from '#shared/reports/types';
import { REPORT_READY_EVENT, type ReportReadyPayload } from '#shared/notification-events';
import type { DrizzleDB } from '#shared/handlers/db';
import { EMAIL_CHART } from '#shared/reports/render-email';
import { firstTrendBlock, reportDigest } from '#shared/reports/digest';
import { isEmailConfigured, renderQualityReportEmail, sendEmail, type EmailAttachment } from '../email';
import { snapshotChartPng } from './chart-png';
import { slackEscape } from '../notifications/slack';
import { siteBaseUrl } from '../site-url';

/** Slack caps a section's fields at ten and its text at 3000 characters. */
const SLACK_FIELDS = 10;
const SLACK_TEXT_MAX = 2900;

export function snapshotUrl(snapshotId: number): string {
  return `${siteBaseUrl()}/reports/${snapshotId}`;
}

export async function loadReportForDelivery(
  db: DrizzleDB,
  payload: ReportReadyPayload,
): Promise<{ bundle: ReportBundle; projectIds: number[] }> {
  const snapshot = await loadSnapshotForDelivery(db, payload.snapshotId);
  if (!snapshot) throw new Error(`Report snapshot ${payload.snapshotId} no longer exists`);
  return snapshot;
}

export async function sendReportEmail(
  to: string,
  bundle: ReportBundle,
  payload: ReportReadyPayload,
  shareUrl: string | null = null,
): Promise<void> {
  if (!isEmailConfigured()) throw new Error('SMTP not configured');
  const trend = firstTrendBlock(bundle);
  const attachments: EmailAttachment[] = [];
  if (trend) {
    attachments.push({
      filename: 'trend.png',
      content: await snapshotChartPng(payload.snapshotId, trend, EMAIL_CHART.width, EMAIL_CHART.height),
      contentType: 'image/png',
      cid: 'trend',
    });
  }
  const { subject, html, text } = renderQualityReportEmail(bundle, {
    url: snapshotUrl(payload.snapshotId),
    chartCid: trend ? 'trend' : null,
    shareUrl,
  });
  await sendEmail({ to, subject, html, text, attachments });
}

/** An address on this machine, which Slack cannot fetch an image from. */
const LOCAL_ADDRESS = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|[^/]*\.localhost)(:\d+)?(\/|$)/i;

const clip = (text: string) => (text.length > SLACK_TEXT_MAX ? `${text.slice(0, SLACK_TEXT_MAX)}…` : text);

/**
 * Slack blocks: the report's digest (`reportDigest`: the verdict and its AI
 * paragraphs, the tiles as fields, the trend, up to two lists), a button to
 * the snapshot. With a share link the trend is an image block over
 * the link's `chart.png` (an incoming webhook cannot upload a file, and the
 * image needs a public address) and a second button opens the report without
 * an account; without one, or when the link names this machine (no
 * `PIWI_SITE_URL`), the trend is a text sparkline.
 */
export function reportSlackMessage(
  bundle: ReportBundle,
  url: string,
  shareUrl: string | null = null,
): Record<string, unknown> {
  const s = sentencesFor(bundle.language);
  const digest = reportDigest(bundle);
  const blocks: Record<string, unknown>[] = [
    { type: 'header', text: { type: 'plain_text', text: clip(bundle.title).slice(0, 150), emoji: false } },
  ];
  for (const text of [digest.verdict, ...digest.narrative.paragraphs]) {
    if (text) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(slackEscape(text)) } });
  }
  if (digest.narrative.note) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: clip(slackEscape(digest.narrative.note)) }] });
  }
  if (digest.tiles.length > 0) {
    blocks.push({
      type: 'section',
      fields: digest.tiles.slice(0, SLACK_FIELDS).map((t) => ({
        type: 'mrkdwn',
        text: `*${slackEscape(t.label)}*\n${slackEscape(t.value)}${t.change ? ` (${slackEscape(t.change)})` : ''}`,
      })),
    });
  }
  const trend = digest.trend;
  const line = trend?.series[0];
  if (trend && line && shareUrl && !LOCAL_ADDRESS.test(shareUrl)) {
    const summary = trend.summary ?? line.label;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clip(slackEscape(summary)) } });
    blocks.push({ type: 'image', image_url: `${shareUrl}/chart.png`, alt_text: clip(summary).slice(0, 2000) });
  } else if (trend && line) {
    const spark = sparkline(line.points);
    if (spark) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: clip(`${slackEscape(trend.summary ?? line.label)}\n\`${spark}\``) },
      });
    }
  }
  for (const section of digest.sections) {
    const items = section.items.map((i) => `• ${slackEscape(i.text)}${i.detail ? ` (${slackEscape(i.detail)})` : ''}`);
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: clip(`*${slackEscape(section.title)}*\n${items.join('\n')}`) },
    });
  }
  blocks.push(
    {
      type: 'actions',
      elements: [
        { type: 'button', text: { type: 'plain_text', text: s.labels.openInPiwi }, url },
        ...(shareUrl
          ? [{ type: 'button', text: { type: 'plain_text', text: s.labels.readWithoutAccount }, url: shareUrl }]
          : []),
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: slackEscape(bundle.period.label) }] },
  );
  return { text: `${s.labels.qualityReport}${s.colon}${slackEscape(bundle.title)}`, blocks };
}

/** The webhook body of a quality report: the event, its payload with the snapshot link (and share link), and the bundle. */
export function reportWebhookBody(
  bundle: ReportBundle,
  payload: ReportReadyPayload,
  shareUrl: string | null = null,
): string {
  const { shareToken: _sealed, ...fields } = payload;
  return JSON.stringify({
    event: REPORT_READY_EVENT,
    payload: { ...fields, url: snapshotUrl(payload.snapshotId), ...(shareUrl ? { shareUrl } : {}) },
    bundle,
    timestamp: new Date().toISOString(),
  });
}
