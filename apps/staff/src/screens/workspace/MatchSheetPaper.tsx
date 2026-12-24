/**
 * The match sheet on paper (SPK-UX-007, SPK-STAFF-002, §4.14): both rosters with shirt numbers, a
 * box for who is here, and a line for each captain and the referee to sign. The same limited sheet
 * as on the screen: names and numbers, never a birth date, a contact or why a player is out.
 */
import type { Schema } from '@sportspark/api-client';
import { formatInstant } from '../../features/operations/format';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { PaperOnly, printPaper } from '../../ui/Paper';

type MatchSheet = Schema<'MatchSheet'>;

export function PrintMatchSheet({
  sheet,
  timezone = sheet.venue?.timezone,
}: {
  sheet: MatchSheet;
  timezone?: string | null;
}) {
  const { services } = useApp();
  if (sheet.sides.every((side) => side.players.length === 0)) return null;
  const teams = sheet.sides.map((side) => side.teamName).join(' v ');
  return (
    <>
      <div className="ops-actions">
        <Button variant="secondary" onClick={printPaper}>
          <Icon name="print" size={18} />
          Print the match sheet
        </Button>
      </div>
      <PaperOnly>
        <section className="paper-sheet" aria-label={`Match sheet for paper: ${teams}`}>
          <h3>{teams}</h3>
          <p>
            {sheet.scheduledStart ? `${formatInstant(sheet.scheduledStart, timezone)} · ` : ''}
            Printed {formatInstant(services.now().toISOString(), timezone)}
          </p>
          {sheet.sides.map((side) => (
            <div key={side.entryId}>
              <h4>{side.teamName}</h4>
              <table>
                <thead>
                  <tr>
                    <th scope="col">No.</th>
                    <th scope="col">Player</th>
                    <th scope="col">Here</th>
                    <th scope="col">Goals, cards</th>
                  </tr>
                </thead>
                <tbody>
                  {side.players.map((p, index) => (
                    <tr key={p.personId ?? `${side.entryId}-${index}`}>
                      <td>{p.jerseyNumber ?? ''}</td>
                      <th scope="row">
                        {p.displayName}
                        {p.roles.includes('captain') ? ' (captain)' : ''}
                        {p.mayPlay === false ? ' (may not play today)' : ''}
                      </th>
                      <td className="paper-blank">{p.attendance === 'present' ? 'Yes' : ''}</td>
                      <td className="paper-blank" />
                    </tr>
                  ))}
                </tbody>
              </table>
              <p>Signed for {side.teamName}: ______________________________</p>
            </div>
          ))}
          <p>Score: ________ : ________ &nbsp; Referee: ______________________________</p>
          <p className="paper-foot">Enter the result in the app, then hand this sheet in.</p>
        </section>
      </PaperOnly>
    </>
  );
}
