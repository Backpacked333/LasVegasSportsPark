import { Controller, Get } from '@nestjs/common';
import {
  ListDeskReservationsQuery,
  type DeskReservationPage,
  type Principal,
} from '@sportspark/contracts';
import { CurrentPrincipal, ZodQuery } from '../../../kernel';
import { DeskReservationsService } from '../services/desk-reservations.service';

/** The front desk's list of families waiting to pay (SPK-REG-006, SPK-PAY-012). */
@Controller('desk-reservations')
export class DeskReservationsController {
  constructor(private readonly reservations: DeskReservationsService) {}

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListDeskReservationsQuery) query: ListDeskReservationsQuery,
  ): Promise<DeskReservationPage> {
    return this.reservations.list(principal, query);
  }
}
