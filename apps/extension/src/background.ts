// No background logic is needed. The service worker lets the toolbar action open the full view
// when the popup is too small for WalletConnect pairing.
chrome.runtime.onInstalled.addListener(() => undefined);
