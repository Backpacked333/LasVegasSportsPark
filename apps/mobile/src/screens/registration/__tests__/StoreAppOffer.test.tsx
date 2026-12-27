/**
 * SPK-UX-001 (as PA-23 proposes): the app from the store is offered to somebody who registered in a
 * browser, only where the build names this phone's store page, and never in the app itself.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Linking, Platform } from 'react-native';
import { StoreAppOffer } from '../register/StoreAppOffer';

const mockConfig: { storeUrl: string | null } = { storeUrl: null };
jest.mock('../../../providers/AppProviders', () => ({
  useApp: () => ({
    services: { config: mockConfig, haptics: { impact: jest.fn(), selection: jest.fn() } },
  }),
}));

const STORE = 'https://apps.example.org/1';
const os = Platform.OS;

describe('the app from the store after a registration in a browser', () => {
  afterEach(() => {
    Platform.OS = os;
    mockConfig.storeUrl = null;
    jest.restoreAllMocks();
  });

  it('SPK-UX-001: is offered in a browser on a phone with a store page, and nowhere else', () => {
    const offered = () => {
      const { unmount } = render(<StoreAppOffer />);
      const shown = screen.queryByText('Get the app') !== null;
      unmount();
      return shown;
    };
    mockConfig.storeUrl = STORE;
    expect(offered()).toBe(false);
    Platform.OS = 'web';
    expect(offered()).toBe(true);
    // A computer, or a build that names no store page.
    mockConfig.storeUrl = null;
    expect(offered()).toBe(false);
  });

  it('opens the store page, and says what to do when it cannot', async () => {
    Platform.OS = 'web';
    mockConfig.storeUrl = STORE;
    const open = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('blocked'));
    render(<StoreAppOffer />);
    fireEvent.press(screen.getByRole('button', { name: 'Open the app store' }));
    expect(open).toHaveBeenCalledWith(STORE);
    expect(await screen.findByText(/Look for the app in your phone's app store/)).toBeOnTheScreen();
  });
});
