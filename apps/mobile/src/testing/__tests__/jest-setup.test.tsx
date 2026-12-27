import { render, screen } from '@testing-library/react-native';
import { View } from 'react-native';

describe('the shared Jest setup', () => {
  it('toBeNull keeps its rule, and names a mounted element instead of printing the React tree', () => {
    render(<View testID="sheet" accessibilityLabel="Sign a form" />);
    expect(screen.queryByTestId('nothing')).toBeNull();
    expect(screen.queryByTestId('sheet')).not.toBeNull();
    expect(() => expect(screen.queryByTestId('sheet')).toBeNull()).toThrow(
      /Received a mounted View \(sheet, Sign a form\)$/,
    );
    expect(() => expect(null).not.toBeNull()).toThrow(/Received: .*null/);
    for (const value of [undefined, 0, '', false, {}]) {
      expect(value).not.toBeNull();
      expect(() => expect(value).toBeNull()).toThrow(/Received: /);
    }
  });
});
