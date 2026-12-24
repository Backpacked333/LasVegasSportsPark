/**
 * Links to the operator's privacy notice and terms (§4.14; the store rules in
 * docs/runbooks/app-release.md ask for them inside the app). The text is on the operator's own
 * pages and opens in the phone's browser. Nothing is drawn for a document without an address.
 */
import { Linking, View } from 'react-native';
import type { DocumentLink } from '../../config/app-config';
import { Button } from '../../ui/Button';
import { ListRow } from '../../ui/ListRow';
import { useDocuments } from './queries';

export const DOCUMENT_TITLES: Record<DocumentLink['document'], string> = {
  privacy: 'Privacy notice',
  terms: 'Terms',
};

export function openDocument(url: string): void {
  void Linking.openURL(url).catch(() => undefined);
}

/** Text buttons, for the foot of a page (account setup, a sign-in page). */
export function DocumentButtons() {
  const documents = useDocuments();
  if (documents.length === 0) return null;
  return (
    <View testID="document-links">
      {documents.map(({ document, url }) => (
        <Button
          key={document}
          label={DOCUMENT_TITLES[document]}
          variant="text"
          onPress={() => openDocument(url)}
          accessibilityHint="Opens a web page"
          testID={`document-${document}`}
        />
      ))}
    </View>
  );
}

/** Rows of a list (You, the agreement page). */
export function DocumentRows({ documents }: { documents: readonly DocumentLink[] }) {
  return (
    <>
      {documents.map(({ document, url }) => (
        <ListRow
          key={document}
          title={DOCUMENT_TITLES[document]}
          detail="Opens a web page"
          onPress={() => openDocument(url)}
          testID={`document-${document}`}
        />
      ))}
    </>
  );
}
