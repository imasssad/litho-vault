// Android 11+ package visibility: lets the app check for and open wallet apps
// (Thanos Wallet's thanoswallet:// scheme and WalletConnect wc: links).
const { withAndroidManifest } = require("expo/config-plugins");

const SCHEMES = ["thanoswallet", "wc"];

module.exports = function withWalletQueries(config) {
  return withAndroidManifest(config, (next) => {
    const manifest = next.modResults.manifest;
    const queries = manifest.queries ?? [];
    for (const scheme of SCHEMES) {
      const present = queries.some((q) => q.intent?.some((i) => i.data?.some((d) => d.$?.["android:scheme"] === scheme)));
      if (!present) {
        queries.push({
          intent: [
            {
              action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
              category: [{ $: { "android:name": "android.intent.category.BROWSABLE" } }],
              data: [{ $: { "android:scheme": scheme } }],
            },
          ],
        });
      }
    }
    manifest.queries = queries;
    return next;
  });
};
