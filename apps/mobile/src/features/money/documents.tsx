/**
 * Money documents (handoff M 4b "Download PDF", M 4a "Tax summary"; SPK-PAY-019 **Proposed**,
 * PA-17, DEC-118; capability `money_documents`).
 *
 * - The PDF is the server's, made from the recorded payment(s). The app asks for a link
 *   (`POST /v1/payments/{id}/receipt-document`, `POST /v1/people/{id}/payment-summary-document`:
 *   authorized like the receipt and the money summary themselves) and hands it to the platform
 *   (`Linking.openURL`): the browser or the PDF viewer shows, saves and shares it. No file is kept
 *   by the app and no library is added.
 * - The link is short-lived and is shown nowhere: it is opened at once and then forgotten. Asking
 *   again makes a new one. A replay that cannot return the link (IDEMPOTENCY_SECRET_WITHHELD) says
 *   to ask again; it is not a failure.
 * - Not paying: a document is available in release builds too (DEC-019 is about paying in the app).
 * - With the capability off the screens keep their "Proposed" presentation.
 */
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { secretWithheldOf } from '../../api/command-outcome';
import { useApiCommand } from '../../api/useApiCommand';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { InfoCard } from '../../ui/InfoCard';
import { Text } from '../../ui/Text';
import { makeStyles, spacing } from '../../ui/theme';

export const DOCUMENT_OPENED = 'Opened in your browser or PDF viewer. Save or share it from there.';
export const DOCUMENT_NOT_OPENED =
  'This device could not open the document. Try again, or ask the front desk for a copy.';
export const DOCUMENT_ASK_AGAIN = 'That link can no longer be shown. Ask again for a new one.';
export const DOCUMENT_OFFLINE = 'A document needs a connection.';

/** The API's origin plus the document path (`/v1/money-documents/<id>.pdf?key=<secret>`). */
export function documentUrl(apiBaseUrl: string, path: string): string {
  const origin = /^(https?:\/\/[^/]+)/iu.exec(apiBaseUrl)?.[1] ?? '';
  return `${origin}${path}`;
}

/** Whether the organization issues money documents (capability `money_documents`). */
export function useMoneyDocuments(): boolean {
  return usePermissions().isCapabilityEnabled('money_documents') === true;
}

type Note = { tone: 'success' | 'warning'; text: string };

interface DocumentButtonProps {
  label: string;
  /** What is being asked for, in the error wording: "the receipt". */
  what: string;
  variant?: 'tonal' | 'secondary' | 'primary';
  testID: string;
}

function useOpenLink() {
  const { services } = useApp();
  const [note, setNote] = useState<Note | null>(null);
  const openLink = async (path: string) => {
    try {
      await Linking.openURL(documentUrl(services.config.apiBaseUrl, path));
      setNote({ tone: 'success', text: DOCUMENT_OPENED });
    } catch {
      setNote({ tone: 'warning', text: DOCUMENT_NOT_OPENED });
    }
  };
  return { note, clear: () => setNote(null), openLink };
}

function DocumentFrame({
  label,
  what,
  variant = 'tonal',
  testID,
  busy,
  error,
  note,
  onPress,
}: DocumentButtonProps & {
  busy: boolean;
  error: Parameters<typeof CommandError>[0]['error'];
  note: Note | null;
  onPress: () => void;
}) {
  const styles = useStyles();
  const offline = useConnectivity().reachable === false;
  const withheld = error ? secretWithheldOf(error) !== null : false;
  const shown: Note | null = withheld ? { tone: 'warning', text: DOCUMENT_ASK_AGAIN } : note;
  return (
    <View style={styles.frame}>
      <Button
        label={busy ? 'Preparing…' : label}
        icon="download"
        variant={variant}
        block
        busy={busy}
        disabled={offline}
        onPress={onPress}
        testID={testID}
      />
      {offline ? (
        <Text variant="footnote" tone="muted">
          {DOCUMENT_OFFLINE}
        </Text>
      ) : null}
      {shown ? (
        <LiveRegion
          announcement={sentences(shown.text)}
          occurrence={shown.text}
          testID={`${testID}-note`}
        >
          <InfoCard tone={shown.tone} icon="picture_as_pdf" message={shown.text} />
        </LiveRegion>
      ) : null}
      {withheld ? null : (
        <CommandError wording="money" error={error} what={what} onRetry={onPress} />
      )}
    </View>
  );
}

/** M 4b "Download PDF": the receipt of one payment. */
export function ReceiptDocumentButton({ paymentId }: { paymentId: string }) {
  const command = useApiCommand('post', '/payments/{id}/receipt-document');
  const { note, clear, openLink } = useOpenLink();
  return (
    <DocumentFrame
      label="Download PDF"
      what="the receipt"
      testID="receipt-pdf"
      busy={command.isProcessing}
      error={command.error}
      note={note}
      onPress={() => {
        clear();
        // A refusal is shown by the frame (`command.error`); nothing more to do with it here.
        void command.submit({ path: { id: paymentId }, body: {} }).then(
          (link) => openLink(link.path),
          () => undefined,
        );
      }}
    />
  );
}

/** M 4a "Tax summary": one person's payments of one calendar year. */
export function YearSummaryDocumentButton({
  personId,
  year,
  variant,
}: {
  personId: string;
  year: number;
  variant?: 'tonal' | 'secondary' | 'primary';
}) {
  const command = useApiCommand('post', '/people/{id}/payment-summary-document');
  const { note, clear, openLink } = useOpenLink();
  return (
    <DocumentFrame
      label={`${year} summary (PDF)`}
      what="the summary"
      variant={variant}
      testID={`summary-pdf-${year}`}
      busy={command.isProcessing}
      error={command.error}
      note={note}
      onPress={() => {
        clear();
        void command.submit({ path: { id: personId }, body: { year } }).then(
          (link) => openLink(link.path),
          () => undefined,
        );
      }}
    />
  );
}

const useStyles = makeStyles(() => ({
  frame: { gap: spacing.sm },
}));
