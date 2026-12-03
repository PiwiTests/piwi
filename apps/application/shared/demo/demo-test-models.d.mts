import type { DemoStepTitle } from './failure-stories.mjs';

/** Each project's origins, by the environment its runs report. */
export declare const PROJECT_ORIGINS: Record<
  number,
  Record<'production' | 'staging' | 'integration' | 'development', string[]>
>;
export declare function projectOrigin(projectId: number, environment: string, index?: number): string | null;
export declare const THIRD_PARTY_HOSTS: string[];

/** A request a test model makes. */
export interface TestModelRequest {
  method: string;
  url: string;
  status: number;
  duration: number;
  resourceType: string | null;
  contentType?: string;
}

export declare function testModelSteps(projectId: number, title: string, origin: string): DemoStepTitle[] | null;
export declare function testModelDurationFactor(projectId: number, title: string): number;
export declare function testModelPages(projectId: number, title: string): string[] | null;
export declare function testModelRequests(projectId: number, title: string, origin: string): TestModelRequest[] | null;
export declare function modeledTests(projectId: number): string[];

/** The clip recorded for a test, by project and title. */
export declare const TEST_CLIPS: Record<number, Record<string, string>>;
