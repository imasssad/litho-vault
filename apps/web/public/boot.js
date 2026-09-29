// Runs before the app: applies the saved theme (no flash) and, if the app cannot start, shows the
// reason on the start-up screen instead of leaving it spinning.
(function () {
  try {
    var theme = window.localStorage.getItem("litho-vault:theme") || window.localStorage.getItem("thanos-multisig:theme");
    if (theme === "dark" || theme === "light") document.documentElement.setAttribute("data-theme", theme);
  } catch (e) {
    /* storage unavailable */
  }

  // Browsers only provide crypto.randomUUID on https pages. Wallet extensions such as Thanos Wallet
  // use it to announce themselves (EIP-6963), so on a plain-http address they would stay hidden.
  // Provide it from crypto.getRandomValues (available everywhere) before the wallets load.
  try {
    if (window.crypto && typeof window.crypto.getRandomValues === "function" && typeof window.crypto.randomUUID !== "function") {
      Object.defineProperty(window.crypto, "randomUUID", {
        configurable: true,
        value: function randomUUID() {
          var b = window.crypto.getRandomValues(new Uint8Array(16));
          b[6] = (b[6] & 0x0f) | 0x40; // version 4
          b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
          var h = [];
          for (var i = 0; i < 16; i++) h.push((b[i] + 0x100).toString(16).slice(1));
          return h.slice(0, 4).join("") + "-" + h.slice(4, 6).join("") + "-" + h.slice(6, 8).join("") + "-" + h.slice(8, 10).join("") + "-" + h.slice(10).join("");
        },
      });
    }
  } catch (e) {
    /* leave it: wallets are still found through the fallback */
  }

  // The app ships no inline scripts, so a blocked inline or extension script comes from a browser
  // extension (typically a wallet injecting its provider). The connect dialog explains it.
  document.addEventListener("securitypolicyviolation", function (event) {
    var directive = event.effectiveDirective || event.violatedDirective || "";
    if (directive.indexOf("script-src") !== 0) return;
    var source = String(event.blockedURI || "") + " " + String(event.sourceFile || "");
    if (event.blockedURI === "inline" || /(chrome|moz|safari-web)-extension:/.test(source)) {
      document.documentElement.setAttribute("data-extension-script-blocked", "1");
    }
  });

  function fail(message) {
    var boot = document.querySelector(".boot");
    var box = document.getElementById("boot-error");
    if (!boot || !box || !document.body.contains(boot)) return; // the app is already running
    boot.classList.add("failed");
    box.hidden = false;
    box.textContent = "";
    var title = document.createElement("strong");
    title.textContent = "Litho Vault could not start. ";
    var detail = document.createElement("code");
    detail.textContent = message;
    box.appendChild(title);
    box.appendChild(detail);
    var reload = document.createElement("button");
    reload.className = "boot-reload";
    reload.type = "button";
    reload.textContent = "Reload";
    reload.addEventListener("click", function () {
      window.location.reload();
    });
    box.appendChild(document.createElement("br"));
    box.appendChild(reload);
  }

  // Failed <script>/<link> loads do not bubble: listen in the capture phase.
  window.addEventListener(
    "error",
    function (event) {
      var target = event.target;
      if (target && (target.tagName === "SCRIPT" || target.tagName === "LINK")) {
        fail("A file failed to load: " + (target.src || target.href));
      } else if (event.message) {
        fail(event.message);
      }
    },
    true,
  );
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    fail(reason && reason.message ? reason.message : String(reason));
  });
})();
