/**
 * Widget id → the component that draws it. Keyed by the registry union, so
 * registering a widget without wiring its component (or vice versa) is a
 * compile error, as the handler map and the document map are.
 */
import type { Component } from 'vue';
import type { AnalyticsWidgetId } from '#shared/analytics/registry';
import {
  AnalyticsStatsRow,
  AnalyticsVerdict,
  AnalyticsProgress,
  AnalyticsHandbacks,
  MetricTrendChart,
  InsightsFeed,
  PortfolioScorecard,
  PassRateHeatmap,
  WastedTimeChart,
  GlobalFlakyLeaderboard,
  ClusterLandscape,
  RegressionVelocityChart,
  BrowserMatrix,
  SlowEndpointsTable,
  ScenarioGapsSummary,
  NewScenarioGaps,
  AnalyticsItemList,
  AnalyticsEventList,
  AnalyticsNoteCard,
  SuiteGrowthChart,
  CoverageTrendChart,
  FlakyDebtChart,
  TimeToFixChart,
  OwnershipTable,
  EnvironmentComparison,
  MoversList,
} from '#components';

export const WIDGET_COMPONENTS: Record<AnalyticsWidgetId, Component> = {
  stats: AnalyticsStatsRow,
  verdict: AnalyticsVerdict,
  metric: MetricTrendChart,
  progress: AnalyticsProgress,
  handbacks: AnalyticsHandbacks,
  insights: InsightsFeed,
  portfolio: PortfolioScorecard,
  'pass-rate-heatmap': PassRateHeatmap,
  'wasted-time': WastedTimeChart,
  'flaky-leaderboard': GlobalFlakyLeaderboard,
  'cluster-landscape': ClusterLandscape,
  'regression-velocity': RegressionVelocityChart,
  'browser-matrix': BrowserMatrix,
  'slow-endpoints': SlowEndpointsTable,
  'suite-growth': SuiteGrowthChart,
  'coverage-trend': CoverageTrendChart,
  'flaky-debt': FlakyDebtChart,
  'time-to-fix': TimeToFixChart,
  ownership: OwnershipTable,
  'environment-comparison': EnvironmentComparison,
  movers: MoversList,
  'scenario-gaps': ScenarioGapsSummary,
  'new-gaps': NewScenarioGaps,
  list: AnalyticsItemList,
  markers: AnalyticsEventList,
  text: AnalyticsNoteCard,
};

/** The widgets that take their options and title from the dashboard; the others carry their own title. */
export const CONFIGURABLE_WIDGETS = new Set<AnalyticsWidgetId>([
  'stats',
  'verdict',
  'metric',
  'progress',
  'list',
  'markers',
  'text',
  'suite-growth',
  'coverage-trend',
  'flaky-debt',
  'time-to-fix',
  'ownership',
  'environment-comparison',
  'movers',
]);
