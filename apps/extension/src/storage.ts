import type { KeyValueStore } from "@litho-vault/app-core";

/** chrome.storage.local, shared by the popup and the full-page view. */
export const chromeStore: KeyValueStore = {
  async getItem(key) {
    const value = (await chrome.storage.local.get(key))[key];
    return typeof value === "string" ? value : null;
  },
  async setItem(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
  async removeItem(key) {
    await chrome.storage.local.remove(key);
  },
};
