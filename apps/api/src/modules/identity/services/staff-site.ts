import { Inject, Injectable } from '@nestjs/common';
import { MODULE_SETTINGS } from '../../../kernel';
import { IdentitySettings, type IdentitySettingsValue } from '../identity.settings';

/** The staff site's public address (`IDENTITY_STAFF_SITE_URL`), for links in messages to staff. */
@Injectable()
export class StaffSite {
  constructor(
    @Inject(MODULE_SETTINGS(IdentitySettings.module))
    private readonly settings: IdentitySettingsValue,
  ) {}

  /** The address of a page of the staff site; null when the deployment does not name the site. */
  page(path: `/${string}`): string | null {
    const site = this.settings.STAFF_SITE_URL;
    return site ? `${site}${path}` : null;
  }
}
