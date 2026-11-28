import { fetchWithoutRedirect } from "../../lib/edge-fetch.js";

const names = { youtube: "YouTube Shorts", instagram: "Instagram Reels" };
const stateNames = {
  queued: "Queued", submitted: "Submitted to Zernio", published: "Published",
  failed: "Failed", cancelled: "Cancelled", paused: "Paused", skipped: "Skipped", review: "Needs review"
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function initPublishingPanel(auth) {
  const panel = document.getElementById("publishing-panel");
  const controls = document.getElementById("publishing-controls");
  const jobs = document.getElementById("publishing-jobs");
  const status = document.getElementById("publishing-status");
  let busy = false;
  let snapshot;
  let connections;
  const testButton = document.getElementById("automation-test");
  const testStatus = document.getElementById("automation-status");
  const testResults = document.getElementById("automation-results");

  function render() {
    if (!snapshot) return;
    controls.replaceChildren();
    jobs.replaceChildren();
    for (const [platform, name] of Object.entries(names)) {
      const setting = snapshot.settings[platform];
      const row = element("div", "", "publishing-row");
      const copy = element("div");
      const matching = connections?.accounts.filter(account => account.platform === platform);
      const account = setting.label || (matching?.length === 1 ? matching[0].label : "");
      copy.append(element("strong", name), element("p",
        (setting.enabled ? "Enabled" : "Off") + (account ? " · " + account : "") +
        (platform === "youtube" && setting.enabled ? " · " + setting.visibility : ""), "hint"));
      row.append(copy);
      let visibility;
      if (platform === "youtube" && !setting.enabled) {
        const label = element("label", "Visibility ", "publishing-visibility");
        visibility = element("select");
        for (const value of ["private", "unlisted", "public"]) {
          const option = element("option", value[0].toUpperCase() + value.slice(1));
          option.value = value;
          visibility.append(option);
        }
        label.append(visibility);
        row.append(label);
      }
      const toggle = element("button", setting.enabled ? "Disable " + name : "Enable " + name, "btn");
      toggle.type = "button";
      toggle.disabled = !setting.enabled && (!snapshot.configured || connections?.overLimit === true);
      toggle.addEventListener("click", () => {
        const enabled = !setting.enabled;
        const destination = name + (visibility ? " (" + visibility.value + ")" : "");
        if (enabled && !window.confirm("Enable automatic posting of future TikTok uploads to " + destination + "?")) return;
        void request({ action: "settings", platform, enabled, visibility: visibility?.value });
      });
      row.append(toggle);
      controls.append(row);
    }

    if (!snapshot.jobs.length) {
      jobs.append(element("p", "No cross-posts yet.", "hint"));
      return;
    }
    for (const job of snapshot.jobs) {
      const card = element("article", "", "publishing-job");
      const source = element("a", job.caption?.split(/\r?\n/)[0]?.slice(0, 100) || "TikTok " + job.id);
      if (/^https:\/\/www\.tiktok\.com\/@repsscentral_\/video\/\d+$/.test(job.url)) source.href = job.url;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      card.append(source);
      for (const [platform, target] of Object.entries(job.targets)) {
        const row = element("div", "", "publishing-outcome");
        row.append(element("strong", names[platform]),
          element("span", stateNames[target.status] || target.status, "hint"));
        if (target.link) {
          try {
            const link = new URL(target.link);
            if (link.protocol === "https:" && !link.username && !link.password &&
                /(?:^|\.)(?:youtube\.com|youtu\.be|instagram\.com)$/.test(link.hostname)) {
              const view = element("a", "Open post");
              view.href = link.href;
              view.target = "_blank";
              view.rel = "noopener noreferrer";
              row.append(view);
            }
          } catch {}
        }
        if (target.error) row.append(element("span", target.error, "hint"));
        if (target.retryable) {
          const retry = element("button", "Retry", "btn");
          retry.type = "button";
          retry.setAttribute("aria-label", "Retry " + names[platform] + " for TikTok " + job.id);
          retry.addEventListener("click", () => void request({ action: "retry", id: job.id, platform }));
          row.append(retry);
        }
        card.append(row);
      }
      jobs.append(card);
    }
  }

  async function request(body, withAccounts = false, quiet = false) {
    const admin = auth.currentUser;
    if (!admin || busy) return;
    busy = true;
    if (!quiet) status.textContent = "Checking publishing…";
    try {
      const response = await fetchWithoutRedirect("/api/tiktok-publishing" + (withAccounts ? "?accounts=1" : ""), {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + await admin.getIdToken(), ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      const data = await response.json();
      if (auth.currentUser !== admin) return;
      if (!response.ok) throw new Error(data.error || "Couldn’t check publishing.");
      snapshot = data;
      if (data.connections) connections = data.connections;
      render();
      status.textContent = !data.configured ? "Set ZERNIO_API_KEY in Cloudflare Preview to connect publishing." :
        connections?.overLimit ? "Publishing requires at most two connected Zernio accounts." :
          withAccounts && !connections?.accounts.length ? "Connect YouTube or Instagram in Zernio." :
            body?.action === "settings" ? "Publishing settings saved." : "";
    } catch (error) {
      if (!quiet && auth.currentUser === admin) status.textContent = error.message || "Couldn’t check publishing.";
    } finally {
      busy = false;
    }
  }

  testButton.addEventListener("click", async () => {
    const admin = auth.currentUser;
    if (!admin || testButton.disabled) return;
    testButton.disabled = true;
    testResults.replaceChildren();
    testStatus.textContent = "Running the deployed scheduler as 21:45 UK time. This test only reads data.";
    try {
      const response = await fetchWithoutRedirect("/api/tiktok-automation-test", {
        method: "POST", headers: { Authorization: "Bearer " + await admin.getIdToken() }
      });
      const data = await response.json().catch(() => ({}));
      if (auth.currentUser !== admin) return;
      for (const stage of data.stages || []) {
        const row = element("li");
        const http = Number.isInteger(stage.httpStatus) ? " · HTTP " + stage.httpStatus : "";
        const state = typeof stage.state === "string" && stage.state ?
          stage.state[0].toUpperCase() + stage.state.slice(1) : "Unknown";
        row.append(element("strong", stage.stage + " · " + state + http, "automation-result-label"),
          element("span", stage.detail, "hint"));
        testResults.append(row);
      }
      if (!response.ok && !data.stages?.length) {
        throw new Error(data.error || "The scheduled test failed.");
      }
      const heading = data.stages?.some(stage => stage.state === "failed") ? "Scheduled test finished with errors." :
        "Scheduled test finished.";
      testStatus.textContent = heading + (data.runId ? " Run ID " + data.runId + "." : "");
    } catch (error) {
      if (auth.currentUser === admin) testStatus.textContent = error.message || "The scheduled test failed.";
    } finally {
      testButton.disabled = false;
    }
  });
  panel.querySelector("#publishing-accounts").addEventListener("click", () => void request(undefined, true));
  panel.querySelector("#publishing-refresh").addEventListener("click", () => void request({ action: "run" }));
  return {
    load: () => request(),
    check: () => snapshot?.configured ? request({ action: "run" }, false, true) : undefined,
    reset() {
      snapshot = undefined;
      connections = undefined;
      controls.replaceChildren();
      jobs.replaceChildren();
      status.textContent = "";
      testStatus.textContent = "";
      testResults.replaceChildren();
    }
  };
}
