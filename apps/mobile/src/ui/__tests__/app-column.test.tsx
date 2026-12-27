/** In a browser the app stands in one readable column; a phone is as it was (ADR-010). */
import { render, screen } from '@testing-library/react-native';
import { Platform, Text } from 'react-native';
import { APP_COLUMN_WIDTH, AppColumn, useAppWidth } from '../app-column';

function Width() {
  return <Text>{`width ${useAppWidth()}`}</Text>;
}
const shown = () =>
  render(
    <AppColumn>
      <Width />
    </AppColumn>,
  );
const windowIs = (width: number) => {
  // The component reads useWindowDimensions from this same module object.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const reactNative = require('react-native') as { useWindowDimensions: () => unknown };
  jest
    .spyOn(reactNative, 'useWindowDimensions')
    .mockReturnValue({ width, height: 800, scale: 1, fontScale: 1 });
};

afterEach(() => jest.restoreAllMocks());

it('measures by the column in a wide browser window, and by the window in a narrow one', () => {
  const os = jest.replaceProperty(Platform, 'OS', 'web' as never);
  windowIs(1280);
  shown();
  expect(screen.getByText(`width ${APP_COLUMN_WIDTH}`)).toBeOnTheScreen();
  expect(screen.getByTestId('app-column')).toHaveStyle({ maxWidth: APP_COLUMN_WIDTH });
  screen.unmount();
  windowIs(390);
  shown();
  expect(screen.getByText('width 390')).toBeOnTheScreen();
  os.restore();
});

it('changes nothing in the app on a tablet', () => {
  windowIs(1024);
  shown();
  expect(screen.getByText('width 1024')).toBeOnTheScreen();
  expect(screen.queryByTestId('app-column')).toBeNull();
});
