// Types for scripts/demo-time.mjs (the demo clock helpers), for its tests.
export declare const DEMO_TIME_ZONE: string;
export declare function readAtArgument(argv: readonly string[]): string | null;
export declare function parseTimeOfDay(text: string): { hour: number; minute: number };
export declare function demoTimeShift(at: string, now: Date, timeZone?: string): number;
export declare function formatDemoTime(instant: Date, timeZone?: string): string;
