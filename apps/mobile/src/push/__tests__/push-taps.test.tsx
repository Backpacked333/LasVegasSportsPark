/** SPK-UX-001, §4.13 "Safe deep-link destinations": what a tapped notice opens, and what it cannot. */
import { render, waitFor } from '@testing-library/react-native';
import { createTestApp } from '../../testing/test-app';
import { PushTaps } from '../PushTaps';
import { FakePush } from '../testing';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: mockPush }),
}));

it.each([
  ['sportspark://link?to=inbox', '/link?to=inbox'],
  [
    'sportspark://link?to=waitlist&id=0192f1a0-0000-7000-8000-00000000c001',
    '/link?to=waitlist&id=0192f1a0-0000-7000-8000-00000000c001',
  ],
  [null, '/inbox'],
  ['/payments/methods', '/inbox'],
  ['sportspark://payments/methods', '/link?problem=unsupported'],
  ['https://example.org/link?to=inbox', '/link?problem=unsupported'],
])('a notice with %s opens %s', async (link, path) => {
  mockPush.mockClear();
  const push = new FakePush('granted');
  const app = createTestApp({ push });
  render(<PushTaps />, { wrapper: app.wrapper });
  await push.tap(link);
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith(path));
  expect(mockPush).toHaveBeenCalledTimes(1);
});
