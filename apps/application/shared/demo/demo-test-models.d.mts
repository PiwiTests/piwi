import type { DemoStepTitle } from './failure-stories.mjs';

/** Each project's origins, by the environment its runs report. */
export declare const PROJECT_ORIGINS: Record<
  number,
  Record<'production' | 'staging' | 'integration' | 'development', string[]>
>;
export declare function projectOrigin(projectId: number, environment: string, index?: number): string | null;

/** A request a test model makes. */
export interface TestModelRequest {
  method: string;
  url: string;
  status: number;
  duration: number;
  resourceType: string | null;
  contentType: string | null;
  /** The index of the step that makes it. */
  step: number;
}

export declare function testModelSteps(projectId: number, title: string, origin: string): DemoStepTitle[] | null;
export declare function testModelDurationFactor(projectId: number, title: string): number;
export declare const PROJECT_AVERAGE_TEST_MS: Record<number, number>;
export declare function testModelUsualMs(projectId: number, title: string): number;
export declare const CHECKOUT_FLAKY_ERROR: string;
export declare const EXPIRED_CARD_TEST: string;
export declare function checkoutSkipAnnotations(
  title: string,
  environment: string,
  newest: number,
): Array<{ type: string; description?: string }> | null;
export declare function testModelStepIndex(projectId: number, title: string, location: string | undefined): number;
export declare function testModelPages(projectId: number, title: string, stop?: number): string[] | null;
export declare function testModelPageVisits(
  projectId: number,
  title: string,
): Array<{ path: string; step: number; navigation: boolean }> | null;
export declare function testModelRequests(
  projectId: number,
  title: string,
  origin: string,
  stop?: number,
): TestModelRequest[] | null;

/** The clip recorded for a test, by project and title. */
export declare const TEST_CLIPS: Record<number, Record<string, string>>;
