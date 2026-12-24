import { Inject, Injectable } from '@nestjs/common';
import type { DomainEvent, EventPayload } from '@sportspark/contracts';
import { OperationalExceptions, type Trx } from '../../../kernel';
import {
  TEAM_ENTRY_QUERY_PORT,
  type CompetitionEvents,
  type TeamEntryQueryPort,
} from '../../competition';
import { amount } from './notice-words';

type StatusChanged = EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>;

/**
 * SPK-PAY-004, SPK-UX-006: a team that leaves the season keeps its fee as it was. Nothing is
 * refunded or canceled by itself (what a team gets back is a person's decision, DEC-009), so
 * finance is asked: one exception per fee of the team that was paid, wholly or in part, or is still
 * open. Without it the money of a withdrawn team is known only to whoever withdrew it.
 */
@Injectable()
export class WithdrawnTeamMoney {
  constructor(
    private readonly exceptions: OperationalExceptions,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teams: TeamEntryQueryPort,
  ) {}

  /** competition.team_entry_status_changed → the finance queue, when the team is out. */
  async teamLeft(trx: Trx, event: DomainEvent<StatusChanged>): Promise<void> {
    const { teamEntryId, seasonId, status } = event.payload;
    if (status !== 'withdrawn' && status !== 'rejected') return;
    const organizationId = event.organizationId;
    const fees = await trx
      .selectFrom('obligations')
      .select(['id', 'description', 'status', 'amount_minor', 'allocated_minor', 'currency'])
      .where('organization_id', '=', organizationId)
      .where('debtor_team_entry_id', '=', teamEntryId)
      .where('status', 'in', ['open', 'settled'])
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    if (fees.length === 0) return;
    const entry = await this.teams.findTeamEntry(organizationId, teamEntryId, trx);
    const season = await this.teams.findSeason(organizationId, seasonId, trx);
    const team = entry?.teamName ?? 'A team';
    const left = status === 'withdrawn' ? 'was withdrawn from' : 'was not accepted for';
    const league = season ? `${season.competitionName}, ${season.name}` : 'the league';
    for (const fee of fees) {
      const paidMinor = Number(fee.allocated_minor);
      const openMinor = fee.status === 'open' ? Number(fee.amount_minor) - paidMinor : 0;
      const decide = [
        ...(paidMinor > 0
          ? [`${amount(paidMinor, fee.currency)} was paid: decide what is returned`]
          : []),
        ...(openMinor > 0
          ? [`${amount(openMinor, fee.currency)} is still asked for: collect or cancel it`]
          : []),
      ];
      await this.exceptions.raise(trx, {
        organizationId,
        category: 'finance.withdrawn_team_money',
        severity: 'warning',
        title: `${team} ${left} ${league}. ${decide.join('; ')}`,
        affectedType: 'obligation',
        affectedId: fee.id,
        ownerQueue: 'finance_operator',
        dedupeKey: `withdrawn-team:${fee.id}`,
        details: { teamEntryId, paidMinor, openMinor, currency: fee.currency },
      });
    }
  }
}
