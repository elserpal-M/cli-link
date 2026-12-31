import { readUpdates, checkUpdates, installUpdate, manageGeminiExtension } from "/client.js";

const labels = {
  not_configured: "An update source has not been set for this build.",
  invalid_source: "The update source is invalid. Check the release configuration.",
  not_checked: "Updates have not been checked yet.",
  checking: "Checking for updates...",
  update_available: "A new version is available.",
  up_to_date: "You are using the latest stable version.",
  ahead: "This build is newer than the latest published stable version.",
  release_unavailable: "No public stable release is available, or the release source cannot be accessed.",
  rate_limited: "GitHub has limited update checks. Try again later.",
  check_failed: "Unable to check for updates. Check your connection and try again.",
  invalid_release: "The release information could not be verified.",
};

const activePhases = new Set(["preparing", "downloading", "validating", "restarting"]);
const phaseLabels = {
  preparing: "Checking for running tasks before updating...",
  downloading: "Downloading the update package...",
  validating: "Checking the package before switching versions...",
  restarting: "Restarting the panel. Your configuration and tasks are kept.",
  complete: "The update has been installed.",
  rolled_back: "The new version could not start. The previous version has been restored.",
  interrupted: "The update was interrupted. Start the panel again to check its status.",
  failed: "The update failed. Your configuration and task data have been kept.",
};
const errorLabels = {
  work_in_progress: "Finish running tasks before installing an update.",
  controls_busy: "Another panel action is still running. Try the update when it finishes.",
  release_changed: "The available release changed. Check for updates again.",
  package_missing: "This release has no Windows package with a verified checksum.",
  package_checksum_failed: "The package checksum did not match. The active version was kept.",
  update_state_write_failed: "The update stopped, but its final status could not be saved. Restart CLI Link before retrying.",
  LOCK_BUSY: "Another update is already running.",
  portable_only: "Automatic installation requires the Windows portable package.",
};

export function createUpdateControls({ t, locale, openWork }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $("updates-dialog");
  bindGeminiExtension($, t);
  let data = null, busy = false, unavailable = false, sequence = 0, pendingRead = null;
  let installTarget = null, installError = null, timer = null, watchStarted = null, watchExpired = false;
  let refusal = null;
  const installing = () => Boolean(installTarget) || activePhases.has(data?.installation?.phase);
  function observeInstallation() {
    const { phase, targetVersion } = data.installation ?? {};
    if (activePhases.has(phase)) {
      installTarget ??= targetVersion;
      installError = null;
    } else if (installTarget) {
      const target = installTarget;
      installTarget = null;
      watchExpired = false;
      if (phase === "complete" && target === data.currentVersion && targetVersion === target) {
        clearTimeout(timer);
        location.reload();
      } else if (!["failed", "interrupted", "rolled_back"].includes(phase) || targetVersion !== target) {
        installError = "The update status is unavailable. Reopen the panel to check before retrying.";
      }
    }
  }
  function schedule() {
    clearTimeout(timer); timer = null;
    if (!installing() || watchExpired) { watchStarted = null; return; }
    watchStarted ??= Date.now();
    if (Date.now() - watchStarted > 8 * 60 * 1000) { watchExpired = true; render(); return; }
    timer = setTimeout(() => { timer = null; load(); }, 1000);
  }
  function render() {
    const hasUpdate = data?.status === "update_available";
    const installation = installTarget && !activePhases.has(data?.installation?.phase)
      ? { supported: true, phase: "preparing" } : data?.installation;
    const showFailure = !busy && !installing() && !unavailable;
    const blockedByWork = hasUpdate && showFailure && (installError ? refusal?.code : installation?.errorCode) === "work_in_progress";
    const blocker = showFailure ? (installError ? refusal?.blocker : installation?.blocker) : null;
    $("updates-badge").hidden = !hasUpdate;
    $("open-gemini-extension").hidden = !data?.geminiExtension || data.readOnly || installing();
    const versionLabel = data?.releaseId ? "Current version: {version} (build {releaseId})" : "Current version: {version}";
    $("updates-current").textContent = data?.currentVersion
      ? t(versionLabel, { version: data.currentVersion, releaseId: data.releaseId }) : t("Version unavailable");
    $("updates-status").textContent = t(unavailable ? installing() ? "Checking the update status..." : "CLI Link service is unavailable. Retry after checking its process."
      : busy && !installing() ? labels.checking
      : blockedByWork ? "A task blocked the last update." : labels[data?.status] ?? "Loading version information...");
    $("updates-status").classList.toggle("form-error", blockedByWork || unavailable || ["invalid_source", "check_failed", "rate_limited", "invalid_release"].includes(data?.status));
    $("updates-check").disabled = busy || installing() || data?.status === "checking" || !data?.configured || Boolean(data?.readOnly);
    $("updates-check").textContent = t(busy || data?.status === "checking" ? "Checking for updates..." : "Check for updates");
    $("updates-last-check").hidden = !data?.checkedAt;
    $("updates-last-check").textContent = data?.checkedAt ? t("Last checked: {time}", { time: new Date(data.checkedAt).toLocaleString(locale()) }) : "";
    $("updates-release").hidden = !data?.release;
    $("updates-latest").textContent = data?.release ? t("Latest stable version: {version}", { version: data.release.version }) : "";
    $("updates-notes").textContent = data?.release?.notes || t("No release notes were provided.");
    $("updates-notes-truncated").hidden = !data?.release?.notesTruncated;
    const link = $("updates-release-link");
    const target = data?.release?.url || data?.releasesUrl;
    link.hidden = !target;
    if (target) link.href = target;
    else link.removeAttribute("href");
    $("updates-read-only").hidden = !data?.readOnly;
    $("updates-install").hidden = !installation?.supported;
    $("updates-install").disabled = busy || installing() || !installation?.canInstall || !hasUpdate || !data?.release?.package || Boolean(data?.readOnly);
    $("updates-install").textContent = t(installing() ? "Updating..." : blockedByWork ? "Retry update" : "Install update");
    let message = installError || errorLabels[installation?.errorCode] || phaseLabels[installation?.phase];
    if (unavailable && installing()) message = null;
    if (installation?.phase === "rolled_back" && !installError && installation.errorCode !== "work_in_progress") message = phaseLabels.rolled_back;
    if (blocker?.state === "unknown") message = "Confirm the previous window has stopped before updating.";
    const action = $("updates-blocker");
    action.hidden = !blocker;
    action.textContent = blocker ? t("View task · {project} / {taskId}", blocker) : "";
    action.onclick = blocker ? () => {
      dialog.close();
      openWork(blocker.project, blocker.taskId, $("open-updates"), "continue");
    } : null;
    if (watchExpired) message = "The update status is unavailable. Reopen the panel to check before retrying.";
    $("updates-install-status").hidden = !message;
    $("updates-install-status").textContent = [message, errorLabels[installation?.stateErrorCode]].filter(Boolean).map(value => t(value)).join(" ");
    $("updates-install-status").classList.toggle("form-error", Boolean(installError) || ["failed", "interrupted", "rolled_back"].includes(installation?.phase));
    $("updates-install-mode").textContent = t(installation?.supported
      ? hasUpdate && !data?.release?.package ? errorLabels.package_missing : "Installing an update briefly restarts this panel and preserves configuration and tasks."
      : "Automatic installation requires the Windows portable package.");
    $("updates-install-mode").hidden = !data;
  }
  async function load() {
    if (busy || pendingRead === sequence) return;
    const current = ++sequence;
    pendingRead = current;
    try {
      const result = await readUpdates();
      if (current === sequence) {
        data = result; unavailable = false;
        observeInstallation();
      }
    } catch { if (current === sequence) unavailable = true; }
    finally { if (pendingRead === current) pendingRead = null; }
    if (current === sequence) { render(); schedule(); }
  }
  $("open-updates").addEventListener("click", () => {
    if (watchExpired) { watchStarted = null; watchExpired = false; }
    installError = null;
    refusal = null;
    dialog.showModal();
    render();
    load();
  });
  $("updates-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    const options = $("topbar-options");
    const target = options.open ? $("open-updates") : options.querySelector("summary");
    target?.focus({ preventScroll: true });
  });
  $("updates-check").addEventListener("click", async () => {
    if (busy || installing() || !data?.configured || data.readOnly) return;
    ++sequence;
    busy = true;
    unavailable = false;
    installError = null;
    render();
    try { data = await checkUpdates(); }
    catch { unavailable = true; }
    finally { busy = false; render(); schedule(); }
  });
  $("updates-install").addEventListener("click", async () => {
    if (busy || installing() || data?.readOnly || !data?.installation?.canInstall || !data?.release?.package) return;
    ++sequence; busy = true; unavailable = false; installError = null; refusal = null; watchExpired = false; watchStarted = Date.now();
    installTarget = data.release.version;
    render();
    try { data = await installUpdate(installTarget); }
    catch (error) {
      if (error.status) {
        installTarget = null;
        installError = errorLabels[error.code] || "The update could not start. Refresh its status and try again.";
        refusal = { code: error.code, blocker: error.blocker };
      }
      // A lost HTTP reply does not establish that installation failed. Read the
      // saved operation before allowing another attempt; never resubmit here.
      try {
        data = await readUpdates();
        observeInstallation();
      } catch { unavailable = true; }
    }
    finally { busy = false; render(); schedule(); }
  });
  return { load, render };
}

function bindGeminiExtension($, t) {
  const dialog = $("gemini-extension-dialog"), status = $("gemini-extension-status");
  const folder = $("gemini-extension-folder"), copy = $("gemini-extension-copy");
  const prepare = $("gemini-extension-prepare"), rollback = $("gemini-extension-rollback");
  let current, pending = false;

  async function run(action) {
    if (pending) return;
    pending = true;
    const first = !current?.ready;
    const revision = action === "status" ? undefined : current.revision;
    status.classList.remove("form-error");
    status.textContent = t(action === "status" ? "Checking the extension…" :
      first ? "Preparing the extension…" : "Switching versions…");
    prepare.hidden = rollback.hidden = copy.hidden = folder.hidden = true;
    try {
      current = await manageGeminiExtension(action, revision);
      folder.hidden = copy.hidden = !current.ready;
      folder.textContent = current.folder;
      copy.textContent = t("Copy path");
      copy.className = current.update ? "text-action" : "primary-button";
      prepare.hidden = current.ready && !current.update;
      prepare.textContent = t(current.ready ? "Update extension" : "Prepare extension");
      rollback.hidden = !current.rollback;
      const message = current.recovered && current.ready ? "The last saved version is ready. Reload the extension and refresh Gemini."
        : action === "rollback" ? "The extension was rolled back. Reload it on the Extensions page and refresh Gemini."
        : action === "prepare" && !first ? "Reload CLI Link · Gemini on the Extensions page, then refresh Gemini."
        : !current.ready ? "Create a fixed folder in this portable installation. If you already use another folder, keep using that path."
        : current.update ? "Update this folder to the bundled version. Your previous copy will be saved."
        : action === "status" ? "First time? Enable Developer mode and choose Load unpacked. Already installed? Reload the existing extension."
        : "In your browser’s Extensions page, enable Developer mode, choose Load unpacked and select this folder.";
      status.textContent = t(message);
    } catch (error) {
      status.classList.add("form-error");
      status.textContent = t(error.code === "gemini_folder_changed" ? "Keep the original folder. CLI Link could not verify the extension or its backup."
        : error.code === "release_changed" ? "The version changed. Reopen this dialog to check it."
        : error.code === "LOCK_BUSY" ? errorLabels.LOCK_BUSY
        : "Could not confirm the extension status. Reopen this dialog to check it.");
    } finally { pending = false; }
  }

  $("open-gemini-extension").addEventListener("click", () => {
    $("topbar-options").open = false;
    dialog.showModal();
    run("status");
  });
  $("gemini-extension-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => $("topbar-options").querySelector("summary").focus({ preventScroll: true }));
  prepare.addEventListener("click", () => run("prepare"));
  rollback.addEventListener("click", () => run("rollback"));
  copy.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(folder.textContent); copy.textContent = t("Copied."); }
    catch {
      window.getSelection().selectAllChildren(folder);
      status.textContent = t("Select the path and copy it manually.");
    }
  });
}
