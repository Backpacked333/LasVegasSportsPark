// Metro configuration (Expo default). Expo detects the pnpm workspace and watches
// packages/api-client, which the app imports as TypeScript source.
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// The browser app's fonts (src/ui/font-assets.web.ts).
config.resolver.assetExts.push('woff2');

// In a browser each screen is loaded when it is first opened (app.config.ts, ADR-013). The router
// shows nothing meanwhile and has no setting for it, so its own empty component is replaced by ours,
// which says that the page is loading (SPK-UX-008). e2e-web/session.mjs checks that it does.
config.resolver.resolveRequest = (context, moduleName, platform) =>
  platform === 'web' && moduleName.endsWith('/views/SuspenseFallback')
    ? {
        type: 'sourceFile',
        filePath: path.join(__dirname, 'src/navigation/SuspenseFallback.tsx'),
      }
    : context.resolveRequest(context, moduleName, platform);

module.exports = config;
