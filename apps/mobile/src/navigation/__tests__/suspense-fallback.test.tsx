/**
 * SPK-UX-008, ADR-013: while a browser loads a screen its place says so, unless it is there at once.
 * The bundler puts this component in the place of the router's own; that file must exist, or a new
 * version of the router would quietly bring the empty page back.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { act, render, screen } from '@testing-library/react-native';
import { QUIET_MS, SuspenseFallback } from '../SuspenseFallback';

describe('SuspenseFallback (SPK-UX-008)', () => {
  afterEach(() => jest.useRealTimers());

  it('is still at first, then says that the page is loading', () => {
    jest.useFakeTimers();
    render(<SuspenseFallback />);
    expect(screen.queryByTestId('state-loading')).toBeNull();
    act(() => jest.advanceTimersByTime(QUIET_MS));
    expect(screen.getByTestId('state-loading')).toBeTruthy();
  });

  it('stands in for a file of the router that is still there', () => {
    const router = path.dirname(require.resolve('expo-router/package.json'));
    expect(existsSync(path.join(router, 'build/views/SuspenseFallback.js'))).toBe(true);
  });
});
