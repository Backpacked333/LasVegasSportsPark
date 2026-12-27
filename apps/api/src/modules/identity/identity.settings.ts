import { z } from '@sportspark/contracts';
import {
  defineModuleSettings,
  policySetting,
  technicalSetting,
  type ModuleSettingsOf,
} from '../../kernel';

const documentUrl = z
  .string()
  .trim()
  .refine((value) => /^https:\/\/[^\s/?#]+\.[^\s/?#]+([/?#]\S*)?$/.test(value), {
    message: 'the https address of the published page, such as https://example.org/privacy',
  });

/**
 * Identity's settings section (K-15, IF-43): environment variables `IDENTITY_<KEY>`, validated at
 * boot. The addresses and the version of the privacy notice and the terms wait on the owner's
 * documents; the periods below carry proposed defaults the owner has to confirm (§4.14).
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
   * apps show as plain text; the email says how to paste it. While the browser app is on
   * (`CUSTOMER_WEB`), its own address is used and this setting is not read (ADR-012).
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
  /** Where the owner's privacy notice is published; the customer app links to it. */
  PRIVACY_NOTICE_URL: policySetting(
    documentUrl,
    'The app shows no privacy notice and asks nobody to accept one.',
  ),
  /** Where the owner's terms are published; the customer app links to them. */
  TERMS_URL: policySetting(documentUrl, 'The app shows no terms and asks nobody to accept them.'),
  /**
   * The version of the published privacy notice and terms, such as the date they took effect. A new
   * version asks every account again.
   */
  AGREEMENTS_VERSION: policySetting(
    z.string().trim().min(1).max(60),
    'Nobody is asked to accept the privacy notice or the terms.',
  ),
  /** Days within which a request to delete or copy data is answered and carried out (proposed). */
  PRIVACY_REQUEST_DAYS: technicalSetting(z.coerce.number().int().min(1).max(90), 30),
  /** Years payment records are kept after a deletion (proposed). */
  PAYMENT_RECORDS_KEPT_YEARS: technicalSetting(z.coerce.number().int().min(1).max(30), 7),
  /** Age until which a child's signed waivers and incident reports are kept (proposed). */
  FORMS_KEPT_UNTIL_AGE: technicalSetting(z.coerce.number().int().min(18).max(40), 21),
});
export type IdentitySettingsValue = ModuleSettingsOf<typeof IdentitySettings>;
