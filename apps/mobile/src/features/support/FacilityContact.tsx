/**
 * The front desk's phone, email and hours with a button for each (SPK-SUPPORT-001, §4.13): on
 * Support and the You tab, signed in or not, and wherever a person can be stuck before they have an
 * account (sign-in, account recovery, a claim code that did not work). The number and the address
 * are written out as well, for someone reading them off a tablet. Nothing is drawn in a build that
 * names no contact.
 */
import { View } from 'react-native';
import { Button } from '../../ui/Button';
import { FieldValue } from '../../ui/Field';
import { makeStyles, spacing } from '../../ui/theme';
import { callFacility, emailFacility, useFacilityContact } from './facility-contact';

export function FacilityContact({ testID = 'facility-contact' }: { testID?: string }) {
  const styles = useStyles();
  const contact = useFacilityContact();
  if (!contact) return null;
  const { phone, email, hours } = contact;
  return (
    <View style={styles.contact} testID={testID}>
      {phone ? <FieldValue label="Phone" value={phone} /> : null}
      {email ? <FieldValue label="Email" value={email} /> : null}
      {hours ? <FieldValue label="Hours" value={hours} /> : null}
      <View style={styles.buttons}>
        {phone ? (
          <Button
            label="Call the front desk"
            icon="call"
            variant="secondary"
            accessibilityHint={`Calls ${phone}`}
            onPress={() => callFacility(phone)}
          />
        ) : null}
        {email ? (
          <Button
            label="Email the front desk"
            icon="mail"
            variant="secondary"
            accessibilityHint={`Writes to ${email}`}
            onPress={() => emailFacility(email)}
          />
        ) : null}
      </View>
    </View>
  );
}

const useStyles = makeStyles(() => ({
  contact: { gap: spacing.sm },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
}));
