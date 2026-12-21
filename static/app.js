// Travia front end: brainstorm -> brief -> presentation -> feedback -> plan.
// Plain ES modules, no build step.

import { h, icon, hydrateIcons, tip, chip, iconButton, loadTooltipPolyfill } from "./ui.js";
import { createStory, SECTION_ICON } from "./story.js";

const $ = (sel) => document.querySelector(sel);

const TOPIC_ICON = {
  timing: "calendar", duration: "clock", travelers: "users", budget: "wallet", pace: "gauge",
  region: "map-pin", lodging: "bed-double", interests: "heart", other: "circle-help",
};

// ------------------------------------------------------------------ API

async function api(path, opts = {}) {
  const headers = opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {};
  const code = localStorage.getItem("travia-code");
  if (code) headers["X-Travia-Code"] = code;
  const res = await fetch(path, {
    ...opts,
    headers,
    body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
  });
  if (res.status === 401) {
    localStorage.removeItem("travia-code");
    askForCode();
    throw new Error("Please enter the access code.");
  }
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).detail || msg; } catch {}
    throw new Error(msg);
  }
  return res.json();
}

function showError(err) {
  console.error(err);
  $("#error-text").textContent = err.message || String(err);
  $("#error-dialog").showModal();
}

// ------------------------------------------------------------------ state

const state = {
  session: null,
  phase: "brainstorm",      // which phase new speech belongs to
  variationId: null,        // which option is on screen
  section: null,            // which part of it (rooms, dining, ...)
  questions: [],            // latest follow-up questions
  questionIdx: 0,           // which question card is showing
  round: null,              // latest Round from the server
  slideIndex: 0,
  speaking: false,
  config: {},
};

const currentQuestion = () => (state.phase === "answers" ? state.questions[state.questionIdx]?.question : null) || null;

// ------------------------------------------------------------------ views

const views = ["home", "listen", "brief", "working", "show", "plan"];
function show(name) {
  for (const v of views) $(`#view-${v}`).hidden = v !== name;
}
function working(title) {
  $("#working-title").textContent = title;
  $("#puzzle-slot").replaceChildren();
  show("working");
}

// ------------------------------------------------------------------ recording
// Records in short, self-contained segments so each can be transcribed on its
// own while the person keeps talking. Each segment is tagged with the phase,
// the option on screen and the question card showing when it started.

class SegmentRecorder {
  constructor(onSegment, ms = 6000) {
    this.onSegment = onSegment;
    this.ms = ms;
    this.running = false;
    this.mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  }
  async start() {
    if (this.running) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.running = true;
    this.#cycle();
  }
  #cycle() {
    const meta = { phase: state.phase, variationId: state.variationId, section: state.section, question: currentQuestion(), discard: state.speaking };
    const rec = new MediaRecorder(this.stream, this.mime ? { mimeType: this.mime } : {});
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      // Drop audio recorded while Travia itself was speaking, so the narration
      // is not transcribed as the traveler's reaction.
      if (chunks.length && !meta.discard && !rec.discard) this.onSegment(new Blob(chunks, { type: rec.mimeType }), meta);
      if (this.running) this.#cycle();
    };
    rec.start();
    this.rec = rec;
    this.timer = setTimeout(() => rec.state === "recording" && rec.stop(), this.ms);
  }
  /** End the current segment now (e.g. the slide changed) and start a new one.
   *  discard = true throws the segment away (it held Travia's own voice). */
  flush(discard = false) {
    if (!this.running) return;
    clearTimeout(this.timer);
    if (this.rec?.state === "recording") { this.rec.discard = discard; this.rec.stop(); }
  }
  stop() {
    this.running = false;
    clearTimeout(this.timer);
    if (this.rec?.state === "recording") this.rec.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
  }
}

const recorder = new SegmentRecorder(uploadSegment);
let pendingUploads = 0;

async function uploadSegment(blob, meta) {
  if (!state.session) return;
  if (state.config.stt === "browser") return transcribeInBrowser(blob, meta);
  const ext = blob.type.includes("mp4") ? "m4a" : "webm";
  const fd = new FormData();
  fd.append("audio", blob, `segment.${ext}`);
  fd.append("phase", meta.phase);
  if (meta.variationId) fd.append("variation_id", meta.variationId);
  if (meta.question) fd.append("question", meta.question);
  if (meta.section) fd.append("section", meta.section);
  pendingUploads++;
  const placeholder = meta.phase === "presentation" ? null : addTranscriptLine("…", true);
  try {
    const { text } = await api(`/api/sessions/${state.session.id}/audio`, { method: "POST", body: fd });
    if (placeholder) text ? (placeholder.textContent = text, placeholder.classList.remove("pending")) : placeholder.remove();
    if (text) heard(meta.phase, text);
  } catch (e) {
    placeholder?.remove();
    console.warn("transcription failed", e);
  } finally {
    pendingUploads--;
  }
}

async function waitForUploads() {
  recorder.flush();
  await new Promise((r) => setTimeout(r, 300));
  const start = Date.now();
  while (pendingUploads > 0 && Date.now() - start < 60000) await new Promise((r) => setTimeout(r, 250));
}

// Browser transcription: Whisper runs in a Web Worker (Transformers.js), and
// only the text is sent to the server. Used where the server has no Whisper.
let worker;
let jobId = 0;
const jobs = new Map();
const HALLUCINATIONS = /^(\[.*\]|\(.*\)|thank you\.?|thanks for watching!?|you|\.+)$/i;

function sttWorker() {
  if (worker) return worker;
  worker = new Worker("/static/stt-worker.js", { type: "module" });
  worker.onerror = (e) => {
    // The worker could not start (e.g. the model or library failed to download).
    console.warn("speech worker failed", e.message);
    for (const resolve of jobs.values()) resolve({ type: "error", error: "Speech model unavailable" });
    jobs.clear();
    worker = null;
    $("#mic-status").textContent = "Voice unavailable. Type instead.";
  };
  worker.onmessage = ({ data }) => {
    if (data.type === "progress" && data.data?.status === "progress" && data.data.file?.endsWith(".onnx")) {
      $("#mic-status").textContent = `Loading voice ${Math.round(data.data.progress || 0)}%`;
    } else if (data.type === "ready") {
      if (recorder.running) $("#mic-status").textContent = "Listening";
    } else if (data.type === "result" || data.type === "error") {
      jobs.get(data.id)?.(data);
      jobs.delete(data.id);
    }
  };
  return worker;
}

function preloadBrowserWhisper() {
  if (state.config.stt !== "browser") return;
  const id = ++jobId;
  jobs.set(id, () => {});
  sttWorker().postMessage({ id, audio: null, model: state.config.browser_whisper_model });
}

async function decodeTo16k(blob) {
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    return new Float32Array(buf.getChannelData(0)); // a copy we can hand to the worker
  } finally { ctx.close(); }
}

async function transcribeInBrowser(blob, meta) {
  pendingUploads++;
  const placeholder = meta.phase === "presentation" ? null : addTranscriptLine("…", true);
  try {
    const audio = await decodeTo16k(blob);
    // Skip near-silent segments: Whisper tends to invent words for silence.
    let sum = 0;
    for (let i = 0; i < audio.length; i++) sum += audio[i] * audio[i];
    const rms = Math.sqrt(sum / Math.max(1, audio.length));
    let text = "";
    if (rms > 0.004) {
      const id = ++jobId;
      const result = await new Promise((resolve) => {
        jobs.set(id, resolve);
        sttWorker().postMessage({ id, audio, model: state.config.browser_whisper_model }, [audio.buffer]);
      });
      if (result.type === "error") throw new Error(result.error);
      text = result.text.trim();
      if (HALLUCINATIONS.test(text)) text = "";
    }
    if (text) {
      await api(`/api/sessions/${state.session.id}/text`, {
        method: "POST", body: { phase: meta.phase, text, variation_id: meta.variationId, section: meta.section, question: meta.question },
      });
    }
    if (placeholder) text ? (placeholder.textContent = text, placeholder.classList.remove("pending")) : placeholder.remove();
    if (text) heard(meta.phase, text);
  } catch (e) {
    placeholder?.remove();
    console.warn("browser transcription failed", e);
  } finally {
    pendingUploads--;
  }
}

// Access code gate (when the server sets TRAVIA_ACCESS_CODE).
function askForCode() {
  const dlg = $("#code-dialog");
  if (!dlg.open) dlg.showModal();
}
$("#code-form").addEventListener("submit", () => {
  localStorage.setItem("travia-code", $("#code-input").value.trim());
  setTimeout(() => location.reload(), 50);
});

function addTranscriptLine(text, pending = false) {
  const li = h("li", { class: pending ? "pending" : "" }, text);
  $("#live-transcript").append(li);
  li.scrollIntoView({ block: "nearest" });
  return li;
}

function setMic(on) {
  const btn = $("#btn-mic");
  btn.setAttribute("aria-pressed", String(on));
  btn.setAttribute("aria-label", on ? "Pause" : "Start talking");
  btn.replaceChildren(icon(on ? "mic-off" : "mic"));
  $("#mic-status").textContent = on ? "Listening" : "";
}

$("#btn-mic").addEventListener("click", async () => {
  try {
    if (recorder.running) { recorder.stop(); setMic(false); }
    else { await recorder.start(); setMic(true); preloadBrowserWhisper(); }
  } catch (e) { showError(new Error("Microphone access is needed. " + e.message)); }
});

/** Send whatever is in the type box. Typed or pasted text (Granola, Wispr Flow,
 * system dictation) is stored exactly like a transcribed segment. */
async function sendTyped() {
  const text = $("#type-input").value.trim();
  if (!text || !state.session) return;
  $("#type-input").value = "";
  autoGrow($("#type-input"));
  addTranscriptLine(text);
  await api(`/api/sessions/${state.session.id}/text`, {
    method: "POST", body: { phase: state.phase, text, question: currentQuestion() },
  }).catch(showError);
}
function autoGrow(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight + 2, window.innerHeight * 0.4) + "px";
}
$("#type-form").addEventListener("submit", (e) => { e.preventDefault(); sendTyped(); });
// Long dictation needs plain Enter for new lines; Ctrl/Cmd+Enter sends.
$("#type-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendTyped(); }
});
$("#type-input").addEventListener("input", (e) => autoGrow(e.target));

// Typed reactions during the presentation, tagged with the option and section on screen.
$("#show-type").addEventListener("submit", async (e) => {
  e.preventDefault();
  const box = $("#show-input");
  const text = box.value.trim();
  if (!text || !state.session) return;
  box.value = "";
  box.blur();
  await sendReaction(text);
});

/** A reaction during the show, typed or tapped, tagged with the option and part on screen. */
async function sendReaction(text) {
  const phase = state.phase;
  await api(`/api/sessions/${state.session.id}/text`, {
    method: "POST", body: { phase, text, variation_id: state.variationId, section: state.section },
  }).catch(showError);
  heard(phase, text);
}

// Optional one-tap reactions. They feed the same read as talking; nothing depends on them.
$("#quick-love").addEventListener("click", () => quickTap("love"));
$("#quick-pass").addEventListener("click", () => quickTap("pass"));
function quickTap(kind) {
  const scene = deck.current();
  if (!scene || !state.session) return;
  const what = scene.kind === "close" ? "the options" : `${scene.v?.title || ""}: ${scene.label}`;
  const btn = $(kind === "love" ? "#quick-love" : "#quick-pass");
  btn.classList.add("pop");
  setTimeout(() => btn.classList.remove("pop"), 500);
  sendReaction(kind === "love" ? `(tapped) Love this: ${what}` : `(tapped) Not for me: ${what}`);
}

// ------------------------------------------------------------------ listening between rounds
// Everything said, typed or tapped during the show updates Claude's running read
// ("what I'm hearing"). Once the options have all been seen, reactions also move
// things forward on their own: Claude decides whether to refine, widen or plan.

let listenTimer = 0, listenBusy = false, listenAgain = false;
let feedbackTimer = 0, compareUi = null, countdown = 0;

function heard(phase, text) {
  if (phase !== "presentation" && phase !== "feedback") return;
  if (state.viewingRound) return; // looking back at an earlier round
  $("#caption").textContent = text.startsWith("(tapped)") ? "" : `“${text}”`;
  clearTimeout(listenTimer);
  listenTimer = setTimeout(refreshHearing, 3500);
  if (phase === "feedback") scheduleFeedback();
}

async function refreshHearing() {
  if (listenBusy) { listenAgain = true; return; }
  listenBusy = true;
  try {
    await waitForUploads();
    const res = await api(`/api/sessions/${state.session.id}/listen`, { method: "POST" });
    if (res.round === state.round?.number) { state.round.board = res.board; deck.setHearing(res.board); }
  } catch (e) { console.warn("listen failed", e); }
  finally {
    listenBusy = false;
    if (listenAgain) { listenAgain = false; refreshHearing(); }
  }
}

async function dismissHeard(label) {
  try {
    const res = await api(`/api/sessions/${state.session.id}/dismiss`, { method: "POST", body: { label } });
    state.round.board = res.board;
    deck.setHearing(res.board);
  } catch (e) { showError(e); }
}

/** At the compare, give the traveler a moment to finish, then let Claude decide what's next. */
function scheduleFeedback() {
  cancelCountdown();
  clearTimeout(feedbackTimer);
  if (compareUi) compareUi.reply.textContent = "Listening…";
  feedbackTimer = setTimeout(() => compareUi && submitFeedback(compareUi.reply, compareUi.actions), 6000);
}

function cancelCountdown() {
  clearInterval(countdown);
  countdown = 0;
  compareUi?.actions.querySelector(".countdown")?.remove();
}

let pendingNext = false, feedbackBusy = false, pendingGo = null;
function compareReady(reply, actions, round) {
  compareUi = { reply, actions, round };
  if (state.viewingRound) { actions.replaceChildren(); return; }
  // Claude also moves on by itself once you've reacted here; this makes the next step obvious.
  actions.replaceChildren(
    h("button", { class: "btn gold next-round", onclick: () => submitFeedback(reply, actions) }, icon("refresh-cw"), `Start round ${round.number + 1}`),
    h("span", { class: "next-hint" }, "Built from what you said and tapped. Or pick one and tap Plan this."));
  if (pendingNext) { pendingNext = false; submitFeedback(reply, actions); }
}

/** The Next round button in the controls: go to the compare and start the next round from there. */
function startNextRound() {
  if (state.viewingRound) return;
  deck.pause();
  if (pendingGo) { const go = pendingGo; cancelCountdown(); go(); return; } // Claude already answered: go now
  if (compareUi && compareUi.round === state.round) { deck.toCompare(); submitFeedback(compareUi.reply, compareUi.actions); }
  else { pendingNext = true; deck.toCompare(); }
}
$("#show-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#show-type").requestSubmit(); }
});

// ------------------------------------------------------------------ question cards

function renderQuestionDeck() {
  const qs = state.questions;
  $("#qdeck").hidden = !qs.length;
  if (!qs.length) return;
  state.questionIdx = 0;
  $("#qtrack").replaceChildren(...qs.map((q, i) => {
    const why = tip(h("button", { type: "button", class: "qicon", "aria-label": q.topic || "Question" }, icon(TOPIC_ICON[q.topic] || "circle-help")), q.why);
    return h("div", { class: "qcard", "data-i": i, role: "group", "aria-label": `${i + 1} of ${qs.length}` }, why, h("p", {}, q.question));
  }));
  $("#qdots").replaceChildren(...qs.map(() => h("li")));
  updateQuestionDots();
}

function updateQuestionDots() {
  document.querySelectorAll("#qdots li").forEach((li, i) => li.classList.toggle("on", i === state.questionIdx));
  $("#q-prev").disabled = state.questionIdx === 0;
  $("#q-next").disabled = state.questionIdx >= state.questions.length - 1;
}

function goToQuestion(i) {
  const n = state.questions.length;
  if (!n) return;
  i = Math.max(0, Math.min(n - 1, i));
  const card = $(`#qtrack .qcard[data-i="${i}"]`);
  const track = $("#qtrack");
  track.scrollTo({ left: card.offsetLeft - track.offsetLeft, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  setQuestion(i);
}

function setQuestion(i) {
  if (i === state.questionIdx) return;
  recorder.flush(); // the answer so far belongs to the previous question
  state.questionIdx = i;
  updateQuestionDots();
}

$("#q-prev").addEventListener("click", () => goToQuestion(state.questionIdx - 1));
$("#q-next").addEventListener("click", () => goToQuestion(state.questionIdx + 1));
$("#qtrack").addEventListener("scroll", () => {
  const t = $("#qtrack");
  const i = Math.round(t.scrollLeft / Math.max(1, t.clientWidth));
  if (i !== state.questionIdx) setQuestion(i);
}, { passive: true });

// ------------------------------------------------------------------ home

async function startSession() {
  state.session = await api("/api/sessions", { method: "POST" });
  history.replaceState(null, "", `#${state.session.id}`);
  openListen("brainstorm");
  $("#type-input").focus(); // type, paste or use own dictation; the mic is one tap away
}

function openListen(phase) {
  state.phase = phase;
  state.variationId = null;
  $("#live-transcript").replaceChildren();
  if (phase === "answers") renderQuestionDeck();
  else $("#qdeck").hidden = true;
  show("listen");
}

$("#btn-start").addEventListener("click", () => startSession().catch(showError));

$("#btn-done-talking").addEventListener("click", async () => {
  const btn = $("#btn-done-talking");
  btn.disabled = true;
  try {
    await sendTyped();
    working("Listening back");
    await waitForUploads();
    recorder.stop(); setMic(false);
    const update = await api(`/api/sessions/${state.session.id}/analyze`, { method: "POST" });
    renderBrief(update);
  } catch (e) { show("listen"); showError(e); }
  finally { btn.disabled = false; }
});

// ------------------------------------------------------------------ brief

function renderBrief(update) {
  const b = update.brief;
  state.questions = update.follow_up_questions || [];
  $("#brief-ack").textContent = update.agent_acknowledgement;
  $("#brief-summary").textContent = b.summary;
  const levels = ["open", "directional", "focused", "specific"];
  document.querySelectorAll("#spec-meter li").forEach((li) => {
    li.classList.toggle("on", levels.indexOf(li.dataset.level) <= levels.indexOf(b.specificity));
  });
  $("#spec-meter").setAttribute("aria-label", `How defined: ${b.specificity}`);
  const facts = [
    ["map-pin", b.destinations_mentioned.join(", "), "Places"], ["calendar", b.timing, "When"], ["clock", b.duration, "How long"],
    ["users", b.travelers, "Who"], ["wallet", b.budget, "Budget"], ["gauge", b.pace, "Pace"], ["bed-double", b.lodging_style, "Stay"],
    ...b.interests.map((x) => ["heart", x, "Loves"]), ...b.must_haves.map((x) => ["star", x, "Must have"]),
    ...b.avoid.map((x) => ["ban", x, "Avoid", "avoid"]),
  ].filter(([, v]) => v);
  $("#brief-facts").replaceChildren(...facts.map(([ic, v, label, cls]) => chip(ic, v, label, cls)));
  $("#questions").replaceChildren(...state.questions.map((q) => h("li", {},
    h("span", { class: "qicon-sm", "aria-hidden": "true" }, icon(TOPIC_ICON[q.topic] || "circle-help")), q.question)));
  $("#btn-answer").hidden = !state.questions.length;
  show("brief");
}

$("#btn-answer").addEventListener("click", () => { stopSpeaking(); openListen("answers"); $("#type-input").focus(); });
$("#btn-show").addEventListener("click", () => { stopSpeaking(); nextRound().catch(showError); });

// ------------------------------------------------------------------ presentation

const deck = createStory({
  h, icon, chip, tip,
  photos: (q, n) => api(`/api/places/photos?q=${encodeURIComponent(q)}&n=${n}&w=1200`),
  config: () => state.config,
  onShare: (btn) => shareTrip(btn).catch(showError),
  onSlide: (vid, section) => {
    if (vid === state.variationId && section === state.section) return;
    recorder.flush(); // close the segment for what was on screen
    state.variationId = vid;
    state.section = section;
    state.phase = section === "close" ? "feedback" : "presentation";
  },
  onPlan: (v) => { cancelCountdown(); deck.pause(); openPlan(v); },
  onCompare: compareReady,
  onDismiss: (label) => dismissHeard(label),
  onRound: (r) => viewRound(r),
  onNextRound: () => startNextRound(),
});

/** Look back at an earlier round (or return to the latest). Listening pauses while looking back. */
function viewRound(r) {
  const latest = state.session.rounds.at(-1);
  state.viewingRound = r.number === latest.number ? null : r.number;
  deck.show(r, { rounds: state.session.rounds, hearing: r.board || [] });
}

// ------------------------------------------------------------------ curating puzzle
// A puzzle that assembles while journeys are curated. Real milestones drive it:
// the brief row completes when the options arrive, and an option's row completes
// when its showcase arrives. Between milestones pieces trickle in at a steady
// pace, but never past the last piece, so the puzzle only finishes when the work does.

const PUZZLE_SECTIONS = ["journey", "stay", "rooms", "tastes", "eat", "do", "days"];
const BRIEF_PIECES = ["sun", "map", "wallet", "calendar", "sparkles"];

function puzzleRow(label, icons) {
  const pieces = icons.map((name, i) => h("span", { class: "piece", style: `--i:${i}` }, icon(name)));
  const row = h("li", { class: "prow" }, h("span", { class: "plabel" }, label), h("span", { class: "pieces" }, ...pieces));
  let filled = 0, timer = null;
  const fill = (n) => {
    for (; filled < Math.min(n, pieces.length); filled++) pieces[filled].classList.add("in");
  };
  return {
    row,
    /** Trickle pieces in every `ms` (jittered), stopping one short of done. */
    trickle(ms) {
      const step = () => {
        if (filled < pieces.length - 1) fill(filled + 1);
        if (filled < pieces.length - 1) timer = setTimeout(step, ms * (0.6 + Math.random() * 0.8));
      };
      timer = setTimeout(step, ms * 0.4);
    },
    complete() { clearTimeout(timer); fill(pieces.length); row.classList.add("done"); },
    stop() { clearTimeout(timer); },
  };
}

function curatingPuzzle() {
  const list = h("ol", { class: "puzzle", "aria-hidden": "true" });
  $("#puzzle-slot").replaceChildren(list);
  const rows = [];
  const add = (label, icons) => { const r = puzzleRow(label, icons); rows.push(r); list.append(r.row); return r; };
  return { add, stop: () => rows.forEach((r) => r.stop()) };
}

async function nextRound() {
  cancelCountdown();
  clearTimeout(feedbackTimer);
  clearTimeout(listenTimer);
  working("Curating journeys");
  const puzzle = curatingPuzzle();
  const brief = puzzle.add("", BRIEF_PIECES);
  brief.trickle(4000);
  try {
    const round = await api(`/api/sessions/${state.session.id}/variations`, { method: "POST" });
    brief.complete();
    // Rich content for every option, in parallel. An option that fails still shows its overview.
    const opts = round.variations.variations;
    let done = 0;
    const progress = () => { $("#working-title").textContent = `Curating journeys ${done}/${opts.length}`; };
    progress();
    round.showcases = round.showcases || {};
    await Promise.allSettled(opts.map(async (v, i) => {
      const row = puzzle.add(v.title, PUZZLE_SECTIONS.map((s) => SECTION_ICON[s]));
      row.trickle(5500 + i * 700);
      try {
        round.showcases[v.id] = await api(`/api/sessions/${state.session.id}/showcase/${encodeURIComponent(v.id)}`, { method: "POST" });
      } catch (e) { console.warn("showcase failed", v.id, e); }
      row.complete();
      done++; progress();
    }));
    state.round = round;
    state.session.rounds = [...(state.session.rounds || []).filter((r) => r.number !== round.number), round];
    state.viewingRound = null;
    await new Promise((r) => setTimeout(r, 700)); // let the last piece land
  } catch (e) { puzzle.stop(); show("brief"); throw e; }
  puzzle.stop();
  startShow();
}

/** Make a read-only link that plays just the story map, and copy it (or open the share sheet). */
async function shareTrip(btn) {
  const { url } = await api(`/api/sessions/${state.session.id}/share`, { method: "POST" });
  const full = new URL(url, location.origin).href;
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    await navigator.share({ title: "Travia journeys", url: full }).catch(() => {});
    return;
  }
  await navigator.clipboard.writeText(full);
  $("#caption").textContent = "Link copied";
  btn.classList.add("done");
  setTimeout(() => btn.classList.remove("done"), 2000);
}

async function startShow() {
  state.phase = "presentation";
  state.variationId = state.section = null;
  $("#caption").textContent = "";
  show("show");
  setShowMic(recorder.running);
  compareUi = null;
  pendingGo = null;
  await deck.show(state.round, { rounds: state.session.rounds || [state.round], hearing: state.round.board || [] });
}

// The mic is opt-in during the show, so it never doubles up with the person's own dictation.
function setShowMic(on) { $("#show-mic").setAttribute("aria-pressed", String(on)); }
$("#show-mic").addEventListener("click", async () => {
  try {
    if (recorder.running) { recorder.stop(); setShowMic(false); }
    else { await recorder.start(); setShowMic(true); preloadBrowserWhisper(); }
  } catch (e) { setShowMic(false); showError(new Error("Microphone access is needed. " + e.message)); }
});

async function submitFeedback(replyEl, actionsEl) {
  clearTimeout(feedbackTimer);
  cancelCountdown();
  if (state.viewingRound || feedbackBusy) return;
  feedbackBusy = true;
  actionsEl.replaceChildren(h("div", { class: "spinner", "aria-label": "Thinking" }));
  try {
    await waitForUploads();
    const fb = await api(`/api/sessions/${state.session.id}/feedback`, { method: "POST" });
    replyEl.textContent = fb.agent_reply;
    state.round.board = fb.board;
    deck.setHearing(fb.board);
    const chosen = state.round.variations.variations.find((v) => v.id === fb.chosen_variation_id);
    const plan = fb.decision === "plan" && chosen;
    const go = plan ? () => { pendingGo = null; openPlan(chosen, fb.plan_level); } : () => { pendingGo = null; nextRound().catch(showError); };
    const label = plan ? "Planning" : fb.decision === "widen" ? "Something different" : `Round ${state.round.number + 1}`;
    pendingGo = go;
    // Claude moves on by itself after a short pause; talking or tapping Wait holds it.
    let left = 8;
    const count = h("span", { class: "countdown" }, `${label} in ${left}s`);
    const wait = h("button", { class: "btn", onclick: () => { cancelCountdown(); actionsEl.replaceChildren(nowBtn); } }, icon("pause"), "Wait");
    const nowBtn = h("button", { class: "btn gold", onclick: () => { cancelCountdown(); go(); } }, icon(plan ? "route" : "refresh-cw"), plan ? "Plan it" : fb.decision === "widen" ? label : `Start round ${state.round.number + 1}`);
    actionsEl.replaceChildren(nowBtn, wait, count);
    countdown = setInterval(() => {
      left -= 1;
      count.textContent = `${label} in ${left}s`;
      if (left <= 0) { cancelCountdown(); go(); }
    }, 1000);
  } catch (e) {
    actionsEl.replaceChildren(h("button", { class: "btn gold", onclick: () => submitFeedback(replyEl, actionsEl) }, "Try again"));
    showError(e);
  } finally {
    feedbackBusy = false;
  }
}

$("#btn-exit").addEventListener("click", () => { cancelCountdown(); clearTimeout(feedbackTimer); deck.pause(); recorder.stop(); setShowMic(false); setMic(false); show("brief"); });

// No spoken voiceover: the presentation is visual. The recorder keeps listening.
function stopSpeaking() {}

// ------------------------------------------------------------------ plan

let planVariation;
function openPlan(v, level) {
  stopSpeaking();
  recorder.stop();
  planVariation = v;
  $("#plan-title").textContent = v.title;
  $("#plan-out").replaceChildren();
  document.querySelectorAll(".level").forEach((b) => b.setAttribute("aria-pressed", "false"));
  show("plan");
  if (level) makePlan(level);
}

document.querySelectorAll(".level").forEach((btn) => {
  btn.prepend(icon(btn.dataset.iconName));
  tip(btn, btn.dataset.tip);
  btn.addEventListener("click", () => makePlan(btn.dataset.level));
});

async function makePlan(level) {
  document.querySelectorAll(".level").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.level === level)));
  const out = $("#plan-out");
  const status = h("p", { class: "muted" }, "Researching");
  out.replaceChildren(h("div", { class: "center" }, h("div", { class: "spinner" }), status));
  try {
    const body = { variation_id: planVariation.id, level };
    await api(`/api/sessions/${state.session.id}/plan/research`, { method: "POST", body });
    status.textContent = "Writing";
    const plan = await api(`/api/sessions/${state.session.id}/plan`, { method: "POST", body });
    out.replaceChildren(...renderPlan(plan));
  } catch (e) { out.replaceChildren(); showError(e); }
}

const link = (text, url) => (url ? h("a", { href: url, target: "_blank", rel: "noopener" }, text) : text);
const table = (head, rows) => h("div", { class: "tablewrap" }, h("table", {},
  h("thead", {}, h("tr", {}, head.map((x) => h("th", {}, x)))),
  h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c ?? "")))))));

function renderPlan(p) {
  const parts = [
    h("p", {}, p.summary),
    h("div", { class: "chips plan-actions" },
      chip("moon", `${p.total_nights}`, "Nights"),
      chip("wallet", p.budget_estimate, "Budget"),
      iconButton("printer", "Print or save as PDF", () => window.print())),
  ];
  const section = (iconName, title, ...body) => parts.push(h("section", {}, h("h3", {}, icon(iconName), title), ...body));
  section("plane", "Flights", table(["Route", "Airlines", "Time", ""], p.flights.map((f) => [
    link(`${f.origin} → ${f.destination}`, f.search_url), f.suggested_carriers.join(", "), f.typical_duration,
    [f.departure_window, f.notes].filter(Boolean).join(". ")])));
  section("bed-double", "Stays", table(["", "Nights", "Hotel", "Area", "Price", ""], p.stays.flatMap((s) => s.hotels.map((ho, i) => [
    i === 0 ? s.stop : "", i === 0 ? s.nights : "", link(ho.name, ho.url), ho.area, ho.price_band,
    [ho.why, ho.room_suggestion].filter(Boolean).join(". ")]))));
  if (p.transfers.length) section("car", "Transfers", table(["From", "To", "How", "Time", ""], p.transfers.map((t) => [
    t.origin, t.destination, [t.primary_mode, t.alternative_mode && `or ${t.alternative_mode}`].filter(Boolean).join(" "), t.duration, t.notes])));
  const tod = { morning: "sunrise", afternoon: "sun-medium", evening: "moon" };
  if (p.days.length) section("calendar", "Days", ...p.days.map((d) => h("div", { class: "day" },
    h("b", {}, d.day),
    h("div", {}, h("strong", {}, `${d.location} · ${d.theme}`),
      d.anchor_activity && h("div", {}, d.anchor_activity),
      Object.keys(tod).filter((k) => d[k]).map((k) => h("div", { class: "tod" }, icon(tod[k]), d[k]))))));
  if (p.dining.length) section("utensils", "Dining", table(["", "Place", "Kind", "Meal", "Book", ""], p.dining.map((d) => [
    d.stop, link(d.name, d.url), d.kind, d.meal, d.reservation_needed ? "Yes" : "", d.why])));
  section("info", "Practical", h("ul", {}, p.practical.map((x) => h("li", {}, x))));
  section("list-checks", "Book in this order", h("ol", {}, p.booking_checklist.map((x) => h("li", {}, x))));
  section("triangle-alert", "Check first", h("ul", { class: "caveat" }, p.caveats.map((x) => h("li", {}, x))));
  return parts;
}

// ------------------------------------------------------------------ boot

async function resume(id) {
  const s = await api(`/api/sessions/${id}`);
  state.session = s;
  const latestBrief = s.rounds.at(-1)?.feedback ? null : s.brief_update;
  if (s.rounds.length) {
    state.round = s.rounds.at(-1);
    if (s.brief_update) renderBrief(s.brief_update);
    stopSpeaking();
    startShow();
  } else if (latestBrief) renderBrief(latestBrief);
  else openListen("brainstorm");
}

async function boot() {
  hydrateIcons();
  loadTooltipPolyfill();
  const cfg = await api("/api/config").catch(() => null);
  state.config = cfg || {};
  if (cfg?.access_code_required && !localStorage.getItem("travia-code")) { show("home"); askForCode(); return; }
  if (cfg && (cfg.mock_llm || cfg.mock_stt)) {
    const badge = $("#mode-badge");
    badge.hidden = false;
    badge.textContent = [cfg.mock_llm && "mock planner", cfg.mock_stt && "mock voice"].filter(Boolean).join(" · ");
  }
  const id = location.hash.slice(1);
  if (id) return resume(id).catch((e) => { showError(e); show("home"); });
  show("home");
  const recent = await api("/api/sessions").catch(() => []);
  if (recent.length) {
    $("#recent").hidden = false;
    $("#recent-list").replaceChildren(...recent.slice(0, 6).map(tripCard));
  }
}

const STAGE = {
  starting: ["mic", "Started"], briefing: ["list-checks", "Briefed"], exploring: ["compass", "Exploring"],
  refining: ["sparkles", "Refining"], planned: ["route", "Planned"],
};

/** A saved trip: photo, what it is, how far along, and a one-tap Resume. */
function tripCard(r) {
  const [stageIcon, stageLabel] = STAGE[r.stage] || STAGE.starting;
  const fig = h("figure", { class: "ph trip-ph" }, h("span", { class: "ph-icon", "aria-hidden": "true" }, icon("palmtree")));
  tripPhoto(r).then((url) => {
    if (!url) return;
    const img = h("img", { src: url, alt: "", decoding: "async" });
    img.addEventListener("load", () => fig.classList.add("loaded"));
    fig.prepend(img);
  });
  const resume = () => { location.hash = r.id; location.reload(); };
  return h("li", {}, h("article", { class: "trip" },
    fig,
    h("div", { class: "trip-body" },
      h("p", { class: "trip-title", title: r.summary || "" }, r.summary || "Untitled trip"),
      r.options?.length ? h("p", { class: "trip-opts muted" }, r.options.join(" · ")) : null,
      h("div", { class: "trip-meta" },
        h("span", { class: `stage stage-${r.stage}` }, icon(stageIcon), stageLabel),
        h("small", { class: "muted" }, new Date(r.created_at * 1000).toLocaleDateString()))),
    h("button", { type: "button", class: "btn gold trip-go", onclick: resume, "aria-label": `Resume: ${r.summary || "trip"}` }, icon("play"), "Resume")));
}

async function tripPhoto(r) {
  try {
    if (r.photo_query && state.config.place_photos) {
      const res = await api(`/api/places/photos?q=${encodeURIComponent(r.photo_query)}&n=1&w=400`);
      if (res?.photos?.[0]?.url) return res.photos[0].url;
    }
    if (r.wiki) {
      const p = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(r.wiki.replaceAll(" ", "_"))}`).then((x) => (x.ok ? x.json() : null));
      return p?.thumbnail?.source || null;
    }
  } catch { /* fall back to the icon */ }
  return null;
}
boot();
