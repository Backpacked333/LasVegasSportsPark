/**
 * SCR-C-39 "Update required" (§4.13, SPK-AT-027; PA-11 SPK-UX-011 **Proposed**): plain words with
 * what to do next, and the request's reference quietly under them. The gate
 * that shows it, hides the app beneath and announces it is covered in src/api (data-layer).
 */
import { UpdateRequiredError } from '@sportspark/api-client';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { Linking, Platform } from 'react-native';
import { renderSurface } from '../../../testing/ui-surfaces';
import { UPDATE_REQUIRED_ANNOUNCEMENT, UpdateRequiredScreen } from '../UpdateRequiredScreen';

const STORE = 'https://store.example.test/app';

function updateRequired(): UpdateRequiredError {
  return new UpdateRequiredError({
    status: 426,
    code: 'CLIENT_UPDATE_REQUIRED',
    message: 'Update the app.',
    nextAction: 'update_app',
    correlationId: 'corr-426',
    details: { minimumVersion: '0.3.0' },
  });
}

describe('SCR-C-39 UpdateRequiredScreen', () => {
  it('SPK-AT-027: says the version is no longer supported and how to update, with the reference', async () => {
    await renderSurface(<UpdateRequiredScreen error={updateRequired()} appVersion="0.1.0" />);
    expect(
      screen.getByRole('header', { name: 'This version of the app is no longer supported' }),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Update required')).toBeOnTheScreen();
    expect(
      screen.getByText(
        "You have version 0.1.0; version 0.3.0 or later is required. Update the app from your device's app store to continue.",
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('Reference: corr-426')).toBeOnTheScreen();
    expect(UPDATE_REQUIRED_ANNOUNCEMENT).toBe(
      "Update required. This version of the app is no longer supported. Update the app from your device's app store.",
    );
  });

  it('SPK-AT-027: with a store page named, "Update the app" opens it', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await renderSurface(
      <UpdateRequiredScreen error={updateRequired()} appVersion="0.1.0" storeUrl={STORE} />,
    );
    expect(
      screen.getByText(
        'You have version 0.1.0; version 0.3.0 or later is required. Update the app to continue.',
      ),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Update the app' }));
    expect(openURL).toHaveBeenCalledWith(STORE);
    openURL.mockRestore();
  });

  it('SPK-AT-027, ADR-010: in a browser a new version is one reload away', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web' as never);
    const reload = jest.fn();
    Object.defineProperty(globalThis, 'location', { value: { reload }, configurable: true });
    await renderSurface(<UpdateRequiredScreen error={updateRequired()} appVersion="0.1.0" />);
    expect(screen.getByRole('header', { name: 'A new version is ready' })).toBeOnTheScreen();
    expect(screen.getByText(/A registration you started is kept/)).toBeOnTheScreen();
    expect(screen.queryByText(/app store/)).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
    os.restore();
    Reflect.deleteProperty(globalThis, 'location');
  });

  it('SPK-AT-027: a store page that does not open leaves the way in words', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no store'));
    await renderSurface(
      <UpdateRequiredScreen error={updateRequired()} appVersion="0.1.0" storeUrl={STORE} />,
    );
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Update the app' })));
    expect(
      screen.getByText(/Update the app from your device's app store to continue\./u),
    ).toBeOnTheScreen();
    openURL.mockRestore();
  });

  it('§4.13: with no store page named there is no button that leads nowhere', async () => {
    await renderSurface(<UpdateRequiredScreen error={updateRequired()} appVersion="0.1.0" />);
    expect(screen.queryByRole('button', { name: 'Update the app' })).toBeNull();
  });
});
