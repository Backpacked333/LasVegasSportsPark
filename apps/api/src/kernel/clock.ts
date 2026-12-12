import { Injectable } from '@nestjs/common';

/** Injectable time source so services and tests never call Date.now() directly. */
export interface Clock {
  now(): Date;
}

@Injectable()
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/**
 * Real time moved by a fixed offset (development only, `SPORTSPARK_DEMO_TIME_SHIFT_MS`; config
 * refuses it in production): `now()` is the real time plus `offsetMs`, so time keeps moving.
 */
export class OffsetClock implements Clock {
  constructor(
    readonly offsetMs: number,
    private readonly real: () => number = Date.now,
  ) {}

  now(): Date {
    return new Date(this.real() + this.offsetMs);
  }
}

/** The clock the kernel injects: real time, moved only when a demo asks for it. */
export function clockFor(config: { SPORTSPARK_DEMO_TIME_SHIFT_MS?: number | undefined }): Clock {
  const shift = config.SPORTSPARK_DEMO_TIME_SHIFT_MS;
  return shift === undefined || shift === 0 ? new SystemClock() : new OffsetClock(shift);
}

/** Test clock: fixed instant that tests advance explicitly. */
export class FixedClock implements Clock {
  private current: Date;

  constructor(start: Date | string) {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(instant: Date | string): void {
    this.current = new Date(instant);
  }

  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
