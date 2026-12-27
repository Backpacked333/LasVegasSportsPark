/**
 * Runs the tests of a `describe` block as a build a family installs: `__DEV__` is false while each
 * one runs, as it is in a release bundle. For what is read when it is used (the "Details for
 * support" lines); modules that decide once when they load need `jest.isolateModules` instead.
 */
export function asReleaseBuild(): void {
  const scope = globalThis as unknown as { __DEV__: boolean };
  beforeEach(() => {
    scope.__DEV__ = false;
  });
  afterEach(() => {
    scope.__DEV__ = true;
  });
}
