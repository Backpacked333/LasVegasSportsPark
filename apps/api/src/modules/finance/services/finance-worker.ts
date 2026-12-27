import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../../kernel';
import { InstallmentsService } from './installments.service';
import { PaymentMethodsService } from './payment-methods.service';
import { PaymentsService } from './payments.service';
import { RefundsService } from './refunds.service';

export interface FinanceWorkerSummary {
  refundsExecuted: number;
  refundsReconciled: number;
  /** Abandoned payment challenges canceled at the provider (SPK-PAY-007, DEC-019 pending). */
  paymentsCanceled: number;
  paymentsReconciled: number;
  installmentsCollected: number;
  /** SPK-PAY-011: fees the processor named after the payment was recorded. */
  feesRecorded: number;
  /** SPK-PAY-017: set-ups of saved methods settled, and removals confirmed by the vault. */
  paymentMethodsSettled: number;
}

/**
 * The provider-facing half of finance's durable work (§4.11 step 10, §4.12). Outbox handlers run
 * inside a transaction and therefore never call the provider; this worker does, OUTSIDE any
 * transaction: it executes requested refunds (customer and compensation), cancels abandoned payment
 * challenges and closes card pages whose place is gone, reconciles payment and refund attempts whose
 * outcome is still unknown or stale, asks for fees the processor had not named yet, and collects due
 * installments; it also settles saved-method set-ups that got no answer and removals
 * the vault did not confirm (SPK-PAY-017). Every step is idempotent (provider idempotency keys, state-machine
 * guards), so several workers and restarts never double-charge or double-refund. Tests drive
 * `runOnce()`.
 */
@Injectable()
export class FinanceWorker {
  private readonly logger = new Logger(FinanceWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** The pass in flight, so `stop` can wait for it (R3-OPERATIONS-10). */
  private inFlight: Promise<void> | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly refunds: RefundsService,
    private readonly payments: PaymentsService,
    private readonly installments: InstallmentsService,
    private readonly paymentMethods: PaymentMethodsService,
  ) {}

  async runOnce(): Promise<FinanceWorkerSummary> {
    const refunds = await this.refunds.runPending();
    const paymentsCanceled = await this.payments.cancelAbandoned();
    const paymentsReconciled = await this.payments.reconcileStale();
    const feesRecorded = await this.payments.recordMissingFees();
    // Before collection: a set-up confirmed now can be charged by an installment due now.
    const methods = await this.paymentMethods.sweep();
    const installmentsCollected = await this.installments.collectDue();
    return {
      refundsExecuted: refunds.executed,
      refundsReconciled: refunds.reconciled,
      paymentsCanceled,
      paymentsReconciled,
      feesRecorded,
      installmentsCollected,
      paymentMethodsSettled: methods.settled + methods.removedAtProvider,
    };
  }

  start(): void {
    if (this.timer) return;
    const tick = () => {
      if (this.running) return;
      this.running = true;
      this.inFlight = (async () => {
        try {
          await this.runOnce();
        } catch (error) {
          this.logger.error(`finance worker pass failed: ${String(error)}`);
        } finally {
          this.running = false;
          this.inFlight = null;
        }
      })();
    };
    this.timer = setInterval(tick, Math.max(this.config.OUTBOX_POLL_INTERVAL_MS, 1000) * 5);
  }

  /**
   * R3-OPERATIONS-10 (§4.12, §5.8): starts no further pass and resolves once the pass in flight
   * has recorded its outcomes, so a provider call is not cut off by the process exit. The kernel
   * awaits it, bounded by WORKER_SHUTDOWN_TIMEOUT_MS.
   */
  stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this.inFlight ?? Promise.resolve();
  }
}
