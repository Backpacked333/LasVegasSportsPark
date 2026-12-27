// Types for scripts/watch.mjs (the health watch), for its tests.
export interface Problem {
  id: string;
  urgent: boolean;
  what: string;
  first: string;
  waitSeconds?: number;
  /** What to say when it is over (default: `what`). */
  over?: string;
}
export interface AlertUpdate {
  started: Problem[];
  lasting: Problem[];
  over: Problem[];
}
export interface WatchSettings {
  url: string;
  appUrl: string;
  name: string;
  metricsUrl: string;
  metricsToken: string;
  everySeconds: number;
  webhookUrl: string;
  webhookFormat: 'text' | 'content' | 'plain';
  mail: { smtpUrl: string; from: string; to: string } | null;
}
export declare const PROBLEMS: Record<
  string,
  { urgent: boolean; first: string; waitSeconds?: number; over?: string }
>;
export declare function reasonProblem(reason: string): Problem;
export declare function readinessProblems(status: number, body: unknown): Problem[];
export declare function metricsProblems(text: string): Problem[];
export declare class FailureReports {
  constructor(options?: { windowMs?: number; atLeast?: number });
  problems(text: string, now: number): Problem[];
}
export declare function look(
  settings: WatchSettings,
  now?: number,
  reports?: FailureReports | null,
): Promise<Problem[]>;
export declare class AlertBook {
  constructor(options?: { confirm?: number; repeatMs?: number; quietRepeatMs?: number });
  update(found: Problem[], now: number): AlertUpdate;
  stillOpen(update: AlertUpdate): string[];
  told(update: AlertUpdate, now: number): void;
}
export declare function composeMessage(
  name: string,
  update: Partial<AlertUpdate>,
  stillOpen?: string[],
): { title: string; text: string };
export declare function sendMail(
  mail: { smtpUrl: string; from: string; to: string },
  message: { title: string; text: string },
  now?: Date,
): Promise<void>;
export declare function readSettings(env: Record<string, string | undefined>): WatchSettings;
export declare function deliver(
  settings: WatchSettings,
  message: { title: string; text: string },
  wait?: (ms: number) => Promise<unknown>,
): Promise<boolean>;
