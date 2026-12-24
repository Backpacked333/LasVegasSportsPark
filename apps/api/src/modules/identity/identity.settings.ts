import { z } from '@sportspark/contracts';
import { defineModuleSettings, technicalSetting, type ModuleSettingsOf } from '../../kernel';

/**
 * Identity's settings section (K-15, IF-43): environment variables `IDENTITY_<KEY>`, validated at
 * boot. Technical values only.
 */
export const IdentitySettings = defineModuleSettings('identity', {
  /**
   * SPK-IAM-004, §4.14: the public address of the staff site (`https://staff.example.org`), where the
   * link in an emailed staff invitation leads. Without it a staff invitation is not emailed: the
   * administrator hands the link over, as the screen says.
   */
  STAFF_SITE_URL: technicalSetting(
    z
      .string()
      .trim()
      .transform((value) => value.replace(/\/+$/, ''))
      .refine(
        (value) =>
          value === '' ||
          /^(https:\/\/[^\s/?#]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(value),
        {
          message:
            'the https address of the staff site without a path, such as https://staff.example.org',
        },
      ),
    '',
  ),
  /**
   * SPK-IAM-004, SCR-C-39 (DEC-061): the host of the page that opens links in the customer app, the
   * same as the app build's `SPORTSPARK_LINK_HOST`. An emailed invitation then carries an https
   * link, which every mail app opens. Without it the link uses the app's own scheme, which some mail
   * apps show as plain text; the email says how to paste it.
   */
  APP_LINK_HOST: technicalSetting(
    z
      .string()
      .trim()
      .toLowerCase()
      .refine((value) => value === '' || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value), {
        message: 'the host name alone, without https:// or a path, such as links.example.org',
      }),
    '',
  ),
});
export type IdentitySettingsValue = ModuleSettingsOf<typeof IdentitySettings>;
