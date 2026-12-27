import { Injectable } from '@nestjs/common';

/** One number of a gauge. Labels are fixed words of the module, never a person, address or id. */
export interface GaugeSample {
  labels?: Readonly<Record<string, string>>;
  value: number;
}

export interface ModuleGauge {
  /** `sportspark_<what>`, unique in this build. */
  name: string;
  help: string;
  /** Reads the module's own tables, for all organizations together: counts and ages only. */
  read(): Promise<readonly GaugeSample[]>;
}

/**
 * Signals a module counts from its own tables for `GET /v1/metrics` (§4.2, §5.11): the kernel does
 * not read them. A module registers its gauges in `onModuleInit`; the health watch
 * (`scripts/watch.mjs`) turns them into an alert.
 */
@Injectable()
export class ModuleGauges {
  private readonly gauges = new Map<string, ModuleGauge>();

  register(gauge: ModuleGauge): void {
    if (!/^sportspark_[a-z_]+$/.test(gauge.name)) {
      throw new Error(`gauge ${gauge.name} must be named sportspark_<what>`);
    }
    if (this.gauges.has(gauge.name)) throw new Error(`gauge ${gauge.name} already registered`);
    this.gauges.set(gauge.name, gauge);
  }

  /** Prometheus text; empty when no module registered any. */
  async toPrometheusText(): Promise<string> {
    const parts = await Promise.all(
      [...this.gauges.values()].map(async ({ name, help, read }) => {
        const samples = (await read()).map(({ labels, value }) => {
          const list = Object.entries(labels ?? {}).map(([key, word]) => `${key}="${word}"`);
          return `${name}${list.length > 0 ? `{${list.join(',')}}` : ''} ${value}`;
        });
        return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...samples, ''].join('\n');
      }),
    );
    return parts.join('');
  }
}
