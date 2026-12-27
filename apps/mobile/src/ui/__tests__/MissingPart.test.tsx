/**
 * ADR-013, SPK-UX-008: a screen whose file a browser cannot load says what to do, in its own place.
 * e2e-web/session.mjs does the same with real files in real browsers.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';
import { MemoryCrashReporter } from '../../providers/crash-report';
import { ErrorBoundary } from '../ErrorBoundary';
import { MissingPart, MissingPartBoundary, missingPartOf } from '../MissingPart';

const NOW = new Date('2026-12-27T12:00:00Z');
const FILE = '/_expo/static/js/web/sign-in-1.js';

/** What the bundler's loader rejects with. */
function missing(): Error {
  return Object.assign(new Error('Loading module failed.'), {
    name: 'AsyncRequireError',
    type: 'error',
    request: FILE,
  });
}

function Broken({ error }: { error: Error }): never {
  throw error;
}

describe('MissingPart (ADR-013, SPK-UX-008)', () => {
  const realFetch = globalThis.fetch;
  const site = jest.fn();
  beforeEach(() => {
    globalThis.fetch = site as unknown as typeof fetch;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    jest.restoreAllMocks();
  });

  it('a file the site no longer has is a new version: one button reloads', async () => {
    site.mockResolvedValue({ status: 404 });
    const reload = jest.fn();
    render(<MissingPart file={FILE} reload={reload} />);
    expect(await screen.findByText('A new version is ready')).toBeTruthy();
    expect(site).toHaveBeenCalledWith(FILE, { method: 'HEAD', cache: 'no-store' });
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('without a connection it never reloads into the browser’s own error page', async () => {
    site.mockRejectedValue(new TypeError('Failed to fetch'));
    const reload = jest.fn();
    render(<MissingPart file={FILE} reload={reload} />);
    expect(await screen.findByText('This page did not load')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(site).toHaveBeenCalledTimes(2));
    expect(reload).not.toHaveBeenCalled();

    site.mockResolvedValue({ status: 200 });
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('§5.11: it stands in the place of one screen and is not reported as a crash', async () => {
    site.mockResolvedValue({ status: 404 });
    const reporter = new MemoryCrashReporter();
    render(
      <ErrorBoundary reporter={reporter} now={() => NOW}>
        <Text>Header</Text>
        <MissingPartBoundary>
          <Broken error={missing()} />
        </MissingPartBoundary>
      </ErrorBoundary>,
    );
    expect(await screen.findByText('A new version is ready')).toBeTruthy();
    expect(screen.getByText('Header')).toBeTruthy();
    expect(reporter.reports).toEqual([]);
  });

  it('SPK-UX-006: any other failure goes on to the app’s own boundary, and is reported', () => {
    const reporter = new MemoryCrashReporter();
    render(
      <ErrorBoundary reporter={reporter} now={() => NOW}>
        <MissingPartBoundary>
          <Broken error={new TypeError('broken')} />
        </MissingPartBoundary>
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(reporter.reports).toHaveLength(1);
    expect(missingPartOf(new TypeError('broken'))).toBeNull();
    expect(missingPartOf(null)).toBeNull();
  });
});
