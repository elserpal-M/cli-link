// Appearance is local to this browser. Storage is optional and never blocks work.
(() => {
  const key = "cli-link-theme";
  let saved;
  try { saved = localStorage.getItem(key); } catch {}
  const media = matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  let syncWindows;
  root.dataset.uiReady = "false";
  root.dataset.initialView = "loading";
  root.dataset.theme = saved === "light" || saved === "dark" ? saved : media.matches ? "dark" : "light";
  const launchKey = "cli-link-launch-animation";
  let launchEnabled = false;
  try { launchEnabled = localStorage.getItem(launchKey) === "true"; } catch {}
  root.dataset.launchAnimation = String(launchEnabled);
  // A failed entry module must expose the page instead of leaving a hidden shell.
  document.addEventListener("error", event => {
    if (event.target?.id !== "app-entry") return;
    root.dataset.uiReady = "true";
    root.dataset.initialView = "failed";
    document.getElementById("launch-scene")?.remove();
    const notice = document.getElementById("error");
    if (notice) { notice.hidden = false; notice.textContent = root.lang === "en" ? "Unable to load the page. Refresh to retry." : "页面未能加载，请刷新重试。"; }
  }, true);
  media.addEventListener("change", () => {
    if (saved === "light" || saved === "dark") return;
    root.dataset.theme = media.matches ? "dark" : "light";
    syncWindows?.();
  });
  document.addEventListener("DOMContentLoaded", () => {
    const launchToggle = document.querySelector("#launch-animation-toggle");
    if (launchToggle) {
      launchToggle.checked = launchEnabled;
      launchToggle.addEventListener("change", () => {
        launchEnabled = launchToggle.checked;
        root.dataset.launchAnimation = String(launchEnabled);
        try { localStorage.setItem(launchKey, String(launchEnabled)); } catch {}
        if (!launchEnabled) document.getElementById("launch-scene")?.remove();
      });
    }
    const controls = document.querySelector("#window-appearance");
    if (controls) syncWindows = setupWindowAppearance(controls);
    // Settings and display choices close after an action, on Escape, or outside.
    const menus = [...document.querySelectorAll("#topbar-options, #window-view-options")];
    for (const options of menus) options.addEventListener("click", event => {
      if (event.target.closest("button") && !controls?.contains(event.target)) options.open = false;
    });
    document.addEventListener("pointerdown", event => {
      for (const options of menus) if (options.open && !options.contains(event.target)) options.open = false;
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const options = menus.find(menu => menu.open);
      if (!options) return;
      options.open = false;
      options.querySelector("summary").focus({ preventScroll: true });
    });
    document.querySelector("#theme-toggle")?.addEventListener("click", () => {
      saved = root.dataset.theme === "dark" ? "light" : "dark";
      root.dataset.theme = saved;
      syncWindows?.();
      try { localStorage.setItem(key, saved); } catch {}
    });
    const lens = document.querySelector(".client-lens");
    if (lens) placeClientLens(lens);
  });

  function setupWindowAppearance(controls) {
    const options = controls.closest("details");
    options.addEventListener("toggle", () => {
      if (options.open) controls.parentElement.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    });
    const storageKey = "cli-link-window-style";
    const modes = controls.querySelectorAll('input[name="window-mode"]');
    const transparency = controls.querySelector("#window-transparency");
    const blur = controls.querySelector("#window-blur");
    const defaults = { light: { transparency: 100, blur: 1 }, dark: { transparency: 84, blur: 2 } };
    let stored;
    try { stored = JSON.parse(localStorage.getItem(storageKey)); } catch {}
    const settings = { mode: stored?.mode === "cards" ? "cards" : "list" };
    for (const [theme, preset] of Object.entries(defaults)) {
      const value = stored?.[theme];
      settings[theme] = {
        transparency: Number.isInteger(value?.transparency) && value.transparency >= 0 && value.transparency <= 100 ? value.transparency : preset.transparency,
        blur: Number.isInteger(value?.blur) && value.blur >= 0 && value.blur <= 20 ? value.blur : preset.blur
      };
    }
    function paintGlass() {
      root.style.setProperty("--window-opacity", (100 - transparency.valueAsNumber) / 100);
      root.style.setProperty("--window-blur", blur.value + "px");
      for (const slider of [transparency, blur]) {
        const value = slider.value + (slider === transparency ? "%" : "px");
        slider.setAttribute("aria-valuetext", value);
        slider.nextElementSibling.value = value;
      }
    }
    function sync() {
      root.dataset.windowMode = settings.mode;
      for (const choice of modes) choice.checked = choice.value === settings.mode;
      const current = settings[root.dataset.theme];
      transparency.value = current.transparency;
      blur.value = current.blur;
      paintGlass();
    }
    function save() {
      try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch {}
    }
    transparency.addEventListener("input", paintGlass);
    blur.addEventListener("input", paintGlass);
    controls.addEventListener("change", event => {
      if (event.target.name === "window-mode") {
        root.dataset.windowMode = settings.mode = event.target.value;
      } else {
        settings[root.dataset.theme] = { transparency: transparency.valueAsNumber, blur: blur.valueAsNumber };
      }
      save();
    });
    controls.querySelector("#reset-window-style").addEventListener("click", () => {
      settings.mode = "list";
      settings[root.dataset.theme] = defaults[root.dataset.theme];
      sync();
      save();
    });
    sync();
    return sync;
  }

  // One small displacement texture on first use. Only the curved rim bends the labels.
  function prepareLensEdge() {
    const edge = document.querySelector("#client-glass feImage");
    if (edge.hasAttribute("href") || !CSS.supports("backdrop-filter", "url(#client-glass)")) return;
    const map = document.createElement("canvas");
    map.width = 120;
    map.height = 42;
    const ctx = map.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(map.width, map.height);
    const radius = map.height / 2;
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        const dx = x + .5 - Math.max(radius, Math.min(map.width - radius, x + .5));
        const dy = y + .5 - radius;
        const depth = radius - Math.hypot(dx, dy);
        const strength = Math.max(0, 1 - Math.max(0, depth) / 9) ** 2;
        const i = 4 * (y * map.width + x);
        image.data[i] = 128 - 127 * strength * dx / radius;
        image.data[i + 1] = 128 - 127 * strength * dy / radius;
        image.data[i + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    edge.setAttribute("href", map.toDataURL());
  }

  function placeClientLens(lens) {
    const track = lens.parentElement;
    const reduce = matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)");
    let selected, travel;
    function settle() {
      travel?.cancel();
      travel = null;
      lens.classList.remove("in-flight");
    }
    reduce.addEventListener("change", settle);
    function align() {
      const target = track.querySelector('button[aria-pressed="true"]');
      if (!target?.offsetWidth) return;
      const x = target.offsetLeft, width = target.offsetWidth;
      // Keep a restored selection in the visible part of a narrow, scrollable strip.
      if (x - 4 < track.scrollLeft) track.scrollLeft = x - 4;
      else if (x + width + 4 > track.scrollLeft + track.clientWidth)
        track.scrollLeft = x + width + 4 - track.clientWidth;
      const changed = selected && selected !== target;
      if (!changed && selected && lens.offsetLeft === x && lens.offsetWidth === width) return;
      const start = changed && !reduce.matches ? lens.getBoundingClientRect() : null;
      selected = target;
      settle();
      lens.style.left = x + "px";
      lens.style.width = width + "px";
      track.classList.add("has-lens");
      if (!start) return;
      const end = lens.getBoundingClientRect();
      const dx = start.left - end.left + (start.width - end.width) / 2;
      prepareLensEdge();
      lens.classList.add("in-flight");
      travel = lens.animate([
        { transform: `translateX(${dx}px) scaleX(${start.width / end.width})` },
        { transform: `translateX(${dx * .22}px) scale(1.055,.97)`, offset: .4 },
        { transform: `translateX(${Math.sign(-dx)}px) scale(.995,1.01)`, offset: .78 },
        { transform: "none" },
      ], { duration: 160, easing: "ease-out" });
      // Include the click frame instead of waiting a frame for animation startup.
      travel.startTime = document.timeline.currentTime;
      travel.onfinish = settle;
    }
    // The pressed button remains the source of truth for mouse, keyboard and restored views.
    new MutationObserver(align).observe(track, { subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
    const sizes = new ResizeObserver(align);
    sizes.observe(track);
    for (const button of track.querySelectorAll("button")) sizes.observe(button);
    align();
  }
})();
