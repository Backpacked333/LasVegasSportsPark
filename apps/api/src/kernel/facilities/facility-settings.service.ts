import { Injectable } from '@nestjs/common';
import {
  errors,
  type AdminFacilitySettings,
  type Principal,
  type UpdateFacilityInput,
} from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { AuditWriter } from '../audit/audit.writer';
import { AuthorizationService } from '../authorization/authorization.service';
import { CoreActions } from '../authorization/core-actions';
import { UnitOfWork } from '../database/unit-of-work';

/** Street address lines as stored: keys that sort in reading order, which jsonb keeps. */
export function addressOf(lines: readonly string[]): Record<string, string> | null {
  if (lines.length === 0) return null;
  return Object.fromEntries(lines.map((line, index) => [`line${index + 1}`, line]));
}

/**
 * §4.3, §4.9: corrects a facility's name and street address, which customers read (the directions
 * link searches for them). Only a system administrator may (`core.manage_facility`); the change
 * takes the facility's expected revision and a reason and is audited with both values. The time
 * zone is not changeable here: every stored time was placed in it (SPK-SCHED-008); the first-run
 * command may still correct it while nothing is scheduled.
 */
@Injectable()
export class FacilitySettingsService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
  ) {}

  async update(
    principal: Principal,
    id: string,
    input: UpdateFacilityInput,
    correlationId: string | null,
  ): Promise<AdminFacilitySettings> {
    if (principal.kind === 'anonymous' || !principal.organizationId) {
      throw errors.authenticationRequired();
    }
    const organizationId = principal.organizationId;
    return this.uow.run(async ({ trx }) => {
      await this.authorization.require(principal, CoreActions.manageFacility, {
        type: 'facility',
        id,
        organizationId,
        facilityId: id,
      });
      const current = await trx
        .selectFrom('facilities')
        .select(['id', 'slug', 'name', 'timezone', 'status', 'address', 'revision', 'settings'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      // §4.10: another organization's facility is simply not found.
      if (!current) throw errors.notFound('facility', id);
      if (input.expectedRevision !== current.revision) {
        throw errors.staleRevision(input.expectedRevision, current.revision);
      }
      const name = input.name ?? current.name;
      const address =
        input.addressLines === undefined ? current.address : addressOf(input.addressLines);
      const unchanged =
        name === current.name && JSON.stringify(address) === JSON.stringify(current.address);
      const revision = unchanged ? current.revision : current.revision + 1;
      if (!unchanged) {
        await trx
          .updateTable('facilities')
          .set({ name, address: address ? json(address) : null, revision })
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .where('revision', '=', current.revision)
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: CoreActions.manageFacility.id,
          targetType: 'facility',
          targetId: id,
          beforeRevision: current.revision,
          afterRevision: revision,
          reason: input.reason,
          correlationId,
          details: {
            before: { name: current.name, address: current.address },
            after: { name, address },
          },
        });
      }
      return {
        ...current,
        name,
        address: address ?? null,
        revision,
        settings: (current.settings ?? {}) as Record<string, unknown>,
      };
    });
  }
}
