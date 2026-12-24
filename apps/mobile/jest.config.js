// jest-expo preset (Expo's documented unit-test setup) with React Native Testing Library.
const { transformIgnorePatterns } = require('jest-expo/jest-preset');

// ES modules the preset does not transform. decode-uri-component >= 0.5.1 (GHSA-qr28-fpjm-wq7f)
// reaches expo-router through query-string; Metro bundles it as it is.
const ES_MODULES = ['decode-uri-component'];

module.exports = {
  preset: 'jest-expo',
  transformIgnorePatterns: transformIgnorePatterns.map((pattern) =>
    pattern.replace('(?!(', `(?!(${ES_MODULES.join('|')}|`),
  ),
  setupFilesAfterEnv: ['<rootDir>/src/testing/jest.setup.ts'],
  // Tests live under src/: files under app/ are routes (Expo Router).
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts?(x)'],
  clearMocks: true,
  // Above the 5 s async-utility timeout (src/testing/jest.setup.ts), so a failed wait reports its
  // assertion instead of a test timeout.
  testTimeout: 20_000,
};
