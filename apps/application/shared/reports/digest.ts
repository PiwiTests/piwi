/**
 * What a short channel (email, Slack, Microsoft Teams) shows of a quality
 * report, picked from the dashboard the report renders: the verdict and its
 * AI paragraphs when the dashboard has a verdict, its first headline numbers,
 * its first trend, and up to two of its lists. A dashboard without a list
 * (the gaps digest) gives its tables instead, from the widgets after the one
 * that gave the numbers. Each channel lays this out; none picks on its own.
 */
import { hasVerdictWidget, reportWidgets, type ReportBlock, type ReportBundle, type ReportTile } from './types';

export type SeriesBlock = Extract<ReportBlock, { kind: 'series' }>;

export interface ReportDigestSection {
  title: string;
  items: Array<{ text: string; detail: string | null }>;
}

export interface ReportDigest {
  /** The rule-based verdict, or null for a dashboard without one. */
  verdict: string | null;
  /** The AI paragraphs after the verdict, and the note that says a model wrote them. */
  narrative: { paragraphs: string[]; note: string | null };
  tiles: ReportTile[];
  trend: SeriesBlock | null;
  sections: ReportDigestSection[];
}

export const DIGEST_SECTIONS = 2;
export const DIGEST_ITEMS = 6;

/** The first trend of a report. */
export function firstTrendBlock(bundle: ReportBundle): SeriesBlock | null {
  for (const widget of reportWidgets(bundle)) {
    for (const block of widget.blocks) if (block.kind === 'series') return block;
  }
  return null;
}

export function reportDigest(bundle: ReportBundle): ReportDigest {
  const widgets = reportWidgets(bundle);
  const verdictWidget = widgets.find((w) => w.type === 'verdict');
  const paragraphs =
    verdictWidget?.blocks.flatMap((b) => (b.kind === 'text' && !b.tone ? [b.text] : [])).filter(Boolean) ?? [];

  const tilesAt = widgets.findIndex((w) => w.blocks.some((b) => b.kind === 'stats'));
  const stats = tilesAt >= 0 ? widgets[tilesAt]!.blocks.find((b) => b.kind === 'stats') : undefined;

  const lists: ReportDigestSection[] = widgets.flatMap((w) =>
    w.blocks.flatMap((b) =>
      b.kind === 'list' && b.items.length > 0
        ? [
            {
              title: w.title,
              items: b.items.slice(0, DIGEST_ITEMS).map((i) => ({ text: i.text, detail: i.detail ?? null })),
            },
          ]
        : [],
    ),
  );
  const tables: ReportDigestSection[] = widgets
    .filter((_, i) => i > tilesAt)
    .flatMap((w) =>
      w.blocks.flatMap((b) =>
        b.kind === 'table' && b.rows.length > 0
          ? [
              {
                title: w.title,
                items: b.rows.slice(0, DIGEST_ITEMS).map((row) => {
                  const [first, ...rest] = b.columns.map((c) => row.cells[c.key]).filter((v): v is string => !!v);
                  return { text: first ?? '', detail: rest.length > 0 ? rest.join(' · ') : null };
                }),
              },
            ]
          : [],
      ),
    );

  return {
    verdict: hasVerdictWidget(bundle) ? bundle.verdict.sentence : null,
    narrative: { paragraphs, note: paragraphs.length > 0 ? (verdictWidget?.notes.at(-1) ?? null) : null },
    tiles: stats && stats.kind === 'stats' ? stats.tiles : [],
    trend: firstTrendBlock(bundle),
    sections: (lists.length > 0 ? lists : tables).slice(0, DIGEST_SECTIONS),
  };
}
