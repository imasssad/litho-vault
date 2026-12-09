// The app used to live at the site root, hash-routed: lithovault.ai/#/create, /#/v/0x… and so on.
// It is at /app now, and a hash never reaches the server, so nginx cannot forward those bookmarks.
// This does, from the page the browser actually lands on.
//
// Deliberately a progressive enhancement, not a dependency: with JavaScript off, or if this file
// fails to load, the visitor simply sees the front page, which is a reasonable place to be. The
// front page must never need JavaScript to render (see home.css).
(function () {
  try {
    var hash = window.location.hash;
    // Only app routes. A plain "#verify" is this page's own anchor and must be left alone.
    if (hash.indexOf("#/") !== 0) return;
    window.location.replace("/app" + window.location.search + hash);
  } catch (e) {
    // Leave the visitor on the front page rather than throwing on a surface that must not need us.
  }
})();
