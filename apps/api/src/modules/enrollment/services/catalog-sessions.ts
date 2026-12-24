import { Injectable } from '@nestjs/common';
import { errors, type OfferingSession } from '@sportspark/contracts';
import { currentTransaction } from '../../../kernel';
import { SessionsService } from '../../catalog';
import { enrollmentSystem } from '../enrollment.shared';

/**
 * Reads catalog sessions through the catalog module's exported service (§4.2: enrollment never
 * queries catalog tables). The catalog service reads through the root database, so this reader
 * must run before or after a command's transaction, never inside it: under PGlite a root read
 * inside an open transaction waits for the only connection. The guard below turns that mistake
 * into an immediate error instead of a timeout.
 */
@Injectable()
export class CatalogSessions {
  constructor(private readonly sessions: SessionsService) {}

  async list(organizationId: string, offeringId: string): Promise<OfferingSession[]> {
    if (currentTransaction()) {
      throw errors.internal('catalog sessions must be read outside the command transaction');
    }
    // Enrollment has already authorized its own command; the catalog read is organization-scoped.
    return this.sessions.list(
      enrollmentSystem(organizationId, 'enrollment.catalog_read'),
      offeringId,
    );
  }

  /**
   * Scheduled sessions of the offering that overlap the window (SPK-YOUTH-007, §5.9). The catalog
   * reads them through the span index instead of every session the offering has ever had.
   */
  async overlapping(
    organizationId: string,
    offeringId: string,
    window: { from: Date; to: Date },
  ): Promise<OfferingSession[]> {
    if (currentTransaction()) {
      throw errors.internal('catalog sessions must be read outside the command transaction');
    }
    const { overlapping } = await this.sessions.scheduledActivity(
      enrollmentSystem(organizationId, 'enrollment.catalog_read'),
      offeringId,
      window,
    );
    return overlapping;
  }

  /** Canceled sessions of the offering that overlap the window, so a calendar can say so. */
  async canceledOverlapping(
    organizationId: string,
    offeringId: string,
    window: { from: Date; to: Date },
  ): Promise<OfferingSession[]> {
    if (currentTransaction()) {
      throw errors.internal('catalog sessions must be read outside the command transaction');
    }
    return this.sessions.canceledOverlapping(
      enrollmentSystem(organizationId, 'enrollment.catalog_read'),
      offeringId,
      window,
    );
  }

  /** The named session of the offering; NOT_FOUND when it does not belong to that offering. */
  async get(
    organizationId: string,
    offeringId: string,
    sessionId: string,
  ): Promise<OfferingSession> {
    if (currentTransaction()) {
      throw errors.internal('catalog sessions must be read outside the command transaction');
    }
    const found = await this.sessions.sessionForActivity(
      enrollmentSystem(organizationId, 'enrollment.catalog_read'),
      offeringId,
      sessionId,
    );
    if (!found) throw errors.notFound('offering_session', sessionId);
    return found.session;
  }

  /** The named sessions, keyed by id. A pair whose session is not that offering's is omitted. */
  async many(
    organizationId: string,
    pairs: ReadonlyArray<{ offeringId: string; sessionId: string | null }>,
  ): Promise<Map<string, OfferingSession>> {
    if (currentTransaction()) {
      throw errors.internal('catalog sessions must be read outside the command transaction');
    }
    const wanted = pairs.filter(
      (pair): pair is { offeringId: string; sessionId: string } => pair.sessionId !== null,
    );
    const out = new Map<string, OfferingSession>();
    if (wanted.length === 0) return out;
    const found = await this.sessions.listByIds(
      enrollmentSystem(organizationId, 'enrollment.catalog_read'),
      wanted,
    );
    for (const session of found) out.set(session.id, session);
    return out;
  }
}
