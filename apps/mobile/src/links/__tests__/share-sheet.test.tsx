/**
 * Sharing (redesign handoff 3d; section 3.5 of ADR-010's specification): the phone's share sheet, a
 * browser's, or the clipboard, and which address a shared link has. Jest runs as iOS, so the browser's
 * files are imported by their full names.
 */
import { act, render, screen } from '@testing-library/react-native';
import { Share, Text } from 'react-native';
import { ToastProvider } from '../../ui/Toast';
import * as phone from '../share-sheet';
import * as browser from '../share-sheet.web';
import { COPIED, NOT_SHARED, useShare } from '../useShare';

const CLASS = '0192f1a0-0000-7000-8000-00000000e001';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd';

const globals = globalThis as { navigator?: unknown; location?: unknown };
const before = { navigator: globals.navigator, location: globals.location };
const give = (name: 'navigator' | 'location', value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

afterEach(() => {
  give('navigator', before.navigator);
  give('location', before.location);
  jest.restoreAllMocks();
});

describe('on a phone', () => {
  it('opens the share sheet, and closing it is not a failure', async () => {
    const sheet = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    expect(await phone.shareWords('Mini Kickers')).toBe('shared');
    expect(sheet).toHaveBeenCalledWith({ message: 'Mini Kickers' });
    sheet.mockResolvedValue({ action: 'dismissedAction' });
    expect(await phone.shareWords('Mini Kickers')).toBe('dismissed');
    sheet.mockRejectedValue(new Error('no sheet'));
    expect(await phone.shareWords('Mini Kickers')).toBe('failed');
  });

  it('writes links for the build’s link host', () => {
    expect(phone.linkAddress({ to: 'activity', id: CLASS }, 'links.example.org')).toBe(
      `https://links.example.org/link/?to=activity&id=${CLASS}`,
    );
    expect(phone.siteAddress()).toBeNull();
  });
});

describe('in a browser', () => {
  beforeEach(() => give('location', { origin: 'https://play.example.org' }));

  it('uses the browser’s share sheet where it has one', async () => {
    const share = jest.fn().mockResolvedValue(undefined);
    give('navigator', { share });
    expect(browser.shareVerb()).toBe('Share');
    expect(await browser.shareWords('words')).toBe('shared');
    expect(share).toHaveBeenCalledWith({ text: 'words' });
    share.mockRejectedValue(Object.assign(new Error('closed'), { name: 'AbortError' }));
    expect(await browser.shareWords('words')).toBe('dismissed');
  });

  it('copies where it has none, or where the sheet refuses, and says when it could not', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    give('navigator', { clipboard: { writeText } });
    expect(browser.shareVerb()).toBe('Copy');
    expect(await browser.shareWords('words')).toBe('copied');
    expect(writeText).toHaveBeenCalledWith('words');
    give('navigator', {
      share: jest.fn().mockRejectedValue(new Error('refused')),
      clipboard: { writeText },
    });
    expect(await browser.shareWords('words')).toBe('copied');
    give('navigator', {});
    expect(await browser.shareWords('words')).toBe('failed');
  });

  it('shares a class by its own page, and keeps a one-time code behind the # (§4.14)', () => {
    expect(browser.linkAddress({ to: 'activity', id: CLASS })).toBe(
      `https://play.example.org/registration/offering/${CLASS}`,
    );
    const invitation = new URL(browser.linkAddress({ to: 'invitation', id: CLASS, token: TOKEN }));
    expect(invitation.origin + invitation.pathname).toBe('https://play.example.org/link/');
    expect(invitation.search).not.toContain(TOKEN);
    expect(invitation.hash).toBe(`#token=${TOKEN}`);
  });
});

describe('useShare', () => {
  let share: ReturnType<typeof useShare>['share'];
  function Screen() {
    share = useShare().share;
    return <Text>screen</Text>;
  }

  it('says what cannot be seen: that it was copied, or could not be shared', async () => {
    const shareWords = jest.spyOn(phone, 'shareWords').mockResolvedValue('copied');
    render(
      <ToastProvider>
        <Screen />
      </ToastProvider>,
    );
    await act(async () => void (await share('words')));
    expect(screen.getByText(COPIED)).toBeOnTheScreen();
    shareWords.mockResolvedValue('failed');
    await act(async () => void (await share('words')));
    expect(screen.getByText(NOT_SHARED)).toBeOnTheScreen();
  });
});
