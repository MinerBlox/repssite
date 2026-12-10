const KAKOBUY_LINK = "https://ikako.vip/r/dt3b3";
/* ── MODAL ── */
let modalStep = "intro";
let step1Done = false;
let step2Done = false;
const dismissalKey = "rc-kakobuy-tutorial-dismissed-v1";
const isPhone = () => matchMedia("(max-width: 820px)").matches && (matchMedia("(pointer: coarse)").matches || /Android|iPhone|iPod|Mobile/i.test(navigator.userAgent));
const popupPage = document.body.dataset.tutorialPage;
function rememberTutorialDismissal() {
  if (isPhone()) { try { localStorage.setItem(dismissalKey, "1"); } catch {} }
}
function shouldAutoShowTutorial() {
  const params = new URLSearchParams(location.search);
  if (params.get("tutorial") === "1") return true;
  if (params.get("noPopup") === "1") return false;
  if (!isPhone()) return true;
  try { return localStorage.getItem(dismissalKey) !== "1"; } catch { return true; }
}
function closeModal() {
  const overlay = document.getElementById("modal-overlay");
  if (overlay) { overlay.style.display = "none"; document.getElementById("modal-content").replaceChildren(); }
  rememberTutorialDismissal();
  document.dispatchEvent(new Event("rc-tutorial-closed"));
}

function skipTutorial() { closeModal(); if (popupPage === "home") location.href = "/selection.html"; }
function openTutorial() {
  modalStep = "intro";
  step1Done = false;
  step2Done = false;
  renderModal();
  const overlay = document.getElementById("modal-overlay");
  if (overlay) overlay.style.display = "flex";
}

function goToStep(next) {
  const content = document.getElementById("modal-content");
  if (!content) return;
  content.classList.add("fading");
  setTimeout(() => {
    if (document.getElementById("modal-overlay").style.display !== "flex") { content.classList.remove("fading"); return; }
    modalStep = next;
    renderModal();
    content.classList.remove("fading");
  }, 350);
}

function checkStep1(checked) {
  step1Done = checked;
  renderModal();
  if (checked) setTimeout(() => goToStep("step2"), 600);
}

function checkStep2(checked) {
  step2Done = checked;
  renderModal();
  if (checked) setTimeout(() => goToStep("done"), 600);
}

function renderModal() {
  const content = document.getElementById("modal-content");
  const box = document.getElementById("modal-box");
  if (!content || !box) return;

  const isIntro = modalStep === "intro";
  const isDone = modalStep === "done";
  document.querySelector(".modal-close")?.classList.toggle("rc-visible", isIntro);
  const tutorialClose = document.getElementById("tutorial-close-link");
  if (tutorialClose) tutorialClose.hidden = isIntro || isDone;

  box.classList.toggle("wide", modalStep === "step2");

  if (modalStep === "intro") {
    content.innerHTML = `
      <div style="text-align:center;margin-bottom:20px">
        <div class="modal-intro-badge">✦ REPSCENTRAL x KAKOBUY</div>
        <h2 class="modal-title">GET <span>$15 OFF</span> SHIPPING + <span>$400 COUPONS</span></h2>
        <p class="modal-sub">in 3 simple steps...</p>
      </div>
      <div class="intro-steps">
        ${[["🛍️","SIGN UP TO KAKOBUY"],["🛒","BROWSE SPREADSHEET"],["📦","SHIP YOUR HAUL!"]].map(([emoji,label],i)=>`
          <div class="intro-step" style="animation-delay:${i*0.08}s">
            <div class="intro-step-emoji">${emoji}</div>
            <div class="intro-step-label">${label}</div>
            <div class="intro-step-num">${i+1}</div>
          </div>
        `).join("")}
      </div>
      <p style="text-align:center;font-size:12px;color:var(--muted);margin-bottom:16px">Still confused? Watch our tutorial.</p>
      <button class="modal-cta" onclick="goToStep('step1')">
        <div class="modal-cta-left">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity:0.8"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          <div class="modal-cta-info">
            <div class="title">START TUTORIAL</div>
            <div class="sub">Learn everything in 2 minutes — completely free.</div>
          </div>
        </div>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
      </button>
      <button class="modal-dismiss" onclick="skipTutorial()">${popupPage === "videos" ? "Skip to videos" : popupPage === "home" ? "Skip to spreadsheet" : "Skip to spreadsheet"}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
      <div class="modal-counter"><div><div class="counter-label">KakoBuy welcome offer</div><div class="counter-number">$15 off shipping</div><div class="counter-sub">+ <span style="color:#4da6ff;font-weight:700">$400 coupons</span> · offer terms apply</div></div></div>
    `;
  } else if (modalStep === "step1") {
    content.innerHTML = `
      <div style="animation:rc-fadein 0.4s ease">
        <div class="progress-bar">
          <div class="progress-bar-inner">
            <div class="progress-segment done"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
          </div>
          <span class="progress-label">1 / 6</span>
        </div>
        <div class="step-badge">STEP 1</div>
        <h2 class="step-title">First, sign up to KakoBuy.</h2>
        <a href="${KAKOBUY_LINK}" target="_blank" rel="noopener noreferrer" class="step-link">
          <div class="step-link-left">
            <span style="font-size:20px">🛍️</span>
            <div>
              <div class="title">SIGN UP TO KAKOBUY</div>
              <div class="sub">(includes $15 off shipping + $400 coupons)</div>
            </div>
          </div>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="opacity:0.8"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
        </a>
        <div class="checkbox-row" onclick="checkStep1(${!step1Done})">
          <div class="checkbox-box ${step1Done ? "checked" : ""}">
            ${step1Done ? `<svg width="10" height="8" viewBox="0 0 10 8" fill="none"><path d="M1 4L3.5 6.5L9 1" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>` : ""}
          </div>
          <span class="checkbox-label ${step1Done ? "checked" : ""}">I've done this ✓</span>
        </div>
        <div class="step-progress-note">You're <span>1/6</span> of the way to your future hauls! 🚀</div>
      </div>
    `;
  } else if (modalStep === "step2") {
    content.innerHTML = `
      <div style="animation:rc-fadein 0.4s ease">
        <div class="progress-bar">
          <div class="progress-bar-inner">
            <div class="progress-segment done"></div>
            <div class="progress-segment done"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
            <div class="progress-segment"></div>
          </div>
          <span class="progress-label">2 / 6</span>
        </div>
        <div class="step-badge">STEP 2</div>
        <h2 class="step-title">Watch the quick tutorial.</h2>
        <div class="yt-embed">
          <iframe src="https://www.youtube.com/embed/XsZZQPKLChY" title="Previous agent tutorial (temporary)"
            allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>
        </div>
        <div class="checkbox-row" onclick="checkStep2(${!step2Done})">
          <div class="checkbox-box ${step2Done ? "checked" : ""}">
            ${step2Done ? `<svg width="10" height="8" viewBox="0 0 10 8" fill="none"><path d="M1 4L3.5 6.5L9 1" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>` : ""}
          </div>
          <span class="checkbox-label ${step2Done ? "checked" : ""}">I've done this ✓</span>
        </div>
        <div class="step-progress-note">You're <span>2/6</span> of the way to your future hauls! 🔥</div>
      </div>
    `;
  } else if (modalStep === "done") {
    content.innerHTML = `
      <div style="text-align:center;padding:16px 0;animation:rc-fadein 0.5s ease">
        <span class="done-emoji">🎉</span>
        <div class="modal-intro-badge">✦ TUTORIAL COMPLETE</div>
        <h2 class="modal-title" style="margin-bottom:12px">You're all set!</h2>
        <p style="font-size:14px;color:var(--muted);margin-bottom:24px">${popupPage === "videos" ? "Browse videos and find items for your next haul." : "Head over to the spreadsheet and start finding items for your next haul."}</p>
        <div class="done-bars"><div class="done-bar"></div><div class="done-bar"></div><div class="done-bar"></div></div>
        <button onclick="skipTutorial()" class="done-cta">${popupPage === "videos" ? "Go to Videos" : "Go to Spreadsheet"} →</button>
        <button class="done-close" onclick="closeModal()">Close</button>
      </div>
    `;
  }
}
const tutorialOverlay = document.getElementById("modal-overlay");
tutorialOverlay.addEventListener("click", event => { if (event.target === tutorialOverlay) closeModal(); });
document.addEventListener("keydown", event => { if (event.key === "Escape" && tutorialOverlay.style.display === "flex") closeModal(); });
if (shouldAutoShowTutorial()) openTutorial();
