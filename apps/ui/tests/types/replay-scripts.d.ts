// The replay harness is plain JavaScript under scripts/replay, so that
// `node scripts/replay.mjs` runs without a build. These are the parts of it
// that tests import, with the types the tests rely on.

declare module "*/scripts/replay/checks.mjs" {
  export const CHECK_NAMES: string[];
  export function judge(
    scenario: unknown,
    report: unknown,
  ): { verdict: "PASS" | "FAIL" | "KNOWN" | "ERROR"; starved?: boolean; reasons: string[] };
}

declare module "*/scripts/replay/scrub.mjs" {
  export interface Leak {
    rule: string;
    why: string;
    at: number;
    found: string;
    view?: string;
  }
  export interface Identity {
    roots?: string[];
    privateDirs?: string[];
    home?: string;
    login?: string;
    fullName?: string;
    hosts?: string[];
  }
  export interface Replacement {
    what: string;
    from: string;
    to: string;
  }
  export function machineIdentity(platform?: string, ask?: (program: string, args: string[]) => string): Identity;
  export function findLeaksInStream(
    buffer: Buffer,
    options?: { markKey?: string | null; identity?: Identity | null },
  ): Leak[];
  export function replacementsFor(identity: Identity): Replacement[];
  export function scrubBytes(buffer: Buffer, replacements: Replacement[], counts?: Record<string, number>): Buffer;
}

declare module "*/scripts/replay/scenario.mjs" {
  export interface RecipeStep {
    label: string;
    key: { key: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean } | null;
    sent: string;
    local?: boolean;
    wait: { until?: string };
    box: string | null;
    snap: string | null;
  }
  export const PROMPT_READY: string;
  export const TEST_MARK_KEY: string;
  export function expandRecipe(recipe: unknown[]): RecipeStep[];
  export function placeBlocks(commands: string[], blocks: string[]): number[] | null;
  export function recordedDigest(steps: { sent?: string; out?: string }[]): string;
}
