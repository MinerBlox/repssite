const tutorialSteps = [
  {
    number: 3,
    title: "Customise item.",
    subtext: "Choose size and style under the price.",
    image: "https://github.com/MinerBlox/repssite/blob/main/systemimages/tutorial/step3.png?raw=true",
    alt: "Customise item tutorial step"
  },
  {
    number: 4,
    title: "Add item to cart",
    subtext: "Fill in information and check out to order item.",
    image: "https://github.com/MinerBlox/repssite/blob/main/systemimages/tutorial/step4.png?raw=true",
    alt: "Add item to cart tutorial step"
  },
  {
    number: 5,
    title: "Check item QCs",
    subtext: "When the item arrives, check QCs (sorry I had to use another item due to lack of time)",
    image: "https://github.com/MinerBlox/repssite/blob/main/systemimages/tutorial/step5.png?raw=true",
    alt: "Check item QCs tutorial step"
  },
  {
    number: 6,
    title: "Ship items",
    subtext: "Rehearse haul to save on shipping. Pick cheapest air-freight line.",
    image: "https://github.com/MinerBlox/repssite/blob/main/systemimages/tutorial/step6.png?raw=true",
    alt: "Ship items tutorial step"
  }
];

const stepTwoImage = "https://github.com/MinerBlox/repssite/blob/main/systemimages/tutorial/step2.png?raw=true";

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

  box.classList.toggle("wide", /^step[2-6]$/.test(modalStep));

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
      <p style="text-align:center;font-size:12px;color:var(--muted);margin-bottom:16px">Still confused? Follow our tutorial.</p>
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
        <button type="button" class="done-cta" onclick="goToStep('step2')">Next Step</button>
        <div class="step-progress-note">You're <span>1/6</span> of the way to your future hauls! 🚀</div>
      </div>
    `;
  } else if (/^step[2-6]$/.test(modalStep)) {
    const number = Number(modalStep.slice(4));
    const step = number === 2 ? {title:"Browse our spreadsheet",subtext:"Pick an item and open the link in your browser.",image:stepTwoImage,alt:"Browse spreadsheet tutorial step"} : tutorialSteps.find(item => item.number === number);
    content.innerHTML = `
      <div style="animation:rc-fadein 0.4s ease">
        <div class="progress-bar"><div class="progress-bar-inner">
          ${Array.from({length:6},(_,i)=>`<div class="progress-segment ${i<number?"done":""}"></div>`).join("")}
        </div><span class="progress-label">${number} / 6</span></div>
        <div class="step-badge">STEP ${number}</div>
        <h2 class="step-title">${step.title}</h2>
        <p style="margin:-12px 0 14px;color:var(--muted);font-size:13px;line-height:1.45">${step.subtext}</p>
        <div class="yt-embed" style="background:var(--surface2)"><img src="${step.image}" alt="${step.alt}" style="display:block;width:100%;height:100%;object-fit:contain"></div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <button type="button" class="done-cta" style="background:var(--surface2);color:var(--text);box-shadow:none;border:1px solid var(--border)" onclick="goToStep('step${number-1}')">Previous Step</button>
          <button type="button" class="done-cta" onclick="goToStep('${number===6?"done":"step"+(number+1)}')">Next Step</button>
        </div>
        <div class="step-progress-note">You're <span>${number}/6</span> of the way to your future hauls!</div>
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
