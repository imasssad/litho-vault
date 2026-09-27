// Expo's Metro config detects the npm workspace (watch folders, node_modules paths).
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// The shared packages publish TypeScript sources through package.json "exports".
config.resolver.unstable_enablePackageExports = true;
module.exports = config;
