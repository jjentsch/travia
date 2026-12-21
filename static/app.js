// Travia front end: brainstorm -> brief -> presentation -> feedback -> plan.
// Plain ES modules, no build step.

import { ICONS } from "./icons.js";
import { createDeck, SECTION_ICON } from "./deck.js";

const $ = (sel) => document.querySelector(sel);

/** Tiny DOM builder. Text is always set as text, never HTML. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ------------------------------------------------------------------ icons and tooltips

/** A decorative Lucide icon. The control around it carries the accessible name. */
function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "i");
  svg.innerHTML = ICONS[name] || ICONS["circle-help"]; // static, trusted markup from icons.js
  return svg;
}

/** Replace <span data-icon="name"> placeholders in static HTML with SVG icons. */
function hydrateIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => el.replaceWith(icon(el.dataset.icon)));
}

let tipCount = 0;
/** Attach a short tooltip (popover="hint" opened by interestfor) to a button or link. */
function tip(trigger, text) {
  if (!text) return trigger;
  const id = `tip-${++tipCount}`;
  const pop = h("div", { id, class: "tip" }, text);
  pop.setAttribute("popover", "hint"); // attribute, not the IDL property (polyfill caveat)
  trigger.setAttribute("interestfor", id);
  // Explicit anchor so positioning works where the implicit anchor is not available.
  trigger.style.setProperty("anchor-name", `--${id}`);
  pop.style.setProperty("position-anchor", `--${id}`);
  const name = (trigger.getAttribute("aria-label") || trigger.textContent || "").trim().replace(/\s+/g, " ");
  if (name !== text) {
    pop.setAttribute("role", "tooltip");
    trigger.setAttribute(name ? "aria-describedby" : "aria-labelledby", id);
  }
  queueMicrotask(() => trigger.isConnected ? trigger.after(pop) : document.body.append(pop));
  return trigger;
}

/** An icon chip with a tooltip: icon + short value, label on hover/focus/long-press. */
function chip(iconName, value, label, cls = "") {
  return tip(h("button", { type: "button", class: `chip ${cls}` }, icon(iconName), value), label);
}

/** Icon-only button with an accessible name and a tooltip of the same words. */
function iconButton(iconName, label, onclick, cls = "iconbtn") {
  return tip(h("button", { type: "button", class: cls, "aria-label": label, onclick }, icon(iconName)), label);
}

function loadTooltipPolyfill() {
  if ("interestForElement" in HTMLButtonElement.prototype) return;
  const s = document.createElement("script");
  s.src = "/static/vendor/interestfor/interestfor.min.js";
  document.head.append(s);
}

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
  if (name !== "show" && document.fullscreenElement) document.exitFullscreen().catch(() => {});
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
    if (text && meta.phase === "presentation") $("#caption").textContent = `“${text}”`;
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
    if (text && meta.phase === "presentation") $("#caption").textContent = `“${text}”`;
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
  $("#caption").textContent = `“${text}”`;
  await api(`/api/sessions/${state.session.id}/text`, {
    method: "POST", body: { phase: state.phase, text, variation_id: state.variationId, section: state.section },
  }).catch(showError);
});
$("#show-input").addEventListener("keydown", (e) => {
  e.stopPropagation(); // keep arrow keys in the box, not the deck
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

const deck = createDeck({
  h, icon, chip, tip, api,
  config: () => state.config,
  onSlide: (vid, section) => {
    if (vid === state.variationId && section === state.section) return;
    recorder.flush(); // close the segment for what was on screen
    state.variationId = vid;
    state.section = section;
    state.phase = section === "close" ? "feedback" : "presentation";
  },
  onPlan: (v) => openPlan(v),
  onDone: (reply, actions) => submitFeedback(reply, actions),
});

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
    await new Promise((r) => setTimeout(r, 700)); // let the last piece land
  } catch (e) { puzzle.stop(); show("brief"); throw e; }
  puzzle.stop();
  startShow();
}

async function startShow() {
  state.phase = "presentation";
  state.variationId = state.section = null;
  $("#caption").textContent = "";
  show("show");
  document.documentElement.requestFullscreen?.().catch(() => {});
  setShowMic(recorder.running);
  await deck.show(state.round);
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
  stopSpeaking();
  actionsEl.replaceChildren(h("div", { class: "spinner", "aria-label": "Thinking" }));
  try {
    await waitForUploads();
    const fb = await api(`/api/sessions/${state.session.id}/feedback`, { method: "POST" });
    replyEl.textContent = fb.agent_reply;
    const chosen = state.round.variations.variations.find((v) => v.id === fb.chosen_variation_id);
    const buttons = [];
    if (fb.decision === "plan" && chosen) {
      buttons.push(h("button", { class: "btn gold", onclick: () => openPlan(chosen, fb.plan_level) }, icon("route"), "Plan it"));
      buttons.push(iconButton("sparkles", "Another round", () => nextRound().catch(showError)));
    } else {
      buttons.push(h("button", { class: "btn gold", onclick: () => nextRound().catch(showError) }, icon("sparkles"),
        fb.decision === "widen" ? "Something different" : "Refine"));
    }
    actionsEl.replaceChildren(...buttons);
  } catch (e) {
    actionsEl.replaceChildren(h("button", { class: "btn gold", onclick: () => submitFeedback(replyEl, actionsEl) }, "Try again"));
    showError(e);
  }
}

$("#btn-exit").addEventListener("click", () => { recorder.stop(); setShowMic(false); setMic(false); show("brief"); });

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
    $("#recent-list").replaceChildren(...recent.slice(0, 5).map((r) => h("li", {},
      h("a", { href: `#${r.id}`, onclick: () => setTimeout(() => location.reload()) },
        icon("compass"), h("span", {}, r.summary || "Untitled"),
        h("small", { class: "muted" }, new Date(r.created_at * 1000).toLocaleDateString())))));
  }
}
boot();
