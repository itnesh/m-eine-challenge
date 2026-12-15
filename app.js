import { createStore } from "./store.js";

const PEOPLE = ["Ueli", "Pirmin", "Eric", "Terry", "Markus", "Sinthu", "Matthias", "Gui", "Fabio", "Elias"];
const GAMES = ["ABCD-Jagd", "Stadt–Land–Fluss", "Stiller Held", "Dümmste Erfindung", "Draw the Picture", "Podcast", "Dingsbums"];
const CUSTOM_GAMES = ["Live-Cooking", "Dümmste Erfindung", "Draw the Picture", "Podcast", "Dingsbums"];
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVW".split("");
const SESSION_KEY = "m-eine-challenge-user-v5";
const TEAM_KEY = "m-eine-challenge-team-v5";

const app = document.querySelector("#app");
const loginScreen = document.querySelector("#login-screen");
let state = freshState();
let store = null;
let connected = false;
let unsubscribe = null;
let teamCode = readTeamCode();
const userStorage = new URLSearchParams(location.search).has("mock") ? sessionStorage : localStorage;
let currentUser = safeGet(userStorage, SESSION_KEY) || "";
let activeView = "home";
let inGame = false;
let localTerms = {};
let localTermTimes = {};
let localAbcdTerms = {};
let localAbcdTimes = {};
let localRoundId = "";
let timerHandle = null;
let lastRenderedKey = "";
let draftTimer = null;
const remoteMode = true;

function safeGet(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}

function safeSet(storage, key, value) {
  try { value === null ? storage.removeItem(key) : storage.setItem(key, value); } catch { /* ignore */ }
}

function readTeamCode() {
  const params = new URLSearchParams(location.search);
  const fromUrl = params.get("team");
  if (fromUrl) {
    safeSet(localStorage, TEAM_KEY, fromUrl.trim());
    params.delete("team");
    const query = params.toString();
    history.replaceState(null, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
  }
  return safeGet(localStorage, TEAM_KEY) || "";
}

function freshState() {
  return {
    version: 1,
    members: {},
    history: [],
    current: {
      id: `week-${Date.now()}`,
      date: today(),
      game: "ABCD-Jagd",
      host: "Ueli",
      phase: "lobby",
      letters: [],
      letter: null,
      categories: ["Stadt", "Land", "Fluss"],
      startedAt: null,
      endedAt: null,
      finisher: null,
      drafts: {},
      reviews: {},
      votes: {},
      tieCandidates: [],
      results: null,
      entries: {},
      verdict: {},
      pick: null,
      participants: null,
      secret: { sentence: "", variant: "" },
      drawings: {},
      draw: { game: null, host: null }
    }
  };
}

function normalizeState(data) {
  const base = freshState();
  const next = { ...base, ...(data || {}) };
  next.members = next.members || {};
  next.history = Array.isArray(next.history) ? next.history : [];
  next.current = { ...base.current, ...(next.current || {}) };
  ["drafts", "reviews", "votes", "entries", "verdict", "drawings"].forEach(key => { next.current[key] = next.current[key] || {}; });
  next.current.draw = next.current.draw || { game: null, host: null };
  next.current.secret = next.current.secret || { sentence: "", variant: "" };
  return next;
}

function deepMerge(target, patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== "object" || Array.isArray(target[key])) target[key] = {};
      deepMerge(target[key], value);
    } else target[key] = value;
  }
  return target;
}

// Fehler beim Lesen (Verbindungsaufbau): falscher Teamcode -> zurück zum Login
function reportError(error) {
  console.error(error);
  if (error?.code === "permission-denied") {
    showToast("Teamcode ungültig");
    resetTeam();
    return;
  }
  showToast("Verbindungsproblem – bitte Seite neu laden");
}

// Fehler beim Schreiben: nie ausloggen, nur melden
function reportWriteError(error) {
  console.error(error);
  showToast(error?.code === "permission-denied" ? "Speichern abgelehnt – bitte Spielleitung informieren" : "Speichern fehlgeschlagen – bitte nochmals versuchen");
}

// Ganze Zustandsänderung als Transaktion (Spielleitung, Phasenwechsel)
function mutate(mutator) {
  if (!store) return;
  store.transact(raw => {
    const next = normalizeState(raw);
    if (mutator(next) === false) return false;
    Object.keys(raw).forEach(key => delete raw[key]);
    Object.assign(raw, next);
  }).catch(reportWriteError);
}

// Kleine Feld-Updates (Eingaben, Stimmen, Präsenz)
function syncPatch(patch, { rerender = true } = {}) {
  if (!store) return;
  state = normalizeState(deepMerge(structuredClone(state), patch));
  if (rerender) render();
  store.patch(patch).catch(reportWriteError);
}

function renderKey() {
  return `${state.current.id}|${state.current.phase}|${state.current.game}|${state.current.letter}|${(state.current.letters || []).join("")}`;
}

function noteRoundStart() {
  if (state.current.phase === "play" && ["ABCD-Jagd", "Stadt–Land–Fluss"].includes(state.current.game) && !localRoundStart[state.current.id]) localRoundStart[state.current.id] = Date.now();
}

function onRemoteState(data) {
  if (document.querySelector("#draw-canvas") && state.current.phase === "play") storeLocalCanvas();
  state = normalizeState(data);
  connected = true;
  noteRoundStart();
  trackPhase();
  const typing = document.activeElement?.matches("[data-term-cat],[data-abcd-term],#new-category,[data-keep-focus]");
  const drawingNow = state.current.game === "Draw the Picture" && state.current.phase === "play" && document.querySelector("#draw-canvas");
  if ((typing || canvasBusy() || drawingNow) && renderKey() === lastRenderedKey) return;
  if (Date.now() < wheelBusyUntil && renderKey() === lastRenderedKey) { clearTimeout(wheelRenderTimer); wheelRenderTimer = setTimeout(render, wheelBusyUntil - Date.now() + 50); return; }
  render();
}

async function connect() {
  unsubscribe?.();
  connected = false;
  if (!teamCode) return renderLogin();
  try {
    store = await createStore(teamCode, freshState);
    const offState = store.subscribe(onRemoteState, reportError);
    unsubscribe = () => { offState?.(); };
    if (currentUser) markPresent(currentUser);
  } catch (error) {
    reportError(error);
  }
}

function resetTeam() {
  unsubscribe?.();
  unsubscribe = null;
  store = null;
  connected = false;
  teamCode = "";
  safeSet(localStorage, TEAM_KEY, null);
  render();
}

setInterval(() => { if (currentUser && store) markPresent(currentUser); }, 5 * 60 * 1000);


function today() {
  return new Date().toISOString().slice(0, 10);
}

function formatDate(value) {
  return new Intl.DateTimeFormat("de-CH", { day: "2-digit", month: "long", year: "numeric" }).format(new Date(`${value}T12:00:00`));
}

function formatWeekRange(value = today()) {
  const date = new Date(`${value}T12:00:00`);
  const monday = new Date(date);
  monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const shortYear = String(sunday.getFullYear()).slice(-2);
  const start = monday.getMonth() === sunday.getMonth()
    ? `${monday.getDate()}.`
    : `${monday.getDate()}.${monday.getMonth() + 1}.`;
  return `${start}–${sunday.getDate()}.${sunday.getMonth() + 1}.${shortYear}`;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>'"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]);
}

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function initials(name) {
  return name.slice(0, 2).toUpperCase();
}

// Wer in der laufenden Runde (ABCD/SLF) etwas eingegeben hat
function roundPlayers() {
  return PEOPLE.filter(person => Object.values(state.current.drafts[person]?.terms || {}).some(value => String(value || "").trim()));
}

function playerNames() {
  return PEOPLE;
}

function isHost() {
  return currentUser === state.current.host;
}

function phaseLabel() {
  return ({ lobby: "Warteraum", play: "Läuft gerade", vote: "Abstimmung", review: "Auswertung", results: "Resultate", draw: "Auslosung" })[state.current.phase] || "Diese Woche";
}

function showToast(message) {
  const toast = document.querySelector("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2400);
}

function markPresent(name) {
  syncPatch({ members: { [name]: { lastSeen: Date.now() } } }, { rerender: false });
}

function activePeople() {
  const cutoff = Date.now() - 1000 * 60 * 60;
  return PEOPLE.filter(person => (state.members[person]?.lastSeen || 0) > cutoff);
}

function login(name) {
  currentUser = name;
  safeSet(userStorage, SESSION_KEY, name);
  safeSet(userStorage, "m-eine-challenge-last-activity", String(Date.now()));
  markPresent(name);
  loginScreen.classList.add("hidden");
  render();
}

function logout() {
  currentUser = "";
  safeSet(userStorage, SESSION_KEY, null);
  inGame = false;
  render();
}

function renderLogin() {
  const grid = document.querySelector("#login-grid");
  const title = document.querySelector("#login-title");
  const intro = document.querySelector("#login-intro");
  if (!teamCode) {
    title.textContent = "Teamcode";
    intro.textContent = "Gib den Teamcode ein, den du von der Spielleitung erhalten hast.";
    grid.innerHTML = `<form class="team-form" id="team-form"><input id="team-input" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Teamcode" required><button class="button primary" type="submit">Weiter</button></form>`;
    return;
  }
  title.textContent = "Wer bist du?";
  intro.textContent = "Wähle deinen Namen. So weiss die Challenge, wer spielt und wer diese Woche leitet.";
  grid.innerHTML = connected ? PEOPLE.map(person => `
    <button class="login-person ${person === state.current.host ? "host" : ""}" type="button" data-login="${esc(person)}">
      <span class="avatar">${esc(initials(person))}</span><span>${esc(person)}</span>
    </button>`).join("") + `<button class="login-reset" type="button" data-team-reset>Anderen Teamcode verwenden</button>` : `<p class="login-wait">Verbinde mit dem Team …</p>`;
}

document.querySelector("#login-grid").addEventListener("click", event => {
  const button = event.target.closest("[data-login]");
  if (button) login(button.dataset.login);
  if (event.target.closest("[data-team-reset]")) resetTeam();
});

document.querySelector("#login-grid").addEventListener("submit", event => {
  event.preventDefault();
  const value = document.querySelector("#team-input")?.value.trim();
  if (!value) return;
  teamCode = value;
  safeSet(localStorage, TEAM_KEY, value);
  render();
  connect();
});

document.querySelectorAll("[data-nav]").forEach(button => {
  button.addEventListener("click", () => {
    activeView = button.dataset.nav;
    inGame = false;
    render();
  });
});

document.querySelector("#user-area").addEventListener("click", event => {
  if (event.target.closest("[data-logout]")) logout();
});

function renderHeader() {
  document.querySelectorAll(".nav-link").forEach(link => link.classList.toggle("active", link.dataset.nav === activeView));
  document.querySelector("#user-area").innerHTML = currentUser ? `
    <button class="user-pill" type="button" data-logout title="Abmelden">
      <span class="avatar">${esc(initials(currentUser))}</span><span>${esc(currentUser)}</span><i class="online-dot"></i>
    </button>` : "";
}

function render() {
  clearInterval(timerHandle);
  renderHeader();
  lastRenderedKey = renderKey();
  if (!currentUser || !teamCode || !connected) {
    renderLogin();
    loginScreen.classList.remove("hidden");
    app.innerHTML = "";
    return;
  }
  loginScreen.classList.add("hidden");
  if (activeView === "leaderboard") renderLeaderboardPage();
  else if (activeView === "history") renderHistoryPage();
  else if (activeView === "rules") renderRulesPage();
  else if (activeView === "events") renderEventsPage();
  else if (inGame) renderGame();
  else renderHome();
  startVisibleTimer();
  mountCanvas();
  mountWheels();
}

function renderHome() {
  const online = activePeople();
  const phase = state.current.phase;
  const actionLabel = phase === "lobby" ? (isHost() ? "Challenge als Spielleitung öffnen" : "Warteraum öffnen") : "Zur laufenden Challenge";
  app.innerHTML = `
    <section class="hero-week panel">
      <div>
        <p class="eyebrow">${formatWeekRange(state.current.date) === formatWeekRange(today()) ? "DIESE WOCHE" : state.current.date > today() ? "NÄCHSTE WOCHE" : "WOCHE"} · ${formatWeekRange(state.current.date)}</p>
        <h1 class="week-line"><span class="game-name">${esc(state.current.game)}</span><small>von ${esc(state.current.host)}</small></h1>
        <p class="lead">${phase === "lobby" ? "Alle loggen sich ein. Sobald das Team bereit ist, startet die Spielleitung die Challenge für alle gleichzeitig." : "Die Challenge ist bereits geöffnet. Steig direkt wieder ein."}</p>
        <div class="button-row"><button class="button primary large" type="button" data-action="enter-game">${actionLabel}</button></div>
        <div class="status-strip">
          <span class="status-chip ${phase === "play" ? "live" : "wait"}">${phaseLabel()}</span>
          <span class="status-chip"><i class="online-dot"></i>${online.length} von ${PEOPLE.length} eingeloggt</span>
          <span class="status-chip ${connected ? "live" : ""}">${connected ? (store?.mode === "mock" ? "Testmodus (lokal)" : "Live verbunden") : "Verbinde …"}</span>
          <span class="status-chip">Eine Challenge pro Woche</span>
        </div>
      </div>
      <aside class="host-card">
        <div class="host-avatar">${esc(initials(state.current.host))}</div>
        <span>Spielleitung</span><strong>${esc(state.current.host)}</strong>
        <p>Nur die Spielleitung kann starten, bewerten und die Resultate abschliessen.</p>
      </aside>
    </section>
    <div class="section-heading"><div><p class="eyebrow">TEAM</p><h2>Wer ist schon da?</h2></div><p>Jede Person spielt mit dem eigenen Login. Über den Team-Server werden alle Geräte sofort synchronisiert.</p></div>
    ${renderPeopleGrid(online)}
    ${phase === "lobby" && state.history.length === 0 ? renderFirstWeekSetup() : ""}`;
}

function renderPeopleGrid(online = activePeople()) {
  return `<div class="people-grid">${PEOPLE.map(person => `
    <div class="person-tile ${online.includes(person) ? "online" : "offline"}">
      <span class="avatar">${esc(initials(person))}</span><span>${esc(person)}${person === state.current.host ? " · Leitung" : ""}</span><i class="presence"></i>
    </div>`).join("")}</div>`;
}

function renderFirstWeekSetup() {
  return `<div class="section-heading"><div><p class="eyebrow">ERSTE WOCHE</p><h2>Startkonfiguration</h2></div><div class="setup-fields"><label>Spiel dieser Woche
    <select data-action="change-current-game">${GAMES.map(game => `<option ${game === state.current.game ? "selected" : ""}>${game}</option>`).join("")}</select>
  </label><label>Spielleitung
    <select data-action="change-current-host">${PEOPLE.map(person => `<option ${person === state.current.host ? "selected" : ""}>${person}</option>`).join("")}</select>
  </label></div></div>`;
}

app.addEventListener("click", event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (!action) return;
  if (action === "enter-game") { inGame = true; render(); }
  if (action === "back-home") { inGame = false; render(); }
  if (action === "start-abcd") startAbcd();
  if (action === "add-category") addCategory();
  if (action === "remove-category") removeCategory(event.target.closest("[data-index]").dataset.index);
  if (action === "draw-letter") drawSlfLetter();
  if (action === "start-slf") startSlf();
  if (action === "start-hero") startHero();
  if (action === "vote-hero") voteHero(event.target.closest("[data-person]").dataset.person);
  if (action === "close-hero") closeHeroVote();
  if (action === "tie-winner") finishHero(event.target.closest("[data-person]").dataset.person);
  if (action === "review-score") updateMatrixScore(event.target.closest("[data-review-game]"));
  if (action === "confirm-round") confirmCompletedRound();
  if (action === "calculate-results") calculateResults();
  if (action === "open-draw") mutate(next => { next.current.phase = "draw"; });
  if (action === "draw-game") drawNext("game");
  if (action === "draw-host") drawNext("host");
  if (action === "save-next-week") saveNextWeek();
  handleCustomAction(action, event);
});

app.addEventListener("change", event => {
  if (event.target.matches("[data-action='change-current-game']")) {
    mutate(next => {
      next.current.game = event.target.value;
      next.current.categories = ["Stadt", "Land", "Fluss"];
      next.current.letter = null;
    });
  }
  if (event.target.matches("[data-action='change-current-host']")) {
    mutate(next => {
      if (next.history.length || next.current.phase !== "lobby") return false;
      next.current.host = event.target.value;
    });
  }
  if (event.target.matches("[data-next-host]")) {
    const person = event.target.dataset.nextHost;
    mutate(next => {
      const fallback = PEOPLE.filter(name => name !== next.current.host);
      const pool = Array.isArray(next.current.draw.hostPool) ? [...next.current.draw.hostPool] : fallback;
      next.current.draw.hostPool = event.target.checked ? [...new Set([...pool, person])] : pool.filter(name => name !== person);
      if (!next.current.draw.hostPool.includes(next.current.draw.host)) next.current.draw.host = null;
    });
  }
});

app.addEventListener("input", event => {
  if (event.target.matches("[data-abcd-term]")) {
    const letter = event.target.dataset.abcdTerm;
    localAbcdTerms[letter] = event.target.value;
    if (event.target.value.trim() && !localAbcdTimes[letter]) localAbcdTimes[letter] = roundElapsedMs();
    if (!event.target.value.trim()) delete localAbcdTimes[letter];
    saveAbcdDraft(false);
    updateRoundConfirmButton();
    return;
  }
  if (!event.target.matches("[data-term-cat]")) return;
  const category = event.target.dataset.termCat;
  localTerms[category] = event.target.value;
  if (event.target.value.trim() && !localTermTimes[category]) localTermTimes[category] = roundElapsedMs();
  if (!event.target.value.trim()) delete localTermTimes[category];
  saveSlfDraft(false);
  updateRoundConfirmButton();
});

app.addEventListener("keydown", event => {
  if (event.key === "Enter" && event.target.id === "new-category") {
    event.preventDefault();
    addCategory();
  }
  if ((event.key === "Enter" || event.key === "Tab") && event.target.matches("[data-abcd-term],[data-term-cat]")) {
    if (roundInputsComplete()) {
      event.preventDefault();
      confirmCompletedRound();
    }
  }
});

function roundInputsComplete() {
  if (state.current.game === "ABCD-Jagd") return state.current.letters.every(letter => localAbcdTerms[letter]?.trim());
  if (state.current.game === "Stadt–Land–Fluss") return state.current.categories.every(category => localTerms[category]?.trim());
  return false;
}

function updateRoundConfirmButton() {
  const button = document.querySelector("[data-action='confirm-round']");
  if (button) button.disabled = !roundInputsComplete();
}

function confirmCompletedRound() {
  if (state.current.phase !== "play" || !roundInputsComplete()) return;
  if (state.current.game === "ABCD-Jagd") saveAbcdDraft(true);
  if (state.current.game === "Stadt–Land–Fluss") saveSlfDraft(true);
}

function renderGame() {
  const phase = state.current.phase;
  if (CUSTOM_GAMES.includes(state.current.game) && phase !== "results" && phase !== "draw") return renderCustomGame();
  if (phase === "lobby") renderLobby();
  else if (phase === "play") renderPlay();
  else if (phase === "review") renderReview();
  else if (phase === "results") renderResults();
  else renderDraw();
}

function shareHint() {
  if (!isHost() || !["review", "results", "draw"].includes(state.current.phase)) return "";
  return `<div class="share-hint"><strong>📺 Jetzt Bildschirm teilen</strong><span>Zeige dem Team ab hier ${state.current.phase === "draw" ? "die Auslosung für nächste Woche" : state.current.phase === "review" ? "die Auswertung bzw. den Vergleich" : "das Resultat"}.</span></div>`;
}

function gameTop(label, title) {
  return `${shareHint()}<div class="game-top"><div><p class="eyebrow">${esc(label)}</p><h2>${esc(title)}</h2><span class="role-badge">${isHost() ? "Du bist die Spielleitung" : `Spielleitung: ${esc(state.current.host)}`}</span></div><button class="button ghost" type="button" data-action="back-home">Zur Startseite</button></div>`;
}

function renderLobby() {
  if (state.current.game === "Stadt–Land–Fluss") renderSlfLobby();
  else if (state.current.game === "Stiller Held") renderHeroLobby();
  else renderAbcdLobby();
}

function renderAbcdLobby() {
  const onlinePlayers = playerNames().filter(person => activePeople().includes(person));
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("ABCD-JAGD · WARTERAUM", "Drei Buchstaben. Drei Gegenstände. Los!")}
    <p class="rule-note">Alle schreiben je einen passenden Gegenstand zu den drei Buchstaben auf. Tastaturtasten zählen nicht. Sobald die erste Person alle drei Begriffe hat, endet die Sammelzeit.</p>
    <div class="section-heading"><div><h3>${onlinePlayers.length} von ${playerNames().length} Spielenden bereit</h3></div><p>Auch die Spielleitung spielt mit. Die Buchstaben erscheinen beim Start gleichzeitig auf allen Geräten.</p></div>
    ${renderPeopleGrid(activePeople())}
    <div class="section-heading"><div><p class="eyebrow">START</p><h2>${isHost() ? "Bereit, wenn ihr es seid" : `Warte auf ${esc(state.current.host)}`}</h2></div>
      ${isHost() ? `<button class="button primary large" type="button" data-action="start-abcd">3 Buchstaben anzeigen & starten</button>` : ""}
    </div>
  </section>`;
}

function startAbcd() {
  if (!isHost()) return;
  mutate(next => {
    next.current.letters = shuffle("ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")).slice(0, 3);
    next.current.startedAt = Date.now();
    next.current.endedAt = null;
    next.current.phase = "play";
    next.current.drafts = {};
    next.current.reviews = {};
  });
}

function renderPlay() {
  if (state.current.game === "Stadt–Land–Fluss") renderSlfPlay();
  else if (state.current.game === "Stiller Held") renderHeroPlay();
  else renderAbcdPlay();
}

function renderAbcdPlay() {
  if (localRoundId !== state.current.id) {
    localRoundId = state.current.id;
    localAbcdTerms = {};
    localAbcdTimes = {};
  }
  const draft = state.current.drafts[currentUser] || {};
  localAbcdTerms = { ...(draft.terms || {}), ...localAbcdTerms };
  localAbcdTimes = { ...(draft.termTimes || {}), ...localAbcdTimes };
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("ABCD-JAGD · LIVE", "Finde drei Gegenstände")}
    <div class="letter-row">${state.current.letters.map(letter => `<div class="big-letter">${esc(letter)}</div>`).join("")}</div>
    <div class="game-clock"><strong class="clock-value" data-clock>00:00.0</strong><span class="clock-label">seit dem Start</span></div>
    <p class="rule-note">Schreibe die drei Gegenstände auf. Erst mit Enter, Tab oder dem Fertig-Button stoppst du die Runde für alle.</p>
    <div class="word-grid">${state.current.letters.map(letter => `<label class="word-card"><span class="capture-letter">${esc(letter)}</span><input autocomplete="off" data-abcd-term="${esc(letter)}" value="${esc(localAbcdTerms[letter] || "")}" placeholder="Gegenstand mit ${esc(letter)}"><small>Ein konkreter Gegenstand, keine Tastaturtaste.</small></label>`).join("")}</div>
    <div class="button-row finish-row"><button class="button primary large" type="button" data-action="confirm-round" ${roundInputsComplete() ? "" : "disabled"}>Fertig – Runde stoppen</button></div>
  </section>`;
}

function saveAbcdDraft(finish) {
  clearTimeout(draftTimer);
  if (!finish) { draftTimer = setTimeout(() => saveAbcdDraftNow(false), 250); return; }
  saveAbcdDraftNow(true);
}

function saveAbcdDraftNow(finish) {
  if (state.current.phase !== "play") return;
  const draft = { terms: { ...localAbcdTerms }, termTimes: { ...localAbcdTimes }, relative: true, updatedAt: Date.now() };
  if (finish) draft.completedAt = roundElapsedMs();
  syncPatch({ current: { drafts: { [currentUser]: draft } } }, { rerender: false });
  if (finish) finishRound(draft.completedAt);
}

// Lokaler Rundenstart: Zeitpunkt, an dem dieses Gerät die laufende Runde erstmals gesehen hat
const localRoundStart = {};
function roundElapsedMs() {
  const id = state.current.id;
  if (!localRoundStart[id]) localRoundStart[id] = Date.now();
  return Date.now() - localRoundStart[id];
}

// Nur der erste "Fertig"-Klick beendet die Runde (Transaktion, kein Überschreiben)
function finishRound(elapsedMs) {
  if (!store) return;
  store.transact(raw => {
    const current = raw.current;
    if (!current || current.phase !== "play") return false;
    current.phase = "review";
    current.endedAt = Date.now();
    current.durationMs = elapsedMs;
    current.finisher = currentUser;
  }).catch(reportWriteError);
}

function renderReview() {
  if (state.current.game === "Stadt–Land–Fluss") renderSlfReview();
  else if (state.current.game === "Stiller Held") renderHeroTie();
  else renderAbcdReview();
}

function renderAbcdReview() {
  if (!isHost()) {
    app.innerHTML = `<section class="panel game-shell">${gameTop("ABCD-JAGD · AUSWERTUNG", "Die Begriffe werden verglichen")}<div class="waiting-stage"><div><div class="waiting-pulse"></div><h3>${esc(state.current.host)} prüft die Matrix</h3><p>Danach berechnet das System die Punkte nach Wertung und Geschwindigkeit.</p></div></div></section>`;
    return;
  }
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("ABCD-JAGD · AUSWERTUNG", "Kompakte Begriffsmatrix")}
    <p class="rule-note">Leere oder falsche Begriffe erhalten ×. Ein eigener korrekter Begriff erhält ✓, ein geteilter korrekter Begriff ½.</p>
    ${renderMatrixLegend()}
    <div class="review-table-wrap"><table><thead><tr><th>Person</th>${state.current.letters.map(letter => `<th>${esc(letter)}</th>`).join("")}</tr></thead><tbody>${roundPlayers().map(person => `<tr><td><strong>${esc(person)}</strong></td>${state.current.letters.map(letter => renderMatrixCell("abcd",person,letter)).join("")}</tr>`).join("")}</tbody></table></div>
    <div class="review-footer"><span></span><button class="button primary large" type="button" data-action="calculate-results">Punkte berechnen</button></div>
  </section>`;
}

function renderMatrixLegend() {
  return `<div class="matrix-legend"><span><i class="mini-score full">✓</i> voll / einzigartig</span><span><i class="mini-score shared">½</i> geteilt</span><span><i class="mini-score invalid">×</i> nein oder leer</span></div>`;
}

function matrixTerm(game, person, key) {
  return state.current.drafts[person]?.terms?.[key] || "";
}

function defaultMatrixStatus(game, person, key) {
  const term = normalizedTerm(matrixTerm(game,person,key));
  if (!term) return "invalid";
  if (game === "abcd" && !term.toLocaleUpperCase("de-CH").startsWith(key)) return "invalid";
  const matches = playerNames().filter(name => normalizedTerm(matrixTerm(game,name,key)) === term).length;
  return matches > 1 ? "shared" : "full";
}

function renderMatrixCell(game, person, key) {
  const term = matrixTerm(game,person,key) || "–";
  const status = state.current.reviews[person]?.terms?.[key] || defaultMatrixStatus(game,person,key);
  return `<td class="term-cell"><span class="term-value" title="${esc(term)}">${esc(term)}</span><div class="score-buttons">
    ${[["full","✓"],["shared","½"],["invalid","×"]].map(([value,label]) => `<button class="score-button ${value} ${status === value ? "active" : ""}" type="button" data-action="review-score" data-review-game="${game}" data-person="${esc(person)}" data-key="${esc(key)}" data-status="${value}" aria-label="${esc(person)} ${esc(key)}: ${value}">${label}</button>`).join("")}
  </div></td>`;
}

function updateMatrixScore(button) {
  if (!isHost()) return;
  syncPatch({ current: { reviews: { [button.dataset.person]: { terms: { [button.dataset.key]: button.dataset.status } } } } });
}

function renderSlfLobby() {
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("STADT–LAND–FLUSS · VORBEREITUNG", "Kategorien und Buchstabe")}
    <p class="rule-note">Stadt, Land und Fluss sind fix. Die Spielleitung ergänzt weitere Spalten und dreht den Buchstaben. X, Y und Z werden nicht verwendet.</p>
    ${isHost() ? `
      <div class="category-builder"><div><span class="field-label">Kategorien</span><div class="category-list">${state.current.categories.map((category,index) => `<span class="category-chip ${index < 3 ? "locked" : ""}">${esc(category)}${index >= 3 ? `<button type="button" data-action="remove-category" data-index="${index}" aria-label="${esc(category)} entfernen">×</button>` : ""}</span>`).join("")}</div></div>
      <div><label for="new-category">Weitere Kategorie</label><div class="input-action"><input id="new-category" maxlength="30" placeholder="z. B. Beruf"><button class="button secondary" type="button" data-action="add-category">Hinzufügen</button></div></div></div>
      <div class="letter-draw"><div class="letter-orb">${esc(state.current.letter || "?")}</div><div><h3>Buchstabenrad</h3><p>Der Buchstabe wird für alle erst beim GO sichtbar.</p><div class="button-row"><button class="button secondary" type="button" data-action="draw-letter">Buchstaben drehen</button><button class="button primary large" type="button" data-action="start-slf" ${state.current.letter ? "" : "disabled"}>GO für alle</button></div></div></div>` : `
      <div class="waiting-stage"><div><div class="waiting-pulse"></div><h3>${esc(state.current.host)} bereitet die Runde vor</h3><p>Kategorien und Buchstabe erscheinen für alle gleichzeitig, sobald es losgeht.</p></div></div>`}
  </section>`;
}

function addCategory() {
  if (!isHost()) return;
  const input = document.querySelector("#new-category");
  const value = input?.value.trim();
  if (!value) return;
  mutate(next => {
    if (!next.current.categories.some(category => category.toLowerCase() === value.toLowerCase())) next.current.categories.push(value);
  });
}

function removeCategory(index) {
  if (!isHost() || Number(index) < 3) return;
  mutate(next => next.current.categories.splice(Number(index),1));
}

function drawSlfLetter() {
  if (!isHost()) return;
  mutate(next => { next.current.letter = randomItem(LETTERS); });
}

function startSlf() {
  if (!isHost() || !state.current.letter) return;
  mutate(next => {
    next.current.phase = "play";
    next.current.startedAt = Date.now();
    next.current.endedAt = null;
    next.current.drafts = {};
    next.current.reviews = {};
  });
}

function renderHeroLobby() {
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("STILLER HELD · WARTERAUM", "Wer war diese Woche euer stiller Held?")}
    <p class="rule-note">Jede Person gibt genau eine geheime Stimme ab. Auch die Spielleitung stimmt mit. Die Person mit den meisten Stimmen erhält 6 Punkte, alle anderen 0.</p>
    <div class="section-heading"><div><h3>${activePeople().length} von ${PEOPLE.length} eingeloggt</h3></div><p>Bei einem Gleichstand entscheidet die Spielleitung zwischen den Personen mit den meisten Stimmen.</p></div>
    ${renderPeopleGrid(activePeople())}
    <div class="section-heading"><div><p class="eyebrow">START</p><h2>${isHost() ? "Abstimmung eröffnen" : `Warte auf ${esc(state.current.host)}`}</h2></div>${isHost() ? `<button class="button primary large" type="button" data-action="start-hero">Abstimmung starten</button>` : ""}</div>
  </section>`;
}

function startHero() {
  if (!isHost()) return;
  mutate(next => {
    next.current.phase = "play";
    next.current.startedAt = Date.now();
    next.current.votes = {};
    next.current.tieCandidates = [];
    next.current.results = null;
  });
}

function renderHeroPlay() {
  const selected = state.current.votes?.[currentUser] || "";
  const voteCount = Object.keys(state.current.votes || {}).length;
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("STILLER HELD · ABSTIMMUNG", "Deine Stimme zählt")}
    <p class="rule-note">Wähle genau eine Person – auch dich selbst, wenn du findest, dass du der stille Held warst. Du kannst deine Stimme bis zum Abschluss ändern.</p>
    <div class="vote-grid">${PEOPLE.map(person => `<button class="vote-card ${selected === person ? "selected" : ""}" type="button" data-action="vote-hero" data-person="${esc(person)}"><span class="avatar">${esc(initials(person))}</span><span>${esc(person)}${person === currentUser ? " · ich" : ""}</span>${selected === person ? `<span class="check">✓</span>` : ""}</button>`).join("")}</div>
    <div class="section-heading"><div><p class="eyebrow">STATUS</p><h3>${voteCount} von ${Math.max(activePeople().length, voteCount)} Stimmen abgegeben</h3></div>${isHost() ? `<button class="button primary" type="button" data-action="close-hero" ${voteCount ? "" : "disabled"}>Abstimmung schliessen</button>` : `<p>Die Resultate bleiben bis zum Abschluss geheim.</p>`}</div>
  </section>`;
}

function voteHero(person) {
  if (state.current.phase !== "play") return;
  syncPatch({ current: { votes: { [currentUser]: person } } });
}

function closeHeroVote() {
  if (!isHost()) return;
  const totals = PEOPLE.reduce((result,person) => ({ ...result, [person]: 0 }),{});
  Object.values(state.current.votes || {}).forEach(person => { if (person in totals) totals[person] += 1; });
  const max = Math.max(...Object.values(totals));
  const candidates = PEOPLE.filter(person => totals[person] === max && max > 0);
  if (candidates.length === 1) finishHero(candidates[0]);
  else mutate(next => {
    next.current.phase = "review";
    next.current.endedAt = Date.now();
    next.current.tieCandidates = candidates;
  });
}

function renderHeroTie() {
  const totals = PEOPLE.reduce((result,person) => ({ ...result, [person]: 0 }),{});
  Object.values(state.current.votes || {}).forEach(person => { if (person in totals) totals[person] += 1; });
  if (!isHost()) {
    app.innerHTML = `<section class="panel game-shell">${gameTop("STILLER HELD · STECHEN", "Gleichstand")}<div class="waiting-stage"><div><div class="waiting-pulse"></div><h3>${esc(state.current.host)} entscheidet</h3><p>Mehrere Personen haben gleich viele Stimmen erhalten.</p></div></div></section>`;
    return;
  }
  app.innerHTML = `<section class="panel game-shell">${gameTop("STILLER HELD · STECHEN", "Die Spielleitung entscheidet")}<p class="rule-note">Diese Personen haben gleich viele Stimmen. Wähle den stillen Helden dieser Woche.</p><div class="vote-grid">${state.current.tieCandidates.map(person => `<button class="vote-card" type="button" data-action="tie-winner" data-person="${esc(person)}"><span class="avatar">${esc(initials(person))}</span><span>${esc(person)}</span><strong>${totals[person]} Stimmen</strong></button>`).join("")}</div></section>`;
}

function finishHero(winner) {
  if (!isHost()) return;
  mutate(next => {
    const totals = PEOPLE.reduce((result,person) => ({ ...result, [person]: 0 }),{});
    Object.values(next.current.votes || {}).forEach(person => { if (person in totals) totals[person] += 1; });
    // Resultat: alle mit mindestens 1 Stimme (eingeloggt oder nicht), absteigend nach Stimmen
    next.current.results = PEOPLE.filter(person => totals[person] > 0 || person === winner).map(person => ({ person, points: person === winner ? 6 : 0, raw: totals[person], rank: person === winner ? 1 : 2, detail: `${totals[person]} ${totals[person] === 1 ? "Stimme" : "Stimmen"}` })).sort((a,b) => b.points-a.points || b.raw-a.raw || a.person.localeCompare(b.person));
    next.current.endedAt = Date.now();
    next.current.phase = "results";
  });
}

function renderSlfPlay() {
  const draft = state.current.drafts[currentUser]?.terms || {};
  if (localRoundId !== state.current.id) {
    localRoundId = state.current.id;
    localTerms = {};
    localTermTimes = {};
  }
  localTerms = { ...draft, ...localTerms };
  localTermTimes = { ...(state.current.drafts[currentUser]?.termTimes || {}), ...localTermTimes };
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("STADT–LAND–FLUSS · LIVE", `Buchstabe ${state.current.letter}`)}
    <div class="letter-draw"><div class="letter-orb">${esc(state.current.letter)}</div><div class="game-clock"><strong class="clock-value" data-clock>00:00.0</strong><span class="clock-label">seit dem Start</span></div></div>
    <p class="rule-note">Auch die Spielleitung spielt mit. Erst mit Enter, Tab oder dem Fertig-Button bestätigst du den letzten Begriff und stoppst die Runde.</p><div class="terms-form">${state.current.categories.map(category => `<label>${esc(category)}<input autocomplete="off" data-term-cat="${esc(category)}" value="${esc(localTerms[category] || "")}" placeholder="Begriff mit ${esc(state.current.letter)}"></label>`).join("")}</div>
    <div class="button-row finish-row"><button class="button primary large" type="button" data-action="confirm-round" ${roundInputsComplete() ? "" : "disabled"}>Fertig – Runde stoppen</button></div>
  </section>`;
}

function saveSlfDraft(finish) {
  clearTimeout(draftTimer);
  if (!finish) { draftTimer = setTimeout(() => saveSlfDraftNow(false), 250); return; }
  saveSlfDraftNow(true);
}

function saveSlfDraftNow(finish) {
  if (state.current.phase !== "play") return;
  const draft = { terms: { ...localTerms }, termTimes: { ...localTermTimes }, relative: true, updatedAt: Date.now() };
  if (finish) draft.completedAt = roundElapsedMs();
  syncPatch({ current: { drafts: { [currentUser]: draft } } }, { rerender: false });
  if (finish) finishRound(draft.completedAt);
}

function renderSlfReview() {
  if (!isHost()) {
    app.innerHTML = `<section class="panel game-shell">${gameTop("STADT–LAND–FLUSS · AUSWERTUNG", "Begriffe werden verglichen")}<div class="waiting-stage"><div><div class="waiting-pulse"></div><h3>${esc(state.current.host)} prüft die Matrix</h3><p>Einzigartige und geteilte Begriffe werden erkannt. Die Spielleitung kann jede Wertung korrigieren.</p></div></div></section>`;
    return;
  }
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("STADT–LAND–FLUSS · AUSWERTUNG", "Die gemeinsame Begriffsmatrix")}
    <p class="rule-note">Das System markiert gleiche Begriffe automatisch. Die Spielleitung korrigiert kompakt mit ✓, ½ oder ×.</p>
    ${renderMatrixLegend()}
    <div class="review-table-wrap"><table><thead><tr><th>Person</th>${state.current.categories.map(category => `<th>${esc(category)}</th>`).join("")}</tr></thead><tbody>${roundPlayers().map(person => `<tr><td><strong>${esc(person)}</strong></td>${state.current.categories.map(category => renderMatrixCell("slf",person,category)).join("")}</tr>`).join("")}</tbody></table></div>
    <div class="review-footer"><span></span><button class="button primary large" type="button" data-action="calculate-results">Punkte berechnen</button></div>
  </section>`;
}

function normalizedTerm(value) {
  return String(value || "").trim().toLocaleLowerCase("de-CH").replace(/[.!?,;:]+$/g, "");
}

function defaultTermStatus(person, category) {
  const term = normalizedTerm(state.current.drafts[person]?.terms?.[category]);
  if (!term) return "invalid";
  const matches = playerNames().filter(name => normalizedTerm(state.current.drafts[name]?.terms?.[category]) === term).length;
  return matches > 1 ? "shared" : "full";
}

function calculateResults() {
  if (!isHost()) return;
  mutate(next => {
    const round = next.current;
    const played = person => Object.values(round.drafts[person]?.terms || {}).some(value => String(value || "").trim());
    const entries = (round.game === "Stadt–Land–Fluss" ? scoreSlf(round) : scoreAbcd(round)).filter(entry => played(entry.person));
    round.results = rankEntries(entries);
    round.phase = "results";
  });
}

// Zeiten: neu relativ zum Rundenstart (ms, eigene Geräteuhr), alte Runden absolut
function relSeconds(round, person, value) {
  if (!value) return null;
  return (round.drafts[person]?.relative ? value : value - round.startedAt) / 1000;
}
function roundDuration(round) {
  const ms = round.durationMs ?? (round.endedAt - round.startedAt);
  return Math.max(ms / 1000, 1);
}

function scoreAbcd(round) {
  const duration = roundDuration(round);
  return PEOPLE.map(person => {
    let full = 0, shared = 0, speed = 0;
    round.letters.forEach(letter => {
      const status = round.reviews[person]?.terms?.[letter] || defaultMatrixStatusForRound(round,"abcd",person,letter);
      if (status === "full") full += 1;
      if (status === "shared") shared += 1;
      if (status !== "invalid") {
        const termTime = round.drafts[person]?.termTimes?.[letter];
        if (termTime) speed += Math.max(0, 1 - relSeconds(round, person, termTime)/duration) * .25;
      }
    });
    const elapsed = round.drafts[person]?.completedAt ? relSeconds(round, person, round.drafts[person].completedAt) : duration + 999;
    return { person, raw: full + shared*.5 + speed, elapsed, detail: `${full} voll · ${shared} geteilt${elapsed < duration+999 ? ` · ${formatSeconds(elapsed)}` : ""}` };
  });
}

function scoreSlf(round) {
  const duration = roundDuration(round);
  return PEOPLE.map(person => {
    let full = 0, shared = 0, speed = 0;
    round.categories.forEach(category => {
      const status = round.reviews[person]?.terms?.[category] || defaultTermStatusForRound(round,person,category);
      if (status === "full") full += 1;
      if (status === "shared") shared += 1;
      if (status !== "invalid") {
        const termTime = round.drafts[person]?.termTimes?.[category];
        if (termTime) speed += Math.max(0, 1 - relSeconds(round, person, termTime) / duration) * .5;
      }
    });
    const completedAt = round.drafts[person]?.completedAt;
    const elapsed = completedAt ? relSeconds(round, person, completedAt) : duration + 999;
    return { person, raw: full + shared*.5 + speed, elapsed, detail: `${full} voll · ${shared} geteilt${completedAt ? ` · ${formatSeconds(elapsed)}` : ""}` };
  });
}

function defaultTermStatusForRound(round, person, category) {
  const term = normalizedTerm(round.drafts[person]?.terms?.[category]);
  if (!term) return "invalid";
  const matches = PEOPLE.filter(name => normalizedTerm(round.drafts[name]?.terms?.[category]) === term).length;
  return matches > 1 ? "shared" : "full";
}

function defaultMatrixStatusForRound(round, game, person, key) {
  const term = normalizedTerm(round.drafts[person]?.terms?.[key]);
  if (!term) return "invalid";
  if (game === "abcd" && !term.toLocaleUpperCase("de-CH").startsWith(key)) return "invalid";
  const matches = PEOPLE.filter(name => normalizedTerm(round.drafts[name]?.terms?.[key]) === term).length;
  return matches > 1 ? "shared" : "full";
}

function rankEntries(entries) {
  const sorted = [...entries].sort((a,b) => b.raw - a.raw || a.elapsed - b.elapsed || a.person.localeCompare(b.person));
  let priorRaw = null;
  let priorPoints = 0;
  return sorted.map((entry,index) => {
    let points = entry.raw <= 0 ? 0 : Math.max(6-index,0);
    if (priorRaw !== null && Math.abs(entry.raw-priorRaw) < .001) points = priorPoints;
    priorRaw = entry.raw;
    priorPoints = points;
    return { ...entry, points, rank: index+1 };
  });
}

function renderResults() {
  const results = state.current.results || [];
  const top = results.filter(entry => entry.points > 0).slice(0,3);
  app.innerHTML = `<section class="panel results-hero">
    ${gameTop("RESULTAT VON HEUTE", state.current.game)}
    <div class="podium">${top.map((entry,index) => `<div class="podium-item ${["first","second","third"][index]}"><span class="podium-rank">PLATZ ${index+1}</span><span class="podium-name">${esc(entry.person)}</span><span class="podium-points">${esc(entry.points)} Punkte</span></div>`).join("")}</div>
    ${renderScoreList(results)}
    ${isHost() ? `<div class="review-footer"><span></span><button class="button primary large" type="button" data-action="open-draw">Auslosung für nächste Woche</button></div>` : `<p class="rule-note">Die Spielleitung startet gleich die Auslosung für nächste Woche.</p>`}
  </section>
  <section class="evergreen"><div class="section-heading"><div><p class="eyebrow">EVERGREEN</p><h2>Gesamtrangliste</h2></div><p>Heute ist bereits eingerechnet.</p></div>${renderScoreList(evergreenScores(true))}</section>`;
}

function renderScoreList(scores) {
  return `<div class="score-list">${scores.map((entry,index) => `<div class="score-row"><span class="rank">${String(index+1).padStart(2,"0")}</span><strong>${esc(entry.person)}<small>${esc(entry.detail || `${entry.games || 0} Spiele`)}</small></strong><span class="points">${esc(entry.points)} Pkt.</span></div>`).join("")}</div>`;
}

function evergreenScores(includeCurrent = false, filter = () => true) {
  const totals = PEOPLE.map(person => ({ person, points: 0, games: 0 }));
  state.history.filter(week => filter(week.date)).forEach(week => (week.scores || []).forEach(score => {
    const item = totals.find(total => total.person === score.person);
    if (!item) return;
    item.points += Number(score.points || 0);
    item.games += 1;
  }));
  if (includeCurrent && state.current.results && filter(state.current.date)) state.current.results.forEach(score => {
    const item = totals.find(total => total.person === score.person);
    item.points += Number(score.points || 0);
    item.games += 1;
  });
  return totals.sort((a,b) => b.points-a.points || a.person.localeCompare(b.person)).map((item,index) => ({ ...item, rank:index+1, detail:`${item.games} ${item.games === 1 ? "Spiel" : "Spiele"}` }));
}

function renderDraw() {
  const draw = state.current.draw || { game:null, host:null };
  const gameChoices = GAMES.filter(game => game !== state.current.game);
  const hostPool = Array.isArray(draw.hostPool) ? draw.hostPool : PEOPLE.filter(person => person !== state.current.host);
  app.innerHTML = `${shareHint()}<section>
    <div class="section-heading"><div><p class="eyebrow">KOMMENDE WOCHE</p><h1>Das Rad entscheidet</h1></div><p>Spiel und Spielleitung werden separat gezogen. Das aktuelle Spiel und die aktuelle Leitung pausieren eine Woche.</p></div>
    <div class="draw-grid">
      <article class="panel draw-card"><h3>Welches Spiel?</h3>${wheelHtml("game", draw.gameOptions || gameChoices)}<p class="draw-result" data-wheel-result="game">${esc(draw.game || "Noch nicht ausgelost")}</p><p class="draw-options">Zur Auswahl: ${gameChoices.map(esc).join(" · ")}</p>${isHost() ? `<button class="button secondary" type="button" data-action="draw-game">Spiel auslosen</button>` : ""}</article>
      <article class="panel draw-card"><h3>Wer leitet?</h3>${wheelHtml("host", draw.hostOptions || hostPool)}<p class="draw-result" data-wheel-result="host">${esc(draw.host || "Noch nicht ausgelost")}</p>${isHost() ? `<button class="button secondary" type="button" data-action="draw-host">Spielleitung auslosen</button>` : ""}</article>
    </div>
    ${isHost() ? `<section class="panel host-pool"><p class="eyebrow">ANWESENHEIT NÄCHSTE WOCHE</p><h3>Wer darf ausgelost werden?</h3><p>Ferien oder Abwesenheiten einfach abwählen.</p><div class="host-pool-grid">${PEOPLE.filter(person => person !== state.current.host).map(person => `<label><input type="checkbox" data-next-host="${esc(person)}" ${hostPool.includes(person) ? "checked" : ""}><span class="avatar">${esc(initials(person))}</span>${esc(person)}</label>`).join("")}</div></section><div class="button-row"><button class="button primary large" type="button" data-action="save-next-week" ${draw.game && draw.host && draw.game !== state.current.game ? "" : "disabled"}>Nächste Woche festlegen</button></div>` : `<p class="rule-note">${esc(state.current.host)} dreht die beiden Räder.</p>`}
  </section>`;
}

function drawNext(type) {
  if (!isHost() || Date.now() < wheelBusyUntil) return;
  mutate(next => {
    const choices = type === "game"
      ? GAMES.filter(game => game !== next.current.game)
      : (Array.isArray(next.current.draw.hostPool) ? next.current.draw.hostPool : PEOPLE.filter(person => person !== next.current.host));
    if (!choices.length) {
      showToast("Bitte mindestens eine Person auswählen");
      return false;
    }
    next.current.draw[type] = randomItem(choices);
    next.current.draw[`${type}Options`] = choices;
    next.current.draw[`${type}SpinAt`] = Date.now();
  });
}

// Die festgelegte Woche gilt für die nächste Woche (Abschluss erfolgt am Spieltag)
function nextWeekDate() {
  const date = new Date(`${today()}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 7);
  return date.toISOString().slice(0, 10);
}

function saveNextWeek() {
  if (!isHost() || !state.current.draw.game || !state.current.draw.host || state.current.draw.game === state.current.game) return;
  inGame = false;
  mutate(next => {
    const old = next.current;
    next.history.unshift({ id: old.id, date: today(), game: old.game, host: old.host, scores: old.results, nextGame: old.draw.game, nextHost: old.draw.host, ...(old.inventions ? { inventions: old.inventions } : {}),
      ...(["ABCD-Jagd", "Stadt–Land–Fluss"].includes(old.game) ? { letters: old.letters || [], letter: old.letter || null, categories: old.categories || [], terms: Object.fromEntries(Object.entries(old.drafts || {}).map(([person, draft]) => [person, draft.terms || {}])), reviews: Object.fromEntries((old.results || []).map(entry => [entry.person, Object.fromEntries((old.game === "ABCD-Jagd" ? old.letters : old.categories).map(key => [key, old.reviews?.[entry.person]?.terms?.[key] || (old.game === "ABCD-Jagd" ? defaultMatrixStatusForRound(old, "abcd", entry.person, key) : defaultTermStatusForRound(old, entry.person, key))]))])) } : {}),
      ...(old.game === "Dingsbums" ? { sentence: old.secret?.sentence || "", hostVariant: old.secret?.variant || "", variants: old.entries || {}, votes: old.votes || {} } : {}),
      ...(["Stiller Held", "Dümmste Erfindung", "Draw the Picture"].includes(old.game) ? { votes: old.votes || {}, entries: old.entries || {}, pick: old.pick || null, verdict: old.verdict || {} } : {}) });
    next.current = {
      id: `week-${Date.now()}`, date: nextWeekDate(), game: old.draw.game, host: old.draw.host, phase: "lobby", letters: [], letter: null,
      categories: ["Stadt", "Land", "Fluss"], startedAt: null, endedAt: null, finisher: null, drafts: {}, reviews: {}, votes: {}, tieCandidates: [], results: null, draw: { game:null, host:null }
    };
  });
  showToast("Nächste Woche ist festgelegt");
}

let boardYear = "all";
let boardQuarter = "all";
function quarterOf(date) { return `Q${Math.ceil(Number(String(date).slice(5, 7)) / 3)}`; }
function renderLeaderboardPage() {
  const dates = [...state.history.map(week => week.date), state.current.date].filter(Boolean);
  const years = [...new Set(dates.map(date => date.slice(0, 4)))].sort().reverse();
  const filter = date => !!date && (boardYear === "all" || date.slice(0, 4) === boardYear) && (boardQuarter === "all" || quarterOf(date) === boardQuarter);
  const scores = evergreenScores(Boolean(state.current.results), filter);
  const weeks = state.history.filter(week => filter(week.date)).length + (state.current.results && filter(state.current.date) ? 1 : 0);
  const title = boardYear === "all" && boardQuarter === "all" ? "Die ewige Rangliste" : `Rangliste ${boardQuarter !== "all" ? `${boardQuarter} ` : ""}${boardYear !== "all" ? boardYear : "(alle Jahre)"}`;
  const chip = (kind, value, label, active) => `<button type="button" class="tool ${active ? "active" : ""}" data-board-${kind}="${esc(value)}">${esc(label)}</button>`;
  app.innerHTML = `<section>
    <div class="board-filter">
      <div class="tool-group"><span>Jahr</span>${chip("year", "all", "Alle", boardYear === "all")}${years.map(year => chip("year", year, year, boardYear === year)).join("")}</div>
      <div class="tool-group"><span>Quartal</span>${chip("quarter", "all", "Alle", boardQuarter === "all")}${["Q1", "Q2", "Q3", "Q4"].map(q => chip("quarter", q, q, boardQuarter === q)).join("")}</div>
    </div>
    <p class="eyebrow">${boardYear === "all" && boardQuarter === "all" ? "EVERGREEN" : "GEFILTERT"}</p><h1>${esc(title)}</h1><p class="lead">${weeks} ${weeks === 1 ? "Spiel" : "Spiele"} im gewählten Zeitraum.</p>
    <div style="margin-top:32px">${weeks ? renderScoreList(scores) : `<div class="empty-state">Keine Spiele in diesem Zeitraum.</div>`}</div>
  </section>`;
}
app.addEventListener("click", event => {
  const year = event.target.closest("[data-board-year]")?.dataset.boardYear;
  const quarter = event.target.closest("[data-board-quarter]")?.dataset.boardQuarter;
  if (year) { boardYear = year; render(); }
  if (quarter) { boardQuarter = quarter; render(); }
});

const RULES = [
  { game: "ABCD-Jagd", tagline: "Drei Buchstaben. Drei Gegenstände. Wer ist am schnellsten?",
    steps: ["Die Spielleitung startet die Runde. Drei zufällige Buchstaben erscheinen gleichzeitig bei allen.", "Schreibe zu jedem Buchstaben einen konkreten Gegenstand auf, der mit diesem Buchstaben beginnt.", "Tastaturtasten zählen nicht als Gegenstand.", "Wer alle drei Begriffe hat, stoppt die Runde mit Enter, Tab oder „Fertig – Runde stoppen“. Die Runde endet dann für alle."],
    scoring: ["Die Spielleitung bewertet jeden Begriff: ✓ eigener korrekter Begriff (1), ½ von mehreren genannt (0,5), × falsch oder leer (0).", "Schnell eingegebene gültige Begriffe geben einen kleinen Zeitbonus.", "Rangpunkte: Platz 1 = 6, Platz 2 = 5 … bis 0. Gleichstand = gleiche Punkte."] },
  { game: "Stadt–Land–Fluss", tagline: "Der Klassiker – mit Zusatzkategorien der Spielleitung.",
    steps: ["Stadt, Land und Fluss sind fix. Die Spielleitung kann weitere Kategorien ergänzen (z. B. Beruf, Tier).", "Die Spielleitung dreht den Buchstaben (ohne X, Y, Z) und gibt das GO für alle.", "Fülle zu jeder Kategorie einen Begriff mit dem Buchstaben aus.", "Wer alle Felder hat, stoppt die Runde mit Enter, Tab oder „Fertig – Runde stoppen“."],
    scoring: ["Bewertung pro Begriff wie bei der ABCD-Jagd: ✓ = 1, ½ = 0,5, × = 0. Gleiche Begriffe werden automatisch als ½ vorgeschlagen.", "Schnelle gültige Begriffe geben einen Zeitbonus.", "Rangpunkte: Platz 1 = 6, Platz 2 = 5 … bis 0."] },
  { game: "Stiller Held", tagline: "Wer hat diese Woche im Hintergrund am meisten bewegt?",
    steps: ["Die Spielleitung eröffnet die Abstimmung.", "Jede Person gibt geheim genau eine Stimme ab – auch für sich selbst, wenn sie will.", "Die Stimme kann bis zum Abschluss geändert werden.", "Die Spielleitung schliesst die Abstimmung."],
    scoring: ["Die Person mit den meisten Stimmen erhält 6 Punkte, alle anderen 0.", "Bei Gleichstand entscheidet die Spielleitung zwischen den Bestplatzierten."] },
  { game: "Dümmste Erfindung", tagline: "Das beste Plädoyer für die sinnloseste Erfindung.",
    steps: ["Jede Person bereitet ein kurzes Plädoyer vor, warum ihre Erfindung die dümmste ist. Hilfsmittel (Video, PPTX …) sind erlaubt.", "Die Spielleitung gibt die Erfassung frei. Danach erfassen alle ihr Stichwort in der App. So wächst die Liste der Erfindungen.", "Bereits in früheren Sessions vorgestellte Erfindungen sind gesperrt.", "Nach allen Plädoyers startet die Spielleitung die geheime Abstimmung. Die eigene Erfindung kann nicht gewählt werden."],
    scoring: ["Wer die meisten Stimmen erhält, bekommt 6 Punkte. Bei Gleichstand erhalten alle Bestplatzierten 6 Punkte."] },
  { game: "Draw the Picture", tagline: "Beschreiben, nachmalen, vergleichen.",
    steps: ["Im Warteraum kann jede Person auf einer Übungsfläche ausprobieren, wie das Malen funktioniert.", "Die Spielleitung startet das Malen. Alle malen gleichzeitig im Browser – mit Stift, Füllen und Radierer. Malzeit: 2, 3 oder 5 Minuten, wählt die Spielleitung im Warteraum (Standard 3).", "Die Spielleitung malt das Original und beschreibt dabei laut, was sie malt. Die anderen malen nur nach der Beschreibung nach.", "Nach Ablauf der Malzeit (oder früher, wenn die Spielleitung stoppt) werden alle Bilder automatisch eingereicht.", "Die Spielleitung sieht alle Bilder neben ihrem Original und wählt das passendste. Danach stimmen alle ab, die ein Bild eingereicht haben: passt oder passt nicht."],
    scoring: ["Passt (Mehrheit oder Gleichstand): Spielleitung und gewählte Person je 6 Punkte.", "Passt nicht (Mehrheit): Spielleitung 6 Punkte Abzug – schlecht beschrieben."] },
  { game: "Podcast", tagline: "Die Spielleitung liefert einen Podcast.",
    steps: ["Die ausgeloste Spielleitung produziert bis zum Termin einen Podcast.", "Im Termin erfasst sie in der App, ob der Podcast geliefert wurde."],
    scoring: ["Geliefert: Spielleitung 6 Punkte.", "Nicht geliefert: alle anderen 6 Punkte, Spielleitung 0."] },
  { game: "Dingsbums", tagline: "Welche Variante stammt von der Spielleitung?",
    steps: ["Die Spielleitung erfasst vor dem Termin einen Satz mit dem Platzhalter „Dingsbums“, z. B. „Ich bin Fan von DINGSBUMS“, und ihre eigene Variante.", "Im Termin erscheint der Satz bei allen. Jede Person schickt geheim eine eigene Variante für Dingsbums.", "Die Spielleitung startet die Umfrage: Alle Varianten erscheinen gemischt und anonym.", "Alle raten, welche Variante von der Spielleitung stammt. Das Resultat ist erst nach dem Auflösen sichtbar."],
    scoring: ["Wer die Spielleitung entlarvt, erhält 6 Punkte.", "Entlarvt niemand die Spielleitung, erhält sie 6 Punkte.", "Wessen Variante (ausser der Spielleitung) am meisten Stimmen erhält, bekommt ebenfalls 6 Punkte.", "Maximal 6 Punkte pro Person – auch wenn beides zutrifft."] }
];

function renderRulesPage() {
  const list = items => `<ul class="rules-list">${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>`;
  app.innerHTML = `<section><p class="eyebrow">SPIELÜBERSICHT</p><h1>Spiele & Regeln</h1><p class="lead">Jede Woche ein Spiel, eine Spielleitung. Tippe auf ein Spiel für Ablauf und Punkte.</p>
    <div class="rules-accordion">${RULES.map(rule => `
      <details class="rules-item ${rule.game === state.current.game ? "current" : ""}">
        <summary><span class="rules-title">${esc(rule.game)}${rule.game === state.current.game ? `<span class="rules-badge">Diese Woche</span>` : ""}</span><span class="rules-tagline">${esc(rule.tagline)}</span></summary>
        <div class="rules-body"><div><h3>Ablauf</h3>${list(rule.steps)}</div><div><h3>Punkte</h3>${list(rule.scoring)}</div></div>
      </details>`).join("")}
      <details class="rules-item">
        <summary><span class="rules-title">Live-Cooking & Teamevent</span><span class="rules-tagline">Jahrespflicht – sonst gibt's Glühwein</span></summary>
        <div class="rules-body"><div>${list([
          "Alle Mitglieder (ausser Pirmin) organisieren pro Jahr (November bis Oktober) je 1 Live-Cooking und 1 Teamevent.",
          "Termine werden unter „Events“ gebucht: pro Monat maximal 1 Live-Cooking und 1 Teamevent.",
          "Nach dem Event hakt eine andere Person es als durchgeführt ab – nie die organisierende Person selbst.",
          "Ende Oktober wird abgerechnet: pro nicht durchgeführtem Event bezahlt die Person am Weihnachtsmarkt eine Runde Glühwein für alle."
        ])}</div></div>
      </details>
      <details class="rules-item">
        <summary><span class="rules-title">Wochenablauf</span><span class="rules-tagline">Login, Spielleitung, Ranglisten und Auslosung</span></summary>
        <div class="rules-body"><div>${list([
          "Alle öffnen den Link und wählen ihren Namen. Die Startseite zeigt Spiel und Spielleitung der Woche.",
          "Nur die Spielleitung startet, bewertet und schliesst ab – spielt aber selbst mit.",
          "Für Auswertung, Resultat und Auslosung teilt die Spielleitung ihren Bildschirm.",
          "Nach dem Spiel: Tagesrangliste und ewige Rangliste (Summe aller Wochen).",
          "Danach werden Spiel und Spielleitung für nächste Woche separat ausgelost. Das aktuelle Spiel und die aktuelle Leitung pausieren eine Woche.",
          "Abwesende (Ferien etc.) kann die Spielleitung vor der Auslosung abwählen."
        ])}</div></div>
      </details>
    </div>
  </section>`;
}

function renderHistoryMatrix(week) {
  if (!week.terms || !week.reviews) return "";
  const keys = week.game === "ABCD-Jagd" ? (week.letters || []) : (week.categories || []);
  const people = (week.scores || []).map(score => score.person);
  const mark = { full: ["full", "✓"], shared: ["shared", "½"], invalid: ["invalid", "×"] };
  return `<details class="history-details"><summary>Details anzeigen${week.letter ? ` · Buchstabe ${esc(week.letter)}` : ""}</summary>
    <div class="review-table-wrap"><table><thead><tr><th>Person</th>${keys.map(key => `<th>${esc(key)}</th>`).join("")}<th>Pkt.</th></tr></thead><tbody>
    ${people.map(person => `<tr><td><strong>${esc(person)}</strong></td>${keys.map(key => {
      const [cls, label] = mark[week.reviews[person]?.[key] || "invalid"];
      return `<td class="term-cell"><span class="term-value">${esc(week.terms[person]?.[key] || "–")}</span><span class="mini-score ${cls}">${label}</span></td>`;
    }).join("")}<td><strong>${esc((week.scores.find(score => score.person === person) || {}).points ?? 0)}</strong></td></tr>`).join("")}
    </tbody></table></div></details>`;
}

function renderHistoryPage() {
  app.innerHTML = `<section><p class="eyebrow">ARCHIV</p><h1>Vergangene Wochen</h1><p class="lead">Spiele, Spielleitungen und Resultate bleiben erhalten.</p><div class="history-list">${state.history.length ? state.history.map(week => `
    <article class="history-card"><div class="history-top"><div><p class="eyebrow">${esc(week.game)}</p><h3>Spielleitung: ${esc(week.host)}</h3></div><span class="history-date">${formatDate(week.date)}</span></div>
    <div class="history-tags"><span class="tag">Danach: ${esc(week.nextGame)}</span><span class="tag">Nächste Leitung: ${esc(week.nextHost)}</span></div>
    ${week.sentence ? `<p class="history-extra">„${esc(week.sentence)}“ · Variante Spielleitung: <strong>${esc(week.hostVariant)}</strong></p>` : ""}
    ${renderHistoryMatrix(week)}
    <div class="history-scores">${(week.scores || []).length ? [...week.scores].sort((a, b) => b.points - a.points || a.person.localeCompare(b.person)).map(score => `<div class="history-score ${score.points > 0 ? "plus" : score.points < 0 ? "minus" : ""}"><strong>${esc(score.person)}</strong><span>${esc(score.points)} Pkt.</span>${score.detail && score.detail !== "nachgetragen" ? `<small>${esc(score.detail)}</small>` : ""}</div>`).join("") : `<span class="tag">keine Punkte erfasst</span>`}</div></article>`).join("") : `<div class="empty-state"><strong>Noch keine abgeschlossene Woche.</strong><br>Nach der ersten Auslosung erscheint hier die Geschichte.</div>`}</div></section>`;
}

function startVisibleTimer() {
  const clock = document.querySelector("[data-clock]");
  if (!clock || !state.current.startedAt) return;
  const update = () => {
    if (state.current.phase === "play") return void (clock.textContent = formatSeconds(roundElapsedMs() / 1000));
    const ms = state.current.durationMs ?? ((state.current.endedAt || Date.now()) - state.current.startedAt);
    clock.textContent = formatSeconds(ms / 1000);
  };
  update();
  timerHandle = setInterval(update,100);
}

function formatSeconds(seconds) {
  const safe = Math.max(0,seconds || 0);
  const minutes = Math.floor(safe/60);
  const remainder = (safe%60).toFixed(1).padStart(4,"0");
  return `${String(minutes).padStart(2,"0")}:${remainder}`;
}

// ===================== Neue Spiele =====================
let pointerDown = false;
let localDrawing = { roundId: "", dataUrl: "" };
let lastPhaseSeen = "";
const CANVAS_W = 640;
const CANVAS_H = 480;
const PEN_COLORS = ["#26221d", "#e4572e", "#2e86de", "#2a9d5c", "#f3a712", "#8e44ad"];
let penColor = PEN_COLORS[0];
let penSize = 6;
let penTool = "pen";

function canvasBusy() {
  return pointerDown;
}

function hostName() { return state.current.host; }
function others() { return PEOPLE.filter(person => person !== hostName()); }
// Resultate nur für aktive Teilnehmende; alle anderen werden nicht berücksichtigt
function finishWith(points, details, participants = PEOPLE) {
  if (!isHost()) return;
  const included = PEOPLE.filter(person => participants.includes(person));
  mutate(next => {
    next.current.results = included.map(person => ({ person, points: Math.min(6, points[person] || 0), raw: points[person] || 0, detail: details[person] || "–" }))
      .sort((a, b) => b.points - a.points || a.person.localeCompare(b.person));
    next.current.endedAt = Date.now();
    next.current.phase = "results";
  });
}

function setPhase(phase, extra) {
  if (!isHost()) return;
  mutate(next => {
    next.current.phase = phase;
    if (phase === "play") next.current.startedAt = Date.now();
    if (extra) extra(next);
  });
}

function renderCustomGame() {
  const game = state.current.game;
  if (game === "Live-Cooking" || game === "Podcast") return renderAssignment();
  if (game === "Dümmste Erfindung") return renderInvention();
  if (game === "Dingsbums") return renderDingsbums();
  if (game === "Draw the Picture") return renderPicture();
}

function waitingBox(title, text) {
  return `<div class="waiting-stage"><div><div class="waiting-pulse"></div><h3>${title}</h3><p>${text}</p></div></div>`;
}

function statusLine(done, total, label) {
  return `<div class="section-heading"><div><p class="eyebrow">STATUS</p><h3>${done} von ${total} ${label}</h3></div></div>`;
}

// ---------- Live-Cooking & Podcast ----------
function renderAssignment() {
  const cooking = state.current.game === "Live-Cooking";
  const host = esc(hostName());
  const participants = Array.isArray(state.current.participants) ? state.current.participants : others();
  const intro = cooking
    ? `${host} hat das Live-Cooking vorbereitet: Einkaufsliste verteilt, alle haben eingekauft, jetzt wird gemeinsam gekocht.`
    : `${host} muss diese Woche einen Podcast liefern.`;
  const rules = cooking
    ? "Durchgeführt: Spielleitung 6 Punkte, alle Teilnehmenden 3 Punkte. Nicht durchgeführt: alle anderen 6 Punkte, Spielleitung 0."
    : "Geliefert: Spielleitung 6 Punkte. Nicht geliefert: alle anderen 6 Punkte, Spielleitung 0.";
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop(`${cooking ? "LIVE-COOKING" : "PODCAST"} · ABSCHLUSS`, cooking ? "Wird heute gekocht?" : "Ist der Podcast da?")}
    <p class="rule-note">${intro}<br>${rules}</p>
    ${isHost() ? `
      ${cooking ? `<div class="section-heading"><div><p class="eyebrow">TEILNEHMENDE</p><h3>Wer hat mitgekocht?</h3></div><p>Nur bei „Durchgeführt“ relevant: Teilnehmende erhalten 3 Punkte.</p></div>
        <div class="host-pool-grid">${others().map(person => `<label><input type="checkbox" data-participant="${esc(person)}" ${participants.includes(person) ? "checked" : ""}><span class="avatar">${esc(initials(person))}</span>${esc(person)}</label>`).join("")}</div>` : ""}
      <div class="button-row outcome-row">
        <button class="button primary large" type="button" data-action="outcome-done">${cooking ? "✓ Durchgeführt" : "✓ Podcast geliefert"}</button>
        <button class="button secondary large" type="button" data-action="outcome-failed">${cooking ? "✗ Nicht durchgeführt" : "✗ Nicht geliefert"}</button>
      </div>` : waitingBox(`${host} schliesst ab`, "Sobald die Spielleitung das Resultat erfasst, erscheinen die Punkte.")}
  </section>`;
}

function finishAssignment(done) {
  const cooking = state.current.game === "Live-Cooking";
  const host = hostName();
  const points = {}, details = {};
  if (done) {
    points[host] = 6; details[host] = cooking ? "hat gekocht" : "Podcast geliefert";
    if (cooking) {
      const participants = Array.isArray(state.current.participants) ? state.current.participants : others();
      participants.forEach(person => { points[person] = 3; details[person] = "hat mitgekocht"; });
    }
  } else {
    others().forEach(person => { points[person] = 6; details[person] = cooking ? "Cooking verhängt" : "Podcast nicht geliefert"; });
    points[host] = 0; details[host] = cooking ? "nicht gekocht" : "nicht geliefert";
    return finishWith(points, details, PEOPLE);
  }
  const participants = cooking
    ? [host, ...(Array.isArray(state.current.participants) ? state.current.participants : others())]
    : [host, ...activePeople()];
  finishWith(points, details, participants);
}

// ---------- Dümmste Erfindung ----------
// Liste aller vorgestellten Erfindungen: aus der Wochenhistorie + abgeschlossener aktueller Runde
function allInventions() {
  const fromHistory = state.history.flatMap(week => Array.isArray(week.inventions) ? week.inventions : []);
  const current = Array.isArray(state.current.inventions) ? state.current.inventions : [];
  return [...fromHistory, ...current];
}
function inventionTaken(name, except) {
  const term = normalizedTerm(name);
  if (!term) return false;
  if (allInventions().some(item => normalizedTerm(item.name) === term)) return "bereits in einer früheren Session vorgestellt";
  if (Object.entries(state.current.entries).some(([person, value]) => person !== except && normalizedTerm(value) === term)) return "diese Woche schon gewählt";
  return false;
}

function renderInventionArchive() {
  const list = allInventions();
  return `<details class="archive"><summary>Bereits vorgestellte Erfindungen (${list.length})</summary>${list.length ? `<ul>${list.map(item => `<li><strong>${esc(item.name)}</strong> – ${esc(item.person)}, ${esc(item.date || "")}</li>`).join("")}</ul>` : "<p>Noch keine.</p>"}</details>`;
}

function renderInvention() {
  const phase = state.current.phase;
  const entries = state.current.entries;
  const mine = entries[currentUser] || "";
  if (phase === "lobby" && !state.current.open) {
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DÜMMSTE ERFINDUNG · WARTERAUM", "Welche Erfindung ist die dümmste?")}
      <p class="rule-note">Jede Person hält ein kurzes Plädoyer, warum ihre Erfindung die dümmste ist. Hilfsmittel (Video, PPTX …) sind erlaubt. Bereits vorgestellte Erfindungen sind tabu.</p>
      ${renderInventionArchive()}
      ${isHost() ? `<div class="review-footer"><span>Erst nach Freigabe können alle ihr Stichwort erfassen.</span><button class="button primary large" type="button" data-action="invention-open">Erfassung freigeben</button></div>` : waitingBox(`Warte auf ${esc(hostName())}`, "Sobald die Spielleitung freigibt, kannst du deine Erfindung erfassen.")}
    </section>`;
    return;
  }
  if (phase === "lobby") {
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DÜMMSTE ERFINDUNG · ERFASSUNG", "Welche Erfindung ist die dümmste?")}
      <p class="rule-note">Jede Person hält ein kurzes Plädoyer, warum ihre Erfindung die dümmste ist. Hilfsmittel (Video, PPTX …) sind erlaubt. Bereits vorgestellte Erfindungen sind tabu. Erfasse hier dein Stichwort.</p>
      <form class="entry-form" data-form="invention"><input data-keep-focus name="entry" maxlength="60" placeholder="Deine Erfindung, z. B. Selfie-Stick" value="${esc(mine)}"><button class="button primary" type="submit">${mine ? "Ändern" : "Erfassen"}</button></form>
      ${mine ? `<p class="entry-ok">✓ Erfasst: <strong>${esc(mine)}</strong></p>` : ""}
      ${statusLine(Object.keys(entries).length, PEOPLE.length, "Stichworten erfasst")}
      <div class="entry-list">${PEOPLE.map(person => `<div class="entry-row ${entries[person] ? "done" : ""}"><span class="avatar">${esc(initials(person))}</span><strong>${esc(person)}</strong><span>${entries[person] ? (person === currentUser ? esc(entries[person]) : "✓ erfasst (geheim)") : "–"}</span></div>`).join("")}</div>
      <p class="canvas-note">Die Erfindungen der anderen bleiben bis zur Abstimmung geheim – auch für die Spielleitung.</p>
      ${renderInventionArchive()}
      ${isHost() ? `<div class="review-footer"><span>Nach allen Plädoyers:</span><button class="button primary large" type="button" data-action="invention-vote" ${Object.keys(entries).length >= 2 ? "" : "disabled"}>Abstimmung starten</button></div>` : ""}
    </section>`;
    return;
  }
  const authors = PEOPLE.filter(person => entries[person]);
  const canVote = authors.includes(currentUser);
  const myVote = state.current.votes[currentUser] || "";
  const voteCount = authors.filter(person => state.current.votes[person]).length;
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("DÜMMSTE ERFINDUNG · ABSTIMMUNG", "Welches Plädoyer hat überzeugt?")}
    <p class="rule-note">Gib geheim eine Stimme ab. Die eigene Erfindung kann nicht gewählt werden. Wer am meisten Stimmen erhält, bekommt 6 Punkte.</p>
    <div class="vote-grid">${authors.map(person => `<button class="vote-card ${myVote === person ? "selected" : ""}" type="button" data-action="vote-invention" data-person="${esc(person)}" ${!canVote || person === currentUser ? "disabled" : ""}><span class="avatar">${esc(initials(person))}</span><span><strong>${esc(entries[person])}</strong><br><small>${esc(person)}${person === currentUser ? " · ich" : ""}</small></span>${myVote === person ? `<span class="check">✓</span>` : ""}</button>`).join("")}</div>
    ${canVote ? "" : `<p class="canvas-note">Abstimmen dürfen nur Personen, die ein Plädoyer gehalten haben.</p>`}
    <div class="section-heading"><div><p class="eyebrow">STATUS</p><h3>${voteCount} von ${authors.length} Stimmen abgegeben</h3><p class="canvas-note">Stimmberechtigt: ${authors.map(esc).join(", ")}</p></div>${isHost() ? `<button class="button primary" type="button" data-action="invention-close" ${voteCount ? "" : "disabled"}>Abstimmung schliessen</button>` : "<p>Resultat bleibt bis zum Abschluss geheim.</p>"}</div>
  </section>`;
}

function closeInvention() {
  if (!isHost()) return;
  const entries = state.current.entries;
  const authors = PEOPLE.filter(person => entries[person]);
  const totals = {};
  Object.entries(state.current.votes).forEach(([voter, person]) => { if (authors.includes(voter)) totals[person] = (totals[person] || 0) + 1; });
  const max = Math.max(0, ...Object.values(totals));
  const points = {}, details = {};
  PEOPLE.forEach(person => {
    const votes = totals[person] || 0;
    points[person] = max > 0 && votes === max ? 6 : 0;
    details[person] = entries[person] ? `${entries[person]} · ${votes} ${votes === 1 ? "Stimme" : "Stimmen"}` : "kein Plädoyer";
  });
  const date = today();
  mutate(next => {
    next.current.inventions = Object.entries(next.current.entries).map(([person, name]) => ({ name, person, date }));
    next.current.results = authors.map(person => ({ person, points: points[person], raw: points[person], detail: details[person] }))
      .sort((a, b) => b.points - a.points || a.person.localeCompare(b.person));
    next.current.endedAt = Date.now();
    next.current.phase = "results";
  });
}

// ---------- Dingsbums ----------
// Spieler, deren Variante identisch mit der der Spielleitung ist (gelten als entlarvt)
function sameAsHost(current = state.current) {
  const target = normalizedTerm(current.secret?.variant);
  return PEOPLE.filter(person => person !== current.host && target && normalizedTerm(current.entries?.[person]) === target);
}
// Teilnehmende: alle ausser Spielleitung, die eine Variante abgegeben haben
function dingsVoters() {
  return others().filter(person => state.current.entries[person]);
}
function dingsbumsSentence(variant) {
  const sentence = esc(state.current.secret.sentence || "");
  return sentence.replace(/dingsbums/i, `<mark>${variant ? esc(variant) : "DINGSBUMS"}</mark>`);
}

function renderDingsbums() {
  const phase = state.current.phase;
  const host = hostName();
  const entries = state.current.entries;
  if (phase === "lobby") {
    const secret = state.current.secret;
    const valid = /dingsbums/i.test(secret.sentence || "") && (secret.variant || "").trim();
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DINGSBUMS · VORBEREITUNG", "Ein Satz mit Lücke")}
      <p class="rule-note">Die Spielleitung nennt einen Satz mit „Dingsbums“ als Platzhalter, z. B. „Ich bin Fan von DINGSBUMS“. Alle erfinden geheim eine Variante. Danach wird geraten, welche Variante von der Spielleitung stammt.</p>
      ${isHost() ? `<form class="secret-form" data-form="dingsbums-secret">
          <label>Dein Satz (muss „Dingsbums“ enthalten)<input data-keep-focus name="sentence" maxlength="140" value="${esc(secret.sentence || "")}" placeholder="Ich bin Fan von Dingsbums"></label>
          <label>Deine eigene Variante für Dingsbums (geheim)<input data-keep-focus name="variant" maxlength="60" value="${esc(secret.variant || "")}" placeholder="z. B. Gummibärchen"></label>
          <button class="button secondary" type="submit">Speichern</button>
        </form>
        <div class="review-footer"><span>${valid ? "✓ Bereit" : "Satz mit „Dingsbums“ und eigene Variante speichern"}</span><button class="button primary large" type="button" data-action="dings-start" ${valid ? "" : "disabled"}>Satz zeigen & starten</button></div>`
        : waitingBox(`${esc(host)} bereitet den Satz vor`, "Sobald es losgeht, erscheint der Satz hier.")}
    </section>`;
    return;
  }
  if (phase === "play") {
    const mine = entries[currentUser] || "";
    const count = others().filter(person => entries[person]).length;
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DINGSBUMS · VARIANTEN", "Was ist Dingsbums?")}
      <p class="dings-sentence">${dingsbumsSentence()}</p>
      ${isHost() ? `
        <div class="entry-list">${others().map(person => `<div class="entry-row ${entries[person] ? "done" : ""}"><span class="avatar">${esc(initials(person))}</span><strong>${esc(person)}</strong><span>${entries[person] ? esc(entries[person]) : "–"}</span></div>`).join("")}</div>
        <div class="review-footer"><span>${count} von ${others().length} Varianten da</span><button class="button primary large" type="button" data-action="dings-vote" ${count ? "" : "disabled"}>Umfrage starten</button></div>`
      : `<p class="rule-note">Erfinde eine glaubwürdige Variante. Nur die Spielleitung sieht sie.</p>
        <form class="entry-form" data-form="dingsbums-entry"><input data-keep-focus name="entry" maxlength="60" placeholder="Deine Variante" value="${esc(mine)}"><button class="button primary" type="submit">${mine ? "Ändern" : "Abschicken"}</button></form>
        ${mine ? `<p class="entry-ok">✓ Abgeschickt: <strong>${esc(mine)}</strong></p>` : ""}
        ${statusLine(count, others().length, "Varianten abgegeben")}`}
    </section>`;
    return;
  }
  // vote
  const order = Array.isArray(state.current.order) ? state.current.order : [];
  const myVote = state.current.votes[currentUser] || "";
  const voters = dingsVoters();
  const canVote = voters.includes(currentUser);
  const voteCount = voters.filter(person => state.current.votes[person]).length;
  const variantOf = person => person === host ? state.current.secret.variant : entries[person];
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("DINGSBUMS · UMFRAGE", "Welche Variante stammt von der Spielleitung?")}
    <p class="dings-sentence">${dingsbumsSentence()}</p>
    ${canVote ? `<p class="rule-note">Tippe auf die Variante, die du ${esc(host)} zutraust. Deine eigene kannst du nicht wählen.</p>` : isHost() ? "" : `<p class="canvas-note">Abstimmen dürfen nur Personen, die eine Variante abgegeben haben.</p>`}
    <div class="vote-grid">${order.map((person, index) => `<button class="vote-card ${myVote === person ? "selected" : ""}" type="button" data-action="vote-dings" data-person="${esc(person)}" ${!canVote || person === currentUser ? "disabled" : ""}><span class="avatar">${String.fromCharCode(65 + index)}</span><span>${esc(variantOf(person))}${person === currentUser ? " · meine" : ""}</span>${myVote === person ? `<span class="check">✓</span>` : ""}</button>`).join("")}</div>
    <div class="section-heading"><div><p class="eyebrow">STATUS</p><h3>${voteCount} von ${voters.length} Stimmen abgegeben</h3><p class="canvas-note">Stimmberechtigt: ${voters.map(esc).join(", ") || "–"}</p></div>${isHost() ? `<button class="button primary" type="button" data-action="dings-close" ${voteCount ? "" : "disabled"}>Auflösen</button>` : "<p>Resultat erst nach Abschluss sichtbar.</p>"}</div>
  </section>`;
}

function closeDingsbums() {
  const host = hostName();
  const votes = { ...state.current.votes };
  const points = {}, details = {};
  PEOPLE.forEach(person => { points[person] = 0; details[person] = []; });
  const allowed = dingsVoters();
  Object.keys(votes).forEach(person => { if (!allowed.includes(person)) delete votes[person]; });
  const twins = sameAsHost();
  twins.forEach(person => { points[person] += 6; details[person].push("gleiche Variante wie Spielleitung = entlarvt"); });
  const hunters = [...new Set([...twins, ...allowed.filter(person => votes[person] === host)])];
  allowed.filter(person => votes[person] === host && !twins.includes(person)).forEach(person => { points[person] += 6; details[person].push("Spielleitung entlarvt"); });
  if (!hunters.length) { points[host] += 6; details[host].push("niemand hat dich entlarvt"); }
  const received = {};
  Object.values(votes).forEach(person => { if (person !== host) received[person] = (received[person] || 0) + 1; });
  const max = Math.max(0, ...Object.values(received));
  if (max > 0) Object.entries(received).forEach(([person, count]) => {
    if (count === max) { points[person] += 6; details[person].push(`beste Variante (${count} ${count === 1 ? "Stimme" : "Stimmen"})`); }
  });
  const flat = {};
  PEOPLE.forEach(person => { flat[person] = [state.current.entries[person] ? `„${state.current.entries[person]}“` : "", ...details[person]].filter(Boolean).join(" · ") || "–"; });
  flat[host] = [...details[host], `Variante: ${state.current.secret.variant}`].join(" · ");
  finishWith(points, flat, [host, ...dingsVoters()]);
}

// ---------- Draw the Picture ----------
// Alle (inkl. Spielleitung) malen gleichzeitig. Bilder werden beim Stoppen in current.drawings gespeichert.
function canvasHtml(note) {
  return `<div class="canvas-wrap">
    <div class="canvas-tools">
      <div class="tool-group">${[["pen", "✏️ Stift"], ["fill", "🪣 Füllen"], ["eraser", "🧽 Radierer"]].map(([tool, label]) => `<button type="button" class="tool ${penTool === tool ? "active" : ""}" data-action="pen-tool" data-tool="${tool}">${label}</button>`).join("")}</div>
      <div class="tool-group">${PEN_COLORS.map(color => `<button type="button" class="pen ${color === penColor ? "active" : ""}" style="background:${color}" data-action="pen-color" data-color="${color}" aria-label="Farbe"></button>`).join("")}</div>
      <select data-pen-size aria-label="Strichstärke">${[3, 6, 12, 24].map(size => `<option value="${size}" ${size === penSize ? "selected" : ""}>${size}px</option>`).join("")}</select>
      <button type="button" class="button ghost small" data-action="canvas-undo">↶ Zurück</button>
      <button type="button" class="button ghost small" data-action="canvas-clear">Leeren</button>
      <label class="button ghost small upload">Bild hochladen<input type="file" accept="image/*" data-upload hidden></label>
    </div>
    <canvas id="draw-canvas" width="${CANVAS_W}" height="${CANVAS_H}"></canvas>
    <p class="canvas-note">${note}</p>
  </div>`;
}

const DRAW_TEST_SECONDS = Number(new URLSearchParams(location.search).get("drawsec")) || 0;
const DRAW_OPTIONS = [120, 180, 300];
// Malzeit: von der Spielleitung im Warteraum gewählt, Standard 3 Minuten
function drawDuration() {
  return DRAW_TEST_SECONDS || Number(state.current.drawSeconds) || 180;
}
function drawSecondsLeft() {
  if (!state.current.startedAt) return drawDuration();
  return Math.max(0, drawDuration() - Math.floor((Date.now() - state.current.startedAt) / 1000));
}
function isPractice() {
  return state.current.game === "Draw the Picture" && state.current.phase === "lobby";
}
function canvasEnabled() {
  if (state.current.game !== "Draw the Picture") return false;
  if (state.current.phase === "lobby") return true; // Übungsfläche
  return state.current.phase === "play" && drawSecondsLeft() > 0;
}
function formatCountdown(seconds) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
// Countdown anzeigen, bei 0 sperren; Spielleitung stoppt automatisch
let pictureTimerHandle = null;
let autoStopRound = "";
function tickPictureTimer() {
  if (state.current.game !== "Draw the Picture" || state.current.phase !== "play") return;
  const left = drawSecondsLeft();
  const label = document.querySelector("[data-countdown]");
  if (label) { label.textContent = formatCountdown(left); label.classList.toggle("urgent", left <= 15); }
  if (left <= 0) {
    pointerDown = false;
    document.querySelector("#draw-canvas")?.classList.add("locked");
    if (isHost() && autoStopRound !== state.current.id) {
      autoStopRound = state.current.id;
      submitDrawing();
      setTimeout(() => setPhase("review", next => { next.current.endedAt = Date.now(); }), 300);
      showToast("Zeit abgelaufen – Bilder werden eingesammelt");
    }
  }
}
pictureTimerHandle = setInterval(tickPictureTimer, 500);

// Nur echte Bilddaten zulassen: der Wert landet in einem src-Attribut und kommt von anderen Geräten
const IMAGE_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
function pictureOf(person) {
  const image = state.current.drawings?.[person]?.image;
  return typeof image === "string" && IMAGE_RE.test(image) ? image : "";
}

function renderPicture() {
  const phase = state.current.phase;
  const host = hostName();
  if (phase === "lobby") {
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DRAW THE PICTURE · WARTERAUM", "Malen nach Beschreibung")}
      <p class="rule-note">${esc(host)} malt live ein Bild und beschreibt dabei laut, was entsteht. Alle anderen malen gleichzeitig nach – nur nach der Beschreibung, ohne das Original zu sehen. Danach wählt ${esc(host)}, welches Bild am besten passt.</p>
      ${isHost() ? `<div class="duration-pick"><span>Malzeit wählen:</span>${DRAW_OPTIONS.map(sec => `<button type="button" class="tool ${drawDuration() === sec ? "active" : ""}" data-action="draw-duration" data-sec="${sec}">${sec / 60} Min.</button>`).join("")}</div>` : ""}
      <p class="rule-note">Malzeit: ${formatCountdown(drawDuration())} Min. Danach werden alle Bilder automatisch eingesammelt.</p>
      <div class="section-heading"><div><h3>${activePeople().length} von ${PEOPLE.length} eingeloggt</h3></div></div>
      ${renderPeopleGrid(activePeople())}
      <div class="section-heading"><div><p class="eyebrow">ÜBEN</p><h2>Übungsfläche</h2></div><p>Probier Stift, Füllen, Radierer und Farben aus. Die Übung wird nicht gespeichert und beim Start geleert.</p></div>
      ${canvasHtml("Übungsmodus – nur für dich sichtbar.")}
      <div class="section-heading"><div><p class="eyebrow">START</p><h2>${isHost() ? "Alle bereit?" : `Warte auf ${esc(host)}`}</h2></div>${isHost() ? `<button class="button primary large" type="button" data-action="picture-start">Malen starten (${formatCountdown(drawDuration())} Min.)</button>` : ""}</div>
    </section>`;
    return;
  }
  if (phase === "play") {
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DRAW THE PICTURE · MALEN", isHost() ? "Male und beschreibe laut" : `Hör ${esc(host)} zu und male nach`)}
      <div class="countdown-row"><span>Verbleibende Zeit</span><strong class="countdown ${drawSecondsLeft() <= 15 ? "urgent" : ""}" data-countdown>${formatCountdown(drawSecondsLeft())}</strong></div>
      ${canvasHtml(isHost() ? "Dein Bild ist das Original. Beschreibe laut, was du malst. Nach ${formatCountdown(drawDuration())} Min. wird automatisch gestoppt – oder du stoppst früher." : "Male nach der Beschreibung. Nach Ablauf der Zeit oder beim Stoppen durch die Spielleitung wird dein Bild automatisch eingereicht.")}
      ${isHost() ? `<div class="review-footer"><span>Alle Bilder werden beim Stoppen eingesammelt.</span><button class="button primary large" type="button" data-action="picture-stop">Fertig – Malen stoppen</button></div>` : ""}
    </section>`;
    return;
  }
  const submitted = others().filter(person => pictureOf(person));
  if (phase === "review") {
    app.innerHTML = `<section class="panel game-shell">
      ${gameTop("DRAW THE PICTURE · VERGLEICH", "Welches Bild passt am besten?")}
      <div class="picture-ref"><span class="tag">Original von ${esc(host)}</span>${pictureOf(host) ? `<img src="${pictureOf(host)}" alt="Original">` : "<p>Original wird geladen …</p>"}</div>
      <div class="gallery">${submitted.map(person => `<figure class="gallery-item"><img src="${pictureOf(person)}" alt="Bild von ${esc(person)}"><figcaption>${esc(person)}${isHost() ? `<button class="button secondary small" type="button" data-action="picture-pick" data-person="${esc(person)}">Passt am besten</button>` : ""}</figcaption></figure>`).join("") || "<p>Noch keine Bilder eingetroffen …</p>"}</div>
      <p class="canvas-note">${submitted.length} ${submitted.length === 1 ? "Bild" : "Bilder"} eingereicht.</p>
      ${isHost() ? "" : `<p class="rule-note">${esc(host)} wählt das Bild, das am besten passt.</p>`}
    </section>`;
    return;
  }
  // vote: Gruppe beurteilt die Wahl
  const pick = state.current.pick;
  const voters = pictureVoters();
  const canVote = voters.includes(currentUser);
  const verdict = Object.fromEntries(Object.entries(state.current.verdict).filter(([person]) => voters.includes(person)));
  const mine = verdict[currentUser];
  const yes = Object.values(verdict).filter(value => value === "yes").length;
  const no = Object.values(verdict).filter(value => value === "no").length;
  app.innerHTML = `<section class="panel game-shell">
    ${gameTop("DRAW THE PICTURE · URTEIL", "Passt das wirklich?")}
    <div class="compare"><figure><img src="${pictureOf(host)}" alt="Original"><figcaption>Original · ${esc(host)}</figcaption></figure><figure><img src="${pictureOf(pick)}" alt="Bild von ${esc(pick)}"><figcaption>Gewählt · ${esc(pick)}</figcaption></figure></div>
    <p class="rule-note">Gute Übereinstimmung: ${esc(host)} und ${esc(pick)} erhalten je 6 Punkte. Mehrheit sagt „passt nicht“: ${esc(host)} erhält 6 Punkte Abzug.</p>
    ${canVote ? `<div class="button-row outcome-row"><button class="button ${mine === "yes" ? "primary" : "secondary"} large" type="button" data-action="verdict" data-value="yes">👍 Passt</button><button class="button ${mine === "no" ? "primary" : "secondary"} large" type="button" data-action="verdict" data-value="no">👎 Passt nicht</button></div>` : isHost() ? "" : `<p class="canvas-note">Abstimmen dürfen nur Personen, die ein Bild eingereicht haben.</p>`}
    <div class="section-heading"><div><p class="eyebrow">STATUS</p><h3>${yes + no} von ${voters.length} Stimmen</h3><p class="canvas-note">Stimmberechtigt: ${voters.map(esc).join(", ") || "–"}</p></div>${isHost() ? `<button class="button primary" type="button" data-action="verdict-close">Abschliessen</button>` : ""}</div>
  </section>`;
}

// Stimmberechtigt: alle ausser Spielleitung, die ein Bild eingereicht haben
function pictureVoters() {
  return others().filter(person => pictureOf(person));
}

function closePicture() {
  const host = hostName();
  const pick = state.current.pick;
  const voters = pictureVoters();
  const values = Object.entries(state.current.verdict).filter(([person]) => voters.includes(person)).map(([, value]) => value);
  const yes = values.filter(value => value === "yes").length;
  const no = values.filter(value => value === "no").length;
  const points = {}, details = {};
  if (yes >= no) {
    points[host] = 6; points[pick] = 6;
    details[host] = `Beschreibung passt (${yes}:${no})`; details[pick] = "bestes Bild";
  } else {
    points[host] = -6; details[host] = `schlecht beschrieben (${yes}:${no})`;
  }
  finishWith(points, details, [host, ...voters]);
}

let canvasCtx = null;
let undoStack = [];
let canvasMode = "";
let practiceDataUrl = "";
function mountCanvas() {
  const canvas = document.querySelector("#draw-canvas");
  canvasCtx = null;
  if (!canvas) return;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  canvasCtx = ctx;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  const mode = isPractice() ? "practice" : "round";
  if (mode !== canvasMode) { canvasMode = mode; undoStack = []; }
  if (localDrawing.roundId !== state.current.id) { localDrawing = { roundId: state.current.id, dataUrl: "" }; undoStack = []; }
  const restore = mode === "practice" ? practiceDataUrl : localDrawing.dataUrl;
  if (restore) {
    const image = new Image();
    image.onload = () => ctx.drawImage(image, 0, 0, CANVAS_W, CANVAS_H);
    image.src = restore;
  }
  canvas.classList.toggle("locked", !canvasEnabled());
  let last = null;
  const point = event => {
    const rect = canvas.getBoundingClientRect();
    return [Math.round((event.clientX - rect.left) * CANVAS_W / rect.width), Math.round((event.clientY - rect.top) * CANVAS_H / rect.height)];
  };
  const color = () => penTool === "eraser" ? "#ffffff" : penColor;
  canvas.addEventListener("pointerdown", event => {
    if (!canvasEnabled()) return;
    pushUndo();
    const start = point(event);
    if (penTool === "fill") { floodFill(ctx, start[0], start[1], penColor); storeLocalCanvas(); return; }
    pointerDown = true;
    canvas.setPointerCapture(event.pointerId);
    last = start;
    ctx.fillStyle = color();
    ctx.beginPath(); ctx.arc(last[0], last[1], penSize / 2, 0, Math.PI * 2); ctx.fill();
  });
  canvas.addEventListener("pointermove", event => {
    if (!pointerDown || !canvasEnabled()) return;
    const next = point(event);
    ctx.strokeStyle = color(); ctx.lineWidth = penSize; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(last[0], last[1]); ctx.lineTo(next[0], next[1]); ctx.stroke();
    last = next;
  });
  const end = () => {
    if (!pointerDown) return;
    pointerDown = false;
    storeLocalCanvas();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
}

function pushUndo() {
  if (!canvasCtx) return;
  undoStack.push(canvasCtx.getImageData(0, 0, CANVAS_W, CANVAS_H));
  if (undoStack.length > 20) undoStack.shift();
}

function hexToRgb(hex) {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

// Füllwerkzeug: zusammenhängende, ähnlich gefärbte Fläche einfärben
function floodFill(ctx, x, y, hex) {
  const image = ctx.getImageData(0, 0, CANVAS_W, CANVAS_H);
  const data = image.data;
  const start = (y * CANVAS_W + x) * 4;
  const target = [data[start], data[start + 1], data[start + 2]];
  const fill = hexToRgb(hex);
  if (Math.abs(target[0] - fill[0]) + Math.abs(target[1] - fill[1]) + Math.abs(target[2] - fill[2]) < 10) return;
  const tolerance = 90;
  const matches = index => Math.abs(data[index] - target[0]) + Math.abs(data[index + 1] - target[1]) + Math.abs(data[index + 2] - target[2]) <= tolerance;
  const seen = new Uint8Array(CANVAS_W * CANVAS_H);
  const stack = [[x, y]];
  while (stack.length) {
    const [px, py] = stack.pop();
    let cx = px;
    while (cx >= 0 && !seen[py * CANVAS_W + cx] && matches((py * CANVAS_W + cx) * 4)) cx -= 1;
    cx += 1;
    let up = false, down = false;
    while (cx < CANVAS_W && !seen[py * CANVAS_W + cx] && matches((py * CANVAS_W + cx) * 4)) {
      const pos = py * CANVAS_W + cx;
      seen[pos] = 1;
      data[pos * 4] = fill[0]; data[pos * 4 + 1] = fill[1]; data[pos * 4 + 2] = fill[2]; data[pos * 4 + 3] = 255;
      if (py > 0) {
        const upOk = !seen[pos - CANVAS_W] && matches((pos - CANVAS_W) * 4);
        if (upOk && !up) { stack.push([cx, py - 1]); up = true; } else if (!upOk) up = false;
      }
      if (py < CANVAS_H - 1) {
        const downOk = !seen[pos + CANVAS_W] && matches((pos + CANVAS_W) * 4);
        if (downOk && !down) { stack.push([cx, py + 1]); down = true; } else if (!downOk) down = false;
      }
      cx += 1;
    }
  }
  ctx.putImageData(image, 0, 0);
}

function storeLocalCanvas() {
  const canvas = document.querySelector("#draw-canvas");
  if (!canvas) return;
  if (isPractice()) { practiceDataUrl = canvas.toDataURL("image/jpeg", 0.6); return; }
  localDrawing = { roundId: state.current.id, dataUrl: canvas.toDataURL("image/jpeg", 0.6) };
}

// Bild einreichen (einmal beim Stoppen), Ziel < 120 KB pro Bild
let submittedRound = "";
function submitDrawing() {
  if (submittedRound === state.current.id) return;
  if (document.querySelector("#draw-canvas") && state.current.phase === "play") storeLocalCanvas();
  if (localDrawing.roundId !== state.current.id || !localDrawing.dataUrl) return;
  submittedRound = state.current.id;
  shrinkImage(localDrawing.dataUrl).then(image => {
    syncPatch({ current: { drawings: { [currentUser]: { image, at: Date.now() } } } }, { rerender: false });
  });
}

function shrinkImage(dataUrl) {
  return new Promise(resolve => {
    if (dataUrl.length < 70000) return resolve(dataUrl);
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = CANVAS_W / 2; canvas.height = CANVAS_H / 2;
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.6));
    };
    image.src = dataUrl;
  });
}

function uploadImage(file) {
  if (!file || !canvasCtx || !canvasEnabled()) return;
  const reader = new FileReader();
  reader.onload = () => {
    const image = new Image();
    image.onload = () => {
      pushUndo();
      const ctx = canvasCtx;
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      const scale = Math.min(CANVAS_W / image.width, CANVAS_H / image.height);
      const w = image.width * scale, h = image.height * scale;
      ctx.drawImage(image, (CANVAS_W - w) / 2, (CANVAS_H - h) / 2, w, h);
      storeLocalCanvas();
      showToast("Bild übernommen");
    };
    image.src = reader.result;
  };
  reader.readAsDataURL(file);
}

// ---------- Aktionen ----------
function handleCustomAction(action, event) {
  const person = event.target.closest("[data-person]")?.dataset.person;
  if (action === "outcome-done") finishAssignment(true);
  if (action === "outcome-failed") finishAssignment(false);
  if (action === "invention-open") setPhase("lobby", next => { next.current.open = true; });
  if (action === "invention-vote") setPhase("vote", next => { next.current.votes = {}; });
  if (action === "vote-invention" && person && person !== currentUser && state.current.entries[currentUser] && state.current.phase === "vote") syncPatch({ current: { votes: { [currentUser]: person } } });
  if (action === "invention-close") closeInvention();
  if (action === "dings-start") setPhase("play", next => { next.current.entries = {}; });
  if (action === "dings-vote") setPhase("vote", next => {
    next.current.votes = {};
    const twins = sameAsHost(next.current);
    next.current.order = shuffle([next.current.host, ...PEOPLE.filter(name => name !== next.current.host && next.current.entries[name] && !twins.includes(name))]);
  });
  if (action === "vote-dings" && person && person !== currentUser && dingsVoters().includes(currentUser) && state.current.phase === "vote") syncPatch({ current: { votes: { [currentUser]: person } } });
  if (action === "dings-close" && isHost()) closeDingsbums();
  if (action === "draw-duration" && isHost() && state.current.phase === "lobby") {
    const sec = Number(event.target.closest("[data-sec]").dataset.sec);
    if (DRAW_OPTIONS.includes(sec)) syncPatch({ current: { drawSeconds: sec } });
  }
  if (action === "picture-start") setPhase("play", next => {
    next.current.startedAt = Date.now(); next.current.drawings = {}; next.current.pick = null; next.current.verdict = {}; });
  if (action === "picture-stop" && isHost()) { submitDrawing(); setTimeout(() => setPhase("review", next => { next.current.endedAt = Date.now(); }), 300); }
  if (action === "pen-tool") { penTool = event.target.closest("[data-tool]").dataset.tool; document.querySelectorAll(".tool").forEach(tool => tool.classList.toggle("active", tool.dataset.tool === penTool)); }
  if (action === "canvas-undo" && canvasCtx && canvasEnabled() && undoStack.length) { canvasCtx.putImageData(undoStack.pop(), 0, 0); storeLocalCanvas(); }
  if (action === "picture-pick" && person) setPhase("vote", next => { next.current.pick = person; next.current.verdict = {}; });
  if (action === "verdict" && pictureVoters().includes(currentUser) && state.current.phase === "vote") syncPatch({ current: { verdict: { [currentUser]: event.target.closest("[data-value]").dataset.value } } });
  if (action === "verdict-close" && isHost()) closePicture();
  if (action === "pen-color") {
    penColor = event.target.closest("[data-color]").dataset.color;
    if (penTool === "eraser") penTool = "pen";
    document.querySelectorAll(".pen").forEach(pen => pen.classList.toggle("active", pen.dataset.color === penColor));
    document.querySelectorAll(".tool").forEach(tool => tool.classList.toggle("active", tool.dataset.tool === penTool));
  }
  if (action === "canvas-clear" && canvasCtx && canvasEnabled()) {
    pushUndo();
    canvasCtx.fillStyle = "#fff"; canvasCtx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    storeLocalCanvas();
  }
}

app.addEventListener("submit", event => {
  const form = event.target.closest("[data-form]");
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (form.dataset.form === "invention" && state.current.open && state.current.phase === "lobby") {
    const value = (data.entry || "").trim();
    if (!value) return;
    const taken = inventionTaken(value, currentUser);
    if (taken) return showToast(`„${value}“ ist ${taken}`);
    syncPatch({ current: { entries: { [currentUser]: value } } });
  }
  if (form.dataset.form === "dingsbums-entry" && state.current.phase === "play") {
    const value = (data.entry || "").trim();
    if (value) syncPatch({ current: { entries: { [currentUser]: value } } });
  }
  if (form.dataset.form === "dingsbums-secret" && isHost()) {
    const sentence = (data.sentence || "").trim();
    if (!/dingsbums/i.test(sentence)) return showToast("Der Satz muss „Dingsbums“ enthalten");
    syncPatch({ current: { secret: { sentence, variant: (data.variant || "").trim() } } });
  }
  document.activeElement?.blur();
});

app.addEventListener("change", event => {
  if (event.target.matches("[data-participant]") && isHost()) {
    const person = event.target.dataset.participant;
    const checked = event.target.checked;
    mutate(next => {
      const list = Array.isArray(next.current.participants) ? next.current.participants : PEOPLE.filter(name => name !== next.current.host);
      next.current.participants = checked ? [...new Set([...list, person])] : list.filter(name => name !== person);
    });
  }
  if (event.target.matches("[data-pen-size]")) penSize = Number(event.target.value);
  if (event.target.matches("[data-upload]")) uploadImage(event.target.files?.[0]);
});

// Beim Phasenwechsel letzte Zeichnung sofort sichern
function trackPhase() {
  const phase = `${state.current.id}|${state.current.phase}`;
  if (state.current.game === "Draw the Picture" && state.current.phase === "review" && lastPhaseSeen.endsWith("|play")) submitDrawing();
  lastPhaseSeen = phase;
}

// ---------- Automatisches Logout nach 30 Min Inaktivität ----------
const IDLE_KEY = "m-eine-challenge-last-activity";
const IDLE_LIMIT = 30 * 60 * 1000;
let lastActivityWrite = 0;
function touchActivity() {
  const now = Date.now();
  if (now - lastActivityWrite < 10000) return;
  lastActivityWrite = now;
  safeSet(userStorage, IDLE_KEY, String(now));
}
function checkIdle() {
  if (!currentUser) return;
  const last = Number(safeGet(userStorage, IDLE_KEY) || 0);
  if (last && Date.now() - last > IDLE_LIMIT) {
    logout();
    showToast("Nach 30 Minuten Inaktivität abgemeldet");
  }
}
["pointerdown", "keydown", "input", "touchstart"].forEach(type => document.addEventListener(type, touchActivity, { passive: true }));
checkIdle();
if (currentUser && !safeGet(userStorage, IDLE_KEY)) touchActivity();
setInterval(checkIdle, 30000);

// ===================== Events: Live-Cooking & Teamevent =====================
// Speicherung unter members.__events (zulässiges Feld gemäss Firestore Rules)
const EVENT_MEMBERS = PEOPLE.filter(person => person !== "Pirmin");
const EVENT_TYPES = { cooking: "Live-Cooking", teamevent: "Teamevent" };
const TRACKING_START = "2026-11-01";
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
let bookingSlot = "";
let editingEventId = "";

function allEvents() {
  const raw = state.members?.__events || {};
  return Object.values(raw).filter(event => event && event.id && event.status !== "deleted");
}

// Periode: 1. November bis 31. Oktober
function periodStartYear(dateString = today()) {
  const [year, month] = dateString.split("-").map(Number);
  return month >= 11 ? year : year - 1;
}
function periodMonths(startYear) {
  return Array.from({ length: 12 }, (_, index) => {
    const month = ((10 + index) % 12) + 1;
    const year = month >= 11 ? startYear : startYear + 1;
    return { year, month, key: `${year}-${String(month).padStart(2, "0")}` };
  });
}
function periodLabel(startYear) {
  return `Nov ${String(startYear).slice(-2)} – Okt ${String(startYear + 1).slice(-2)}`;
}
function eventsInPeriod(startYear) {
  const from = `${startYear}-11-01`, to = `${startYear + 1}-10-31`;
  return allEvents().filter(event => event.date >= from && event.date <= to);
}
function eventFor(monthKey, type) {
  return allEvents().find(event => event.type === type && event.date.slice(0, 7) === monthKey);
}
function ownEvent(person, type, startYear) {
  return eventsInPeriod(startYear).find(event => event.owner === person && event.type === type);
}
function formatShortDate(value) {
  const [year, month, day] = value.split("-");
  return `${Number(day)}.${Number(month)}.${year.slice(-2)}`;
}

// Glühwein-Bilanz pro Person und Periode
function eventBalance(startYear) {
  const events = eventsInPeriod(startYear);
  return EVENT_MEMBERS.map(person => {
    const status = {};
    Object.keys(EVENT_TYPES).forEach(type => {
      const event = events.find(item => item.owner === person && item.type === type);
      status[type] = event ? (event.status === "done" ? "done" : "planned") : "open";
    });
    const missing = Object.values(status).filter(value => value !== "done").length;
    return { person, status, missing };
  });
}

function statusBadge(value) {
  return ({ done: `<span class="ev-badge done">✓ durchgeführt</span>`, planned: `<span class="ev-badge planned">geplant</span>`, open: `<span class="ev-badge open">offen</span>` })[value];
}

function renderEventCell(month, type) {
  const event = eventFor(month.key, type);
  const label = EVENT_TYPES[type];
  const slot = `${month.key}|${type}`;
  const startYear = periodStartYear(`${month.key}-01`);
  if (event && editingEventId === event.id && event.owner === currentUser && event.status !== "done") {
    const from = `${startYear}-11-01`, to = `${startYear + 1}-10-31`;
    const min = from < today() ? today() : from;
    return `<form class="ev-cell ev-form" data-form="event-edit" data-id="${esc(event.id)}">
      <label>Neues Datum<input type="date" name="date" min="${min}" max="${to}" value="${esc(event.date)}" required data-keep-focus></label>
      <label>Was / Wo (optional)<input name="title" maxlength="60" value="${esc(event.title || "")}" data-keep-focus></label>
      <div class="ev-actions"><button class="button primary small" type="submit">Speichern</button><button class="button ghost small" type="button" data-action="event-cancel-form">Abbrechen</button></div>
    </form>`;
  }
  if (event) {
    const mine = event.owner === currentUser;
    const due = event.date <= today();
    return `<div class="ev-cell booked ${event.status === "done" ? "done" : "planned"}">
      <div class="ev-head"><strong>${esc(event.owner)}</strong>${event.status === "done" ? `<span class="ev-badge done">✓</span>` : ""}</div>
      <div class="ev-date">${formatShortDate(event.date)}${event.title ? ` · ${esc(event.title)}` : ""}</div>
      ${event.status === "done" ? `<div class="ev-meta">abgehakt von ${esc(event.doneBy)}</div>` : `
        <div class="ev-actions">
          ${!mine && due ? `<button class="button secondary small" type="button" data-action="event-done" data-id="${esc(event.id)}">✓ Durchgeführt</button>` : ""}
          ${!mine && !due ? `<span class="ev-meta">abhaken ab ${formatShortDate(event.date)}</span>` : ""}
          ${mine ? `<span class="ev-meta">Abhaken durch andere</span><button class="button secondary small" type="button" data-action="event-edit" data-id="${esc(event.id)}">Ändern</button><button class="button ghost small" type="button" data-action="event-delete" data-id="${esc(event.id)}">Löschen</button>` : ""}
        </div>`}
    </div>`;
  }
  const past = month.key < today().slice(0, 7);
  const canBook = EVENT_MEMBERS.includes(currentUser) && !past && !ownEvent(currentUser, type, startYear);
  if (bookingSlot === slot && canBook) {
    const first = `${month.key}-01`;
    const last = `${month.key}-${String(new Date(month.year, month.month, 0).getDate()).padStart(2, "0")}`;
    const min = first < today() ? today() : first;
    return `<form class="ev-cell ev-form" data-form="event-book" data-type="${type}">
      <label>Datum<input type="date" name="date" min="${min}" max="${last}" value="${min}" required data-keep-focus></label>
      <label>Was / Wo (optional)<input name="title" maxlength="60" placeholder="${type === "cooking" ? "z. B. Risotto" : "z. B. Bowling"}" data-keep-focus></label>
      <div class="ev-actions"><button class="button primary small" type="submit">${label} buchen</button><button class="button ghost small" type="button" data-action="event-cancel-form">Abbrechen</button></div>
    </form>`;
  }
  return `<div class="ev-cell free">${past ? `<span class="ev-meta">–</span>` : canBook ? `<button class="button ghost small" type="button" data-action="event-open-form" data-slot="${slot}">+ ${label} buchen</button>` : `<span class="ev-meta">frei</span>`}</div>`;
}

function renderEventsPage() {
  const startYear = Math.max(periodStartYear(), periodStartYear(TRACKING_START));
  const months = periodMonths(startYear);
  const balance = eventBalance(startYear);
  const prevYear = startYear - 1;
  const showPrev = `${prevYear}-11-01` >= TRACKING_START;
  const prevBalance = showPrev ? eventBalance(prevYear).filter(item => item.missing > 0) : [];
  const mine = EVENT_MEMBERS.includes(currentUser) ? balance.find(item => item.person === currentUser) : null;
  app.innerHTML = `<section>
    <p class="eyebrow">EVENTS · ${periodLabel(startYear)}</p><h1>Live-Cooking & Teamevent</h1>
    <p class="lead">Jedes Mitglied organisiert pro Jahr 1 Live-Cooking und 1 Teamevent. Pro Monat ist je 1 Termin möglich. Was Ende Oktober nicht durchgeführt ist, kostet am Weihnachtsmarkt eine Runde Glühwein. 🍷</p>
    ${mine ? `<div class="ev-mine">Dein Stand: Live-Cooking ${statusBadge(mine.status.cooking)} · Teamevent ${statusBadge(mine.status.teamevent)}${mine.missing ? ` · aktuell ${mine.missing} ${mine.missing === 1 ? "Runde" : "Runden"} Glühwein offen` : " · alles erledigt 🎉"}</div>` : ""}
    ${showPrev && prevBalance.length ? `<div class="ev-prev"><strong>Glühwein-Runden aus ${periodLabel(prevYear)}:</strong> ${prevBalance.map(item => `${esc(item.person)} ${item.missing}×`).join(" · ")}</div>` : ""}
    <div class="section-heading"><div><p class="eyebrow">KALENDER</p><h2>Termine buchen</h2></div><p>Buchen kann jedes Mitglied für sich selbst. Abhaken darf nur jemand anderes – ab dem Event-Datum.</p></div>
    <div class="ev-table">
      <div class="ev-row ev-header"><span>Monat</span><span>🍳 Live-Cooking</span><span>🎳 Teamevent</span></div>
      ${months.map(month => `<div class="ev-row ${month.key === today().slice(0, 7) ? "current" : ""}"><span class="ev-month">${MONTHS[month.month - 1]} ${month.year}</span>${renderEventCell(month, "cooking")}${renderEventCell(month, "teamevent")}</div>`).join("")}
    </div>
    <div class="section-heading"><div><p class="eyebrow">BILANZ</p><h2>Wer zahlt Glühwein?</h2></div><p>Stand heute. Abrechnung Ende Oktober, bezahlt wird am Weihnachtsmarkt.</p></div>
    <div class="ev-total"><span class="ev-total-icon">🍷</span><div><strong>${balance.reduce((sum, item) => sum + item.missing, 0)} Runden Glühwein</strong><span>aktuell offen · ${balance.filter(item => item.missing).length} von ${balance.length} Personen</span></div></div>
    <div class="ev-balance">
      <div class="ev-brow ev-header"><span>Person</span><span>Live-Cooking</span><span>Teamevent</span><span>Glühwein</span></div>
      ${balance.sort((a, b) => b.missing - a.missing || a.person.localeCompare(b.person)).map(item => `<div class="ev-brow"><strong>${esc(item.person)}</strong>${statusBadge(item.status.cooking)}${statusBadge(item.status.teamevent)}<span class="ev-wine">${item.missing ? `${"🍷".repeat(item.missing)} <b>${item.missing}×</b>` : "–"}</span></div>`).join("")}
    </div>
  </section>`;
}

function bookEvent(type, date, title) {
  if (!EVENT_MEMBERS.includes(currentUser) || !EVENT_TYPES[type]) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today()) return showToast("Bitte ein Datum ab heute wählen");
  const id = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const startYear = periodStartYear(date);
  let problem = "";
  store.transact(raw => {
    const members = raw.members || (raw.members = {});
    const events = members.__events || (members.__events = {});
    const list = Object.values(events).filter(event => event && event.status !== "deleted");
    if (list.some(event => event.type === type && event.date.slice(0, 7) === date.slice(0, 7))) { problem = "Dieser Monat ist bereits belegt"; return false; }
    const from = `${startYear}-11-01`, to = `${startYear + 1}-10-31`;
    if (list.some(event => event.owner === currentUser && event.type === type && event.date >= from && event.date <= to)) { problem = `Du hast in dieser Periode schon ein ${EVENT_TYPES[type]}`; return false; }
    events[id] = { id, type, owner: currentUser, date, title: title.slice(0, 60), status: "planned", createdAt: Date.now() };
  }).then(() => {
    if (problem) return showToast(problem);
    bookingSlot = "";
    showToast(`${EVENT_TYPES[type]} am ${formatShortDate(date)} gebucht`);
  }).catch(reportWriteError);
}

function updateEvent(id, date, title) {
  const current = allEvents().find(item => item.id === id);
  if (!current || current.owner !== currentUser || current.status === "done") return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today()) return showToast("Bitte ein Datum ab heute wählen");
  const startYear = periodStartYear(current.date);
  if (periodStartYear(date) !== startYear) return showToast("Datum muss in derselben Periode (Nov–Okt) liegen");
  let problem = "";
  store.transact(raw => {
    const events = raw.members?.__events || {};
    const target = events[id];
    if (!target || target.owner !== currentUser || target.status === "done") { problem = "Termin nicht mehr änderbar"; return false; }
    const clash = Object.values(events).some(item => item && item.id !== id && item.status !== "deleted" && item.type === target.type && item.date.slice(0, 7) === date.slice(0, 7));
    if (clash) { problem = "Dieser Monat ist bereits belegt"; return false; }
    target.date = date;
    target.title = title.slice(0, 60);
    target.updatedAt = Date.now();
  }).then(() => {
    if (problem) return showToast(problem);
    editingEventId = "";
    showToast(`Termin auf ${formatShortDate(date)} geändert`);
    render();
  }).catch(reportWriteError);
}

function markEventDone(id) {
  const event = allEvents().find(item => item.id === id);
  if (!event || event.owner === currentUser || event.date > today()) return;
  syncPatch({ members: { __events: { [id]: { status: "done", doneBy: currentUser, doneAt: Date.now() } } } });
}

function deleteEvent(id) {
  const event = allEvents().find(item => item.id === id);
  if (!event || event.owner !== currentUser || event.status === "done") return;
  syncPatch({ members: { __events: { [id]: { status: "deleted" } } } });
  showToast("Termin gelöscht");
}

app.addEventListener("click", event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "event-open-form") { bookingSlot = event.target.closest("[data-slot]").dataset.slot; render(); }
  if (action === "event-cancel-form") { bookingSlot = ""; editingEventId = ""; render(); }
  if (action === "event-edit") { editingEventId = event.target.closest("[data-id]").dataset.id; bookingSlot = ""; render(); }
  if (action === "event-done") markEventDone(event.target.closest("[data-id]").dataset.id);
  if (action === "event-delete") deleteEvent(event.target.closest("[data-id]").dataset.id);
});

app.addEventListener("submit", event => {
  const edit = event.target.closest("[data-form='event-edit']");
  if (edit) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(edit));
    return updateEvent(edit.dataset.id, data.date, (data.title || "").trim());
  }
  const form = event.target.closest("[data-form='event-book']");
  if (!form) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  bookEvent(form.dataset.type, data.date, (data.title || "").trim());
});

// ===================== Glücksrad mit Ton =====================
const SPIN_MS = 5200;
const WHEEL_COLORS = ["#f36f21", "#ffae79", "#ffe0ce", "#e55a10", "#ffc9a6", "#fff1e8"];
let wheelBusyUntil = 0;
let wheelRenderTimer = null;
const spunWheels = new Set();
let audioCtx = null;

function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch { audioCtx = null; }
}
["pointerdown", "keydown", "touchstart"].forEach(type => document.addEventListener(type, unlockAudio, { passive: true }));

function playTick() {
  if (!audioCtx || audioCtx.state !== "running") return;
  const t = audioCtx.currentTime;
  const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
  osc.type = "square"; osc.frequency.setValueAtTime(1300, t);
  gain.gain.setValueAtTime(.06, t); gain.gain.exponentialRampToValueAtTime(.0001, t + .035);
  osc.connect(gain).connect(audioCtx.destination); osc.start(t); osc.stop(t + .04);
}

function playPing() {
  if (!audioCtx || audioCtx.state !== "running") return;
  const t = audioCtx.currentTime;
  // kurzer Trommelwirbel-Abschluss + heller Ping
  const noise = audioCtx.createBuffer(1, audioCtx.sampleRate * .25, audioCtx.sampleRate);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i += 1) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (data.length / 4));
  const src = audioCtx.createBufferSource(), ng = audioCtx.createGain();
  src.buffer = noise; ng.gain.value = .35; src.connect(ng).connect(audioCtx.destination); src.start(t);
  [880, 1320, 1760].forEach((freq, index) => {
    const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
    osc.type = "sine"; osc.frequency.setValueAtTime(freq, t + .08);
    gain.gain.setValueAtTime(0, t); gain.gain.linearRampToValueAtTime(.22 / (index + 1), t + .1);
    gain.gain.exponentialRampToValueAtTime(.0001, t + 1.6);
    osc.connect(gain).connect(audioCtx.destination); osc.start(t + .08); osc.stop(t + 1.7);
  });
}

function shortLabel(text) {
  return text.length > 13 ? `${text.slice(0, 12)}…` : text;
}

function wheelHtml(type, options) {
  const list = options.length ? options : ["?"];
  const seg = 360 / list.length;
  const r = 100;
  const point = angle => [r + r * Math.sin(angle * Math.PI / 180), r - r * Math.cos(angle * Math.PI / 180)];
  const slices = list.map((label, index) => {
    const a0 = index * seg, a1 = (index + 1) * seg, mid = a0 + seg / 2;
    const [x0, y0] = point(a0), [x1, y1] = point(a1);
    const path = list.length === 1 ? `<circle cx="${r}" cy="${r}" r="${r}" fill="${WHEEL_COLORS[0]}"/>` : `<path d="M${r},${r} L${x0},${y0} A${r},${r} 0 ${seg > 180 ? 1 : 0},1 ${x1},${y1} Z" fill="${WHEEL_COLORS[index % WHEEL_COLORS.length]}" stroke="white" stroke-width="1.5"/>`;
    return `${path}<text x="${r}" y="${r - 58}" transform="rotate(${mid} ${r} ${r})" text-anchor="middle" dominant-baseline="middle" class="wheel-label">${esc(shortLabel(label))}</text>`;
  }).join("");
  return `<div class="wheel-wrap"><div class="wheel-pointer"></div><svg class="wheel-svg" data-wheel="${type}" viewBox="0 0 200 200">${slices}</svg><div class="wheel-hub"></div></div>`;
}

// gleiche Zufallszahl auf allen Geräten (aus Zeitstempel)
function seeded(value) {
  const x = Math.sin(value) * 10000;
  return x - Math.floor(x);
}

function wheelTarget(type) {
  const draw = state.current.draw || {};
  const options = draw[`${type}Options`] || [];
  const index = Math.max(0, options.indexOf(draw[type]));
  const seg = 360 / Math.max(1, options.length);
  const jitter = (seeded(draw[`${type}SpinAt`] || 1) - .5) * seg * .6;
  return 360 * 6 - (index * seg + seg / 2) - jitter;
}

function currentRotation(element) {
  const matrix = getComputedStyle(element).transform;
  if (!matrix || matrix === "none") return 0;
  const [a, b] = matrix.slice(7, -1).split(",").map(Number);
  return (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
}

function mountWheels() {
  ["game", "host"].forEach(type => {
    const svg = document.querySelector(`[data-wheel="${type}"]`);
    if (!svg) return;
    const draw = state.current.draw || {};
    const spinAt = draw[`${type}SpinAt`];
    const result = draw[type];
    if (!spinAt || !result) return;
    const target = wheelTarget(type);
    const key = `${state.current.id}|${type}|${spinAt}`;
    const fresh = !spunWheels.has(key) && Date.now() - spinAt < 20000;
    if (!fresh) { svg.style.transform = `rotate(${target}deg)`; return; }
    spunWheels.add(key);
    const label = document.querySelector(`[data-wheel-result="${type}"]`);
    if (label) label.textContent = "…";
    wheelBusyUntil = Date.now() + SPIN_MS + 300;
    svg.style.transition = "none";
    svg.style.transform = "rotate(0deg)";
    svg.getBoundingClientRect();
    svg.style.transition = `transform ${SPIN_MS}ms cubic-bezier(.12,.62,.08,1)`;
    svg.style.transform = `rotate(${target}deg)`;
    const seg = 360 / Math.max(1, (draw[`${type}Options`] || [1]).length);
    let lastIndex = -1, lastAngle = 0, turns = 0;
    const started = performance.now();
    const step = now => {
      const angle = currentRotation(svg);
      if (angle < lastAngle - 180) turns += 1;
      lastAngle = angle;
      const index = Math.floor(((360 - angle) % 360) / seg);
      if (index !== lastIndex) { if (lastIndex !== -1) playTick(); lastIndex = index; }
      if (now - started < SPIN_MS) requestAnimationFrame(step);
      else {
        playPing();
        if (label) { label.textContent = result; label.classList.add("revealed"); }
        svg.closest(".wheel-wrap")?.classList.add("done");
      }
    };
    requestAnimationFrame(step);
  });
}

render();
connect();
