import { describe, expect, it } from 'vitest';
import { RUN_PAGE_ISSUE_QUERY, runPageIssueUrl } from '../app/utils/run-view';

describe('Create issue on a run’s page', () => {
  it('opens the page with its query, keeping what the address held', () => {
    expect(runPageIssueUrl('https://piwi.acme.com/test-runs/412')).toBe(
      'https://piwi.acme.com/test-runs/412?issue=new',
    );
    expect(runPageIssueUrl('https://piwi.acme.com/team/test-runs/412?tab=tests#top')).toBe(
      'https://piwi.acme.com/team/test-runs/412?tab=tests&issue=new#top',
    );
    expect(
      new URL(runPageIssueUrl('http://localhost:7494/test-runs/9?issue=old')!).searchParams.getAll('issue'),
    ).toEqual([RUN_PAGE_ISSUE_QUERY.issue]);
  });

  it('names no page for an address that is not one', () => {
    expect(runPageIssueUrl('not an address')).toBeNull();
  });
});
