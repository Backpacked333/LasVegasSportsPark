import type { Principal } from '@sportspark/contracts';
import { UnitOfWork } from '../../kernel';
import { MessageThreadsService } from '../../modules/communications';
import {
  CompetitionsService,
  FixturesService,
  RosterService,
  SeasonsService,
  TeamEntriesService,
} from '../../modules/competition';
import { ALL_PERMISSIONS, RelationshipsService } from '../../modules/identity';
import { optional, requirePrincipal, service, settle, type DemoContext } from './context';
import { HOME_TEAM, YOUTH_LEAGUE, YOUTH_SEASON } from './parent-core';
import { seedAdults, type DemoStaff } from './people';
import { CREW_DEMO } from './staff-crew';

/**
 * Messages between families and coaches (SPK-COMMS-010, **Proposed**, PA-12), with invented words
 * and synthetic people only (ADR-007), written through the communications module's own service as
 * the people themselves:
 *
 * - the parent app's family and its coach: Dana writes to the coach of Maya's team about today's
 *   game (the conversation starts with the game), the coach answers, and Dana has read it;
 * - the same team's thread: the coach's post to everyone with the game as its event card, which
 *   Maya's family can answer "Going" on (Maya has no answer yet);
 * - the staff app's coach (the coach workspace's Messages): a parent of one of the coach's players
 *   has written about the next game and waits for an answer (unread), and the team's thread holds
 *   the coach's post with the next game attached.
 *
 * Every part is optional and found again on a later run (a conversation that already has messages
 * is left as it is).
 */
export const COACH_MESSAGES_DEMO = {
  familyQuestion:
    'Hi coach, Maya has a dentist appointment before the game. Is it fine if she arrives ten minutes before kickoff?',
  coachAnswer: 'That works, she can warm up with the second group. See you at the field.',
  familyThanks: 'Thank you!',
  teamPost: 'Game day! Please answer Going so I can set the lineup, and bring a full water bottle.',
  hawksParent: { key: 'hawks-parent', givenName: 'Priya', familyName: 'Sample-Hawk' },
  hawksQuestion: 'Hello coach, who brings the snacks this week? We can do it if nobody has.',
  hawksPost: 'Next game is on the calendar. Answer Going in the app so I know who is in.',
} as const;

export async function seedCoachMessages(
  ctx: DemoContext,
  staff: DemoStaff,
  devChildPersonId: string,
): Promise<void> {
  const league = staff.league.principal;
  const threads = service(ctx, MessageThreadsService);
  const entries = service(ctx, TeamEntriesService);
  const fixtures = service(ctx, FixturesService);

  const competition = (await service(ctx, CompetitionsService).list(league, {})).find(
    (c) => c.name === YOUTH_LEAGUE,
  );
  if (!competition) return;
  const season = (
    await service(ctx, SeasonsService).listSeasons(league, { competitionId: competition.id })
  ).find((s) => s.name === YOUTH_SEASON);
  if (!season) return;
  const listed = await entries.list(league, { seasonId: season.id });
  const now = ctx.clock.now().getTime();
  /** The team's game that has not started yet (the earliest), if any. */
  const nextGame = async (teamEntryId: string): Promise<string | null> => {
    const games = (await fixtures.listForSeason(league, season.id, { teamEntryId, limit: 50 }))
      .items;
    const upcoming = games
      .filter(
        (f) => f.status === 'scheduled' && !!f.scheduledStart && Date.parse(f.scheduledStart) > now,
      )
      .sort((a, b) => Date.parse(a.scheduledStart ?? '') - Date.parse(b.scheduledStart ?? ''));
    return upcoming[0]?.id ?? null;
  };
  const about = (fixtureId: string | null) =>
    fixtureId ? { about: { type: 'fixture' as const, id: fixtureId } } : {};
  /** The coach's post to everyone on the team, once. */
  const teamPost = async (coach: Principal, teamEntryId: string, body: string) => {
    const thread = await threads.open(
      coach,
      { kind: 'team', contextType: 'team_entry', contextId: teamEntryId, policyReferences: [] },
      null,
    );
    if (thread.messageCount > 0) return;
    await threads.post(
      coach,
      thread.id,
      { body, ...about(await nextGame(teamEntryId)), policyReferences: [] },
      null,
    );
  };

  // The parent app's family and the coach of Maya's team.
  const foxes = listed.find((e) => e.teamName === HOME_TEAM);
  if (foxes) {
    await optional(ctx, 'the family’s conversation with the coach', async () => {
      const dana = await requirePrincipal(ctx, 'dev-parent');
      const coach = await requirePrincipal(ctx, 'demo-adult-youth-coach-foxes');
      const thread = await threads.open(
        dana,
        {
          kind: 'direct',
          contextType: 'team_entry',
          contextId: foxes.id,
          subjectPersonId: devChildPersonId,
          policyReferences: [],
        },
        null,
      );
      if (thread.messageCount === 0) {
        await threads.post(
          dana,
          thread.id,
          {
            body: COACH_MESSAGES_DEMO.familyQuestion,
            ...about(await nextGame(foxes.id)),
            policyReferences: [],
          },
          null,
        );
        await threads.post(
          coach,
          thread.id,
          { body: COACH_MESSAGES_DEMO.coachAnswer, policyReferences: [] },
          null,
        );
        const thanks = await threads.post(
          dana,
          thread.id,
          { body: COACH_MESSAGES_DEMO.familyThanks, policyReferences: [] },
          null,
        );
        await threads.markRead(
          coach,
          thread.id,
          { throughSeq: thanks.seq, policyReferences: [] },
          null,
        );
      }
      await teamPost(coach, foxes.id, COACH_MESSAGES_DEMO.teamPost);
    });
  }

  // The staff app's coach: a parent of one of the coach's players, and the team's thread.
  const hawks = listed.find((e) => e.teamName === CREW_DEMO.team);
  if (hawks) {
    await optional(ctx, 'the coach workspace’s conversations', async () => {
      const roster = await service(ctx, RosterService).listRoster(league, hawks.id, {
        includeHistory: false,
      });
      const player = roster.members[0]?.personId;
      if (player) {
        const parent = (await seedAdults(ctx, [COACH_MESSAGES_DEMO.hawksParent])).get(
          COACH_MESSAGES_DEMO.hawksParent.key,
        );
        if (!parent) throw new Error('the parent account was not created');
        await service(ctx, UnitOfWork).run(({ trx }) =>
          service(ctx, RelationshipsService).ensureAuthority(trx, ctx.system, ctx.organizationId, {
            actorPersonId: parent.personId,
            subjectPersonId: player,
            kind: 'guardian',
            permissions: ALL_PERMISSIONS,
            source: 'staff',
            correlationId: null,
          }),
        );
        // The authority is read on sign-in: resolve the parent again, as their next request would.
        const guardian = await requirePrincipal(ctx, parent.subject);
        const thread = await threads.open(
          guardian,
          {
            kind: 'direct',
            contextType: 'team_entry',
            contextId: hawks.id,
            subjectPersonId: player,
            policyReferences: [],
          },
          null,
        );
        if (thread.messageCount === 0) {
          await threads.post(
            guardian,
            thread.id,
            {
              body: COACH_MESSAGES_DEMO.hawksQuestion,
              ...about(await nextGame(hawks.id)),
              policyReferences: [],
            },
            null,
          );
        }
      }
      await teamPost(staff.coach.principal, hawks.id, COACH_MESSAGES_DEMO.hawksPost);
    });
  }
  await settle(ctx);
}
