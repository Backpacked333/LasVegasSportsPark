/**
 * A browser loads each screen when it is first opened (ADR-013). When that file does not come, either
 * a new version of the app took its place while this page was open, or the connection is gone. The
 * site answers which: a file it no longer has is a 404. Both end in one button; it never reloads
 * into the browser's own "no connection" page, which would lose the way back (section 3.7 of the
 * ADR-010 specification, SPK-UX-008). On a phone there is nothing to load.
 */
import { Component, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Text } from 'react-native';
import { NEW_VERSION_TEXT, NEW_VERSION_TITLE } from '../copy/new-version';
import { LiveRegion, sentences } from './announce';
import { Button } from './Button';
import { StateView } from './StateView';
import { makeStyles, spacing, type } from './theme';

export const NOT_LOADED_TITLE = 'This page did not load';
export const NOT_LOADED_TEXT = 'Check your connection, then try again.';

/** The address of the file that did not come, when that is what went wrong; else null. */
export function missingPartOf(error: unknown): string | null {
  if (!(error instanceof Error) || error.name !== 'AsyncRequireError') return null;
  const { request } = error as { request?: unknown };
  return typeof request === 'string' ? request : null;
}

type Answer = 'asking' | 'gone' | 'there' | 'unreachable';

export function MissingPart({
  file,
  reload = () => globalThis.location.reload(),
}: {
  file: string;
  reload?: () => void;
}) {
  const styles = useStyles();
  const [answer, setAnswer] = useState<Answer>('asking');
  const ask = useCallback(async (): Promise<Answer> => {
    try {
      const { status } = await fetch(file, { method: 'HEAD', cache: 'no-store' });
      return status === 404 ? 'gone' : 'there';
    } catch {
      return 'unreachable';
    }
  }, [file]);
  useEffect(() => {
    let live = true;
    void ask().then((found) => {
      if (live) setAnswer(found);
    });
    return () => {
      live = false;
    };
  }, [ask]);
  if (answer === 'asking') return <StateView variant="loading" label="the page" />;
  const gone = answer === 'gone';
  const title = gone ? NEW_VERSION_TITLE : NOT_LOADED_TITLE;
  const text = gone ? NEW_VERSION_TEXT : NOT_LOADED_TEXT;
  const again = async () => {
    const found = await ask();
    if (found === 'unreachable') setAnswer(found);
    else reload();
  };
  return (
    <LiveRegion
      style={styles.container}
      accessibilityRole="alert"
      announcement={sentences(title, text)}
      testID="missing-part"
    >
      <Text style={styles.title} accessibilityRole="header">
        {title}
      </Text>
      <Text style={styles.body}>{text}</Text>
      <Button label={gone ? 'Reload' : 'Try again'} onPress={() => void again()} />
    </LiveRegion>
  );
}

/**
 * Around each screen (the navigators' `screenLayout`), so what stands in its place is one screen's:
 * the navigator and the address in the browser's bar stay, and a reload opens the screen that was
 * asked for. Any other failure goes on to the app's `ErrorBoundary`.
 */
export class MissingPartBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    const file = missingPartOf(error);
    if (file === null) throw error;
    return <MissingPart file={file} />;
  }
}

const useStyles = makeStyles(({ colors }) => ({
  container: {
    flex: 1,
    justifyContent: 'center',
    gap: spacing.md,
    padding: spacing.xl,
    backgroundColor: colors.page,
  },
  title: { ...type.title, color: colors.text },
  body: { ...type.body, color: colors.text },
}));
