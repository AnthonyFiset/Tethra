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
    paste?: string;
    asks?: boolean;
    resize?: [number, number];
    reattach?: boolean;
    asked?: boolean;
    flood?: number;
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

declare module "*/scripts/lib/app-driver.mjs" {
  export interface Answer {
    ok: boolean;
    value: string;
  }
  export function proof(token: string, ...parts: unknown[]): string;
  export function startDriver(options: {
    port: number;
    token: string;
    origin: string;
    answerTime?: number;
  }): Promise<{
    port: number;
    connected(): boolean;
    run(js: string): Promise<Answer>;
    close(): Promise<void>;
  }>;
  export function callApp(options: { port: number; token: string; name: string; js?: string }): Promise<Answer>;
}

declare module "*/scripts/glyph-rig/png.mjs" {
  export interface Picture {
    width: number;
    height: number;
    channels: number;
    data: Uint8Array;
  }
  export function readPng(bytes: Buffer): Picture;
}

declare module "*/scripts/glyph-rig/measure.mjs" {
  export interface Picture {
    width: number;
    height: number;
    channels: number;
    data: Uint8Array;
  }
  export interface Report {
    dpr: number;
    ink: [number, number];
    family: string;
    shots: Record<string, unknown>;
  }
  export interface Measured {
    shot: string;
    what: string;
    value: unknown;
    limit: string;
    ok: boolean;
  }
  type Measure = (report: Report, pictures: Record<string, Picture>) => Measured[];
  export function measureJoins(report: Report, pictures: Record<string, Picture>, lines: string[]): Measured[];
  export const measureCaps: Measure;
  export const measureColumns: Measure;
  export const measureBoxes: Measure;
  export function measureDirections(report: Report): Measured[];
  export function measureColours(report: Report): Measured[];
}
