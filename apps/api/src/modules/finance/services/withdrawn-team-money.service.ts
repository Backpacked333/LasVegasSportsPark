import { Inject, Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import { OperationalExceptions, type Trx } from '../../../kernel';
import {
  TEAM_ENTRY_QUERY_PORT,
  type CompetitionEvents,
  type TeamEntryQueryPort,
} from '../../competition';
import type { FinanceEvents } from '../finance.events';
import { amount } from './notice-words';

type StatusChanged = EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>;
type FeeCanceled = EventPayload<typeof FinanceEvents.obligationCanceled>;

const CATEGORY = 'finance.withdrawn_team_money';

interface TeamFee {
  id: string;
  currency: string;
  paidMinor: number;
  openMinor: number;
}

/**
 * SPK-PAY-004, SPK-UX-006: a team that leaves the season keeps its fee as it was. Nothing is
 * refunded or canceled by itself (what a team gets back is a person's decision, DEC-009), so
 * finance is asked: one exception per fee of the team that was paid, wholly or in part, or is still
 * open. Without it the money of a withdrawn team is known only to whoever withdrew it. When the open
 * part is canceled, the exception no longer asks to collect it: it ends, or asks only what is
 * returned of what was paid.
 */
@Injectable()
export class WithdrawnTeamMoney {
  constructor(
    private readonly exceptions: OperationalExceptions,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teams: TeamEntryQueryPort,
  ) {}

  /** competition.team_entry_status_changed → the finance queue, when the team is out. */
  async teamLeft(trx: Trx, event: DomainEvent<StatusChanged>): Promise<void> {
    const { teamEntryId, status } = event.payload;
    if (status !== 'withdrawn' && status !== 'rejected') return;
    const fees = await trx
      .selectFrom('obligations')
      .select(['id', 'status', 'amount_minor', 'allocated_minor', 'currency'])
      .where('organization_id', '=', event.organizationId)
      .where('debtor_team_entry_id', '=', teamEntryId)
      // Of a fee that was canceled or written off, what was paid is still held.
      .where((eb) => eb.or([eb('status', '=', 'open'), eb('allocated_minor', '>', 0)]))
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    for (const fee of fees) {
      const paidMinor = Number(fee.allocated_minor);
      await this.ask(trx, event.organizationId, teamEntryId, {
        id: fee.id,
        currency: fee.currency,
        paidMinor,
        openMinor: fee.status === 'open' ? Number(fee.amount_minor) - paidMinor : 0,
      });
    }
  }

  /** finance.obligation_canceled → nothing of the fee is asked for any more. */
  async feeCanceled(trx: Trx, event: DomainEvent<FeeCanceled>): Promise<void> {
    const { organizationId } = event;
    const { obligationId, debtorId, paidMinor, currency } = event.payload;
    const asked = (
      await this.exceptions.list(
        organizationId,
        {
          statuses: ['open', 'acknowledged'],
          category: CATEGORY,
          affectedType: 'obligation',
          affectedId: obligationId,
          limit: 1,
        },
        trx,
      )
    ).items[0];
    if (!asked || (asked.details as { openMinor?: number }).openMinor === 0) return;
    await this.exceptions.transition(
      trx,
      systemPrincipal(organizationId, 'finance.withdrawn_team_money'),
      asked.id,
      'resolved',
      {
        reason: 'The open part of the fee was canceled.',
        resolution: { obligationId, paidMinor },
      },
    );
    if (paidMinor > 0) {
      await this.ask(trx, organizationId, debtorId, {
        id: obligationId,
        currency,
        paidMinor,
        openMinor: 0,
      });
    }
  }

  private async ask(
    trx: Trx,
    organizationId: string,
    teamEntryId: string,
    { id, currency, paidMinor, openMinor }: TeamFee,
  ): Promise<void> {
    const entry = await this.teams.findTeamEntry(organizationId, teamEntryId, trx);
    const season = entry && (await this.teams.findSeason(organizationId, entry.seasonId, trx));
    const team = entry?.teamName ?? 'A team';
    const left = entry?.status === 'rejected' ? 'was not accepted for' : 'was withdrawn from';
    const league = season ? `${season.competitionName}, ${season.name}` : 'the league';
    const decide = [
      ...(paidMinor > 0
        ? [`${amount(paidMinor, currency)} was paid: decide what is returned`]
        : []),
      ...(openMinor > 0
        ? [`${amount(openMinor, currency)} is still asked for: collect or cancel it`]
        : []),
    ];
    await this.exceptions.raise(trx, {
      organizationId,
      category: CATEGORY,
      severity: 'warning',
      title: `${team} ${left} ${league}. ${decide.join('; ')}`,
      affectedType: 'obligation',
      affectedId: id,
      ownerQueue: 'finance_operator',
      dedupeKey: `withdrawn-team:${id}`,
      details: { teamEntryId, paidMinor, openMinor, currency },
    });
  }
}
