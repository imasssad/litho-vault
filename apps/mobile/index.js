/**
 * Native entry point.
 *
 * The imports below are deliberately `require` calls inside a try/catch, not
 * static `import`s. A static import is hoisted and evaluated before any code in
 * this file runs, so an exception anywhere in the dependency graph — a missing
 * polyfill, a native module whose JS and native halves disagree — kills the
 * Hermes runtime before React can mount anything. On a device that looks like
 * the app opening and closing instantly, with nothing on screen and nothing in
 * the Play Console pre-launch report to work from. That is the failure mode
 * this guard exists to turn into a readable error. Thanos Wallet's entry point
 * is built the same way for the same reason.
 *
 * Polyfill ORDER matters and is not arbitrary:
 *   1. react-native-get-random-values — installs crypto.getRandomValues, which
 *      ethers and WalletConnect both reach for while their modules load.
 *   2. react-native-url-polyfill/auto — React Native ships an incomplete URL
 *      (no working URLSearchParams); ethers v6 and WalletConnect parse URLs.
 *   3. @walletconnect/react-native-compat — expects the two above to exist.
 */
const React = require("react");
const { Pressable, ScrollView, StatusBar, Text, View } = require("react-native");
const { registerRootComponent } = require("expo");

let bootstrapError = null;

try {
  require("react-native-get-random-values");
  require("react-native-url-polyfill/auto");
  require("@walletconnect/react-native-compat");
  // expo-router registers the root component itself.
  require("expo-router/entry");
} catch (error) {
  bootstrapError = error instanceof Error ? error : new Error(String(error));
  // This marker is what to grep for in `adb logcat` and in the Play Console's
  // pre-launch report.
  console.error("[LITHO_VAULT_BOOTSTRAP_FATAL]", bootstrapError);
}

function BootstrapCrashScreen() {
  const message = bootstrapError?.message || String(bootstrapError || "Unknown startup error");
  const stack = bootstrapError?.stack ? `\n\n${bootstrapError.stack.split("\n").slice(0, 14).join("\n")}` : "";
  return React.createElement(
    View,
    { style: { flex: 1, backgroundColor: "#080809", justifyContent: "center", padding: 28 } },
    React.createElement(StatusBar, { barStyle: "light-content", backgroundColor: "#080809" }),
    React.createElement(
      Text,
      { style: { color: "#f0f0f4", fontSize: 20, fontWeight: "800", marginBottom: 12 } },
      "Couldn't start Litho Vault",
    ),
    React.createElement(
      Text,
      { style: { color: "#9696aa", fontSize: 13, lineHeight: 19, marginBottom: 18 } },
      // Worth saying plainly: this app holds no keys and no funds. Nothing a
      // reader could lose depends on it starting.
      "No vault or key is affected — this app holds neither. Please screenshot the diagnostic below and send it to support.",
    ),
    React.createElement(
      ScrollView,
      { style: { maxHeight: 300 } },
      React.createElement(
        Text,
        { selectable: true, style: { color: "#f87171", fontFamily: "monospace", fontSize: 11, lineHeight: 16 } },
        `${message}${stack}`,
      ),
    ),
  );
}

// Only when the guarded bootstrap failed: expo-router/entry has already
// registered the real root otherwise, and registering twice would replace it.
if (bootstrapError) registerRootComponent(BootstrapCrashScreen);
