/**
 * The privacy notice and terms, agreed to before the app is used (SPK-IAM-001, §4.14). Around every
 * screen that needs a record (`navigation/AccountGate`), so a new account is asked right after it
 * claimed or made its record, and every account is asked again when a new version is in force.
 *
 * It never stands in the way of what cannot wait: while the answer is loading, could not be read,
 * or there is no connection, the screen opens; the facility pass and the screens of account setup
 * and "Privacy and your data" are not behind it. When the operator has not published the documents
 * there is nothing to agree to and nothing is asked.
 *
 * The acceptance is recorded with the version that was on screen. If another version came into
 * force meanwhile the API refuses, and the new one is shown.
 */
import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { View } from 'react-native';
import { useApiCommand } from '../../api/useApiCommand';
import type { DocumentLink } from '../../config/app-config';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { layout, makeStyles, spacing } from '../../ui/theme';
import { DOCUMENT_TITLES, DocumentRows } from './documents';
import { AGREEMENTS_KEY, useAgreements, type MyAgreements } from './queries';

export function AgreementGate({ children }: { children: ReactNode }) {
  const agreements = useAgreements();
  const asked = agreements.data ? documentsToAccept(agreements.data) : [];
  const version = agreements.data?.version;
  if (asked.length === 0 || !version) return <>{children}</>;
  return (
    <AgreementScreen
      documents={asked}
      version={version}
      changed={(agreements.data?.accepted ?? []).some((a) => a.document !== 'guardian_statement')}
      onReload={() => void agreements.refetch()}
    />
  );
}

/** What this account still has to accept, each with its page: a document without one is not asked. */
export function documentsToAccept(agreements: MyAgreements): DocumentLink[] {
  return agreements.documents.flatMap(({ document, url }) =>
    (document === 'privacy' || document === 'terms') && agreements.toAccept.includes(document)
      ? [{ document, url }]
      : [],
  );
}

/** "the privacy notice and the terms". */
function named(documents: readonly DocumentLink[]): string {
  return documents
    .map(({ document }) => `the ${DOCUMENT_TITLES[document].toLowerCase()}`)
    .join(' and ');
}

function AgreementScreen({
  documents,
  version,
  changed,
  onReload,
}: {
  documents: readonly DocumentLink[];
  version: string;
  /** This account accepted an earlier version. */
  changed: boolean;
  onReload: () => void;
}) {
  const styles = useStyles();
  const router = useRouter();
  const { signOut, services } = useApp();
  const offline = useConnectivity().reachable === false;
  const accept = useApiCommand('post', '/me/agreements', { invalidate: [AGREEMENTS_KEY] });
  const agree = async () => {
    try {
      await accept.submit({
        body: {
          accept: documents.map(({ document }) => ({ document, version })),
          client: services.config.platform,
        },
      });
    } catch {
      // Shown below. Another version may be in force: read it again.
      onReload();
    }
  };
  return (
    <Screen>
      <View style={styles.page} testID="agreements">
        <Text variant="title1" heading>
          {changed ? 'Our documents changed' : 'Before you start'}
        </Text>
        <Text variant="body">
          {changed
            ? `There is a new version of ${named(documents)}. Please read it and agree to go on.`
            : `Please read ${named(documents)}, and agree to go on.`}
        </Text>
      </View>
      <Section>
        <DocumentRows documents={documents} />
      </Section>
      <View style={styles.page}>
        <CommandError error={accept.error} onRetry={() => void agree()} onReload={onReload} />
        {offline ? (
          <Text variant="footnote" tone="muted">
            Agreeing needs a connection.
          </Text>
        ) : null}
        <Button
          label="Agree and continue"
          accessibilityHint={`You agree to ${named(documents)}`}
          onPress={() => void agree()}
          busy={accept.isProcessing}
          disabled={offline}
          testID="agreements-accept"
        />
        <Button label="Sign out" variant="secondary" onPress={() => void signOut()} />
        <Button
          label="Get my data or delete my account"
          variant="text"
          onPress={() => router.push('/privacy')}
        />
      </View>
    </Screen>
  );
}

const useStyles = makeStyles(() => ({
  page: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg, gap: spacing.md },
}));
