// Release-bundle smoke check (§6.2: a successful export is not native acceptance). Verifies that
// `expo export` produced a bundle and that the development sign-in, the demo mode, the
// development payment method (fake provider tokens), the browser-preview storage stand-ins and the
// design system gallery are not in it (§5.2). Bundles may be Hermes bytecode, so files are
// searched as bytes.
import { Buffer } from 'node:buffer';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? 'dist');
const MARKERS = [
  'Development sign-in',
  '/dev/tokens',
  'Development payment method',
  'Development payment:',
  'pm_fake_',
  // The stand-in for the provider's hosted card fields (saved payment methods, DEC-019).
  'Development card entry',
  'seti_fake_',
  // Demo mode (src/demo) is development-server only.
  'Sign in as the parent',
  'Family tour',
  // The demo's storage in a browser: a phone uses its secure store, and the browser app keeps no
  // session and no pass where a script could read them (ADR-010).
  'Browser preview storage',
  // The development gallery of the visual system (ADR-008).
  'Design system gallery',
  // Parts that are only planned (SPK-UX-011): a family sees no placeholder. Never the bare word
  // "Proposed" here: names in the code carry it and Hermes keeps names in the same table.
  'Scannable code proposed',
  'photos are not stored yet',
];

function files(root) {
  return readdirSync(root).flatMap((name) => {
    const full = path.join(root, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

const bundles = files(path.join(dir, '_expo')).filter((f) => /\.(hbc|js)$/.test(f));
if (bundles.length === 0) {
  console.error(`No bundle found under ${dir}/_expo`);
  process.exit(1);
}
const offending = bundles.flatMap((file) => {
  const bytes = readFileSync(file);
  return MARKERS.filter((m) => bytes.includes(Buffer.from(m, 'utf8'))).map(
    (m) => `${path.relative(dir, file)}: "${m}"`,
  );
});
if (offending.length > 0) {
  console.error(
    `Development-only or placeholder code found in the release bundle:\n  ${offending.join('\n  ')}`,
  );
  process.exit(1);
}
console.log(
  `Release bundle clean: ${bundles.length} bundle(s) checked, no development sign-in, payment method, browser-preview storage, gallery or placeholder.`,
);
