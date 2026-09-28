// Runs before the app: applies the saved theme (no flash) and, if the app cannot start, shows the
// reason on the start-up screen instead of leaving it spinning.
(function () {
  try {
    var theme = window.localStorage.getItem("thanos-multisig:theme");
    if (theme === "dark" || theme === "light") document.documentElement.setAttribute("data-theme", theme);
  } catch (e) {
    /* storage unavailable */
  }

  function fail(message) {
    var boot = document.querySelector(".boot");
    var box = document.getElementById("boot-error");
    if (!boot || !box || !document.body.contains(boot)) return; // the app is already running
    boot.classList.add("failed");
    box.hidden = false;
    box.textContent = "";
    var title = document.createElement("strong");
    title.textContent = "Thanos MultiSig could not start. ";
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
