// Travia front end: brainstorm -> brief -> presentation -> feedback -> plan.
// Plain ES modules, no build step.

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
  round: null,              // latest Round from the server
  slideIndex: 0,
  voiceOn: true,
  speaking: false,
  config: {},
};

// ------------------------------------------------------------------ views

const views = ["home", "listen", "brief", "working", "show", "plan"];
function show(name) {
  for (const v of views) $(`#view-${v}`).hidden = v !== name;
  if (name !== "show" && document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
function working(title, sub = "This can take a minute.") {
  $("#working-title").textContent = title;
  $("#working-sub").textContent = sub;
  show("working");
}

// ------------------------------------------------------------------ recording
// Records in short, self-contained segments so each can be transcribed on its
// own while the person keeps talking. Each segment is tagged with the phase and
// the option on screen when it started.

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
    const meta = { phase: state.phase, variationId: state.variationId, discard: state.speaking };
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
    $("#mic-status").textContent = "The speech model couldn't load. You can type instead.";
  };
  worker.onmessage = ({ data }) => {
    if (data.type === "progress" && data.data?.status === "progress" && data.data.file?.endsWith(".onnx")) {
      $("#mic-status").textContent = `Loading the speech model… ${Math.round(data.data.progress || 0)}%`;
    } else if (data.type === "ready") {
      if (recorder.running) $("#mic-status").textContent = "Listening… tap to pause";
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
        method: "POST", body: { phase: meta.phase, text, variation_id: meta.variationId },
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
  $("#btn-mic").setAttribute("aria-pressed", String(on));
  $("#btn-mic").setAttribute("aria-label", on ? "Stop recording" : "Start recording");
  $("#mic-status").textContent = on ? "Listening… tap to pause" : "Tap to start talking";
}

$("#btn-mic").addEventListener("click", async () => {
  try {
    if (recorder.running) { recorder.stop(); setMic(false); }
    else { await recorder.start(); setMic(true); preloadBrowserWhisper(); }
  } catch (e) { showError(new Error("Microphone access is needed to listen. " + e.message)); }
});

$("#type-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#type-input").value.trim();
  if (!text) return;
  $("#type-input").value = "";
  addTranscriptLine(text);
  await api(`/api/sessions/${state.session.id}/text`, { method: "POST", body: { phase: state.phase, text } }).catch(showError);
});

// ------------------------------------------------------------------ home

async function startSession() {
  state.session = await api("/api/sessions", { method: "POST" });
  history.replaceState(null, "", `#${state.session.id}`);
  openListen("brainstorm");
}

function openListen(phase) {
  state.phase = phase;
  state.variationId = null;
  $("#live-transcript").replaceChildren();
  const brainstorm = phase === "brainstorm";
  $("#listen-eyebrow").textContent = brainstorm ? "Brainstorm" : "Your answers";
  $("#listen-title").textContent = brainstorm ? "I'm listening." : "Tell me more.";
  $("#listen-hint").textContent = brainstorm
    ? "Where, when, who, what you love, what you don't. Half-formed ideas are perfect."
    : "Answer any of the questions, in any order. Skip what you don't know yet.";
  show("listen");
}

$("#btn-start").addEventListener("click", () => startSession().catch(showError));

$("#btn-done-talking").addEventListener("click", async () => {
  const btn = $("#btn-done-talking");
  btn.disabled = true;
  try {
    working("Listening back", "Shaping your brief.");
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
  $("#brief-ack").textContent = update.agent_acknowledgement;
  $("#brief-summary").textContent = b.summary;
  const levels = ["open", "directional", "focused", "specific"];
  document.querySelectorAll("#spec-meter li").forEach((li) => {
    li.classList.toggle("on", levels.indexOf(li.dataset.level) <= levels.indexOf(b.specificity));
  });
  const facts = [
    ["Places", b.destinations_mentioned.join(", ")], ["When", b.timing], ["How long", b.duration],
    ["Who", b.travelers], ["Budget", b.budget], ["Pace", b.pace], ["Stay", b.lodging_style],
    ["Loves", b.interests.join(", ")], ["Must have", b.must_haves.join(", ")], ["Avoid", b.avoid.join(", ")],
  ].filter(([, v]) => v);
  $("#brief-facts").replaceChildren(...facts.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
  $("#questions").replaceChildren(...update.follow_up_questions.map((q) => h("li", {}, q.question, h("span", {}, q.why))));
  show("brief");
  if (state.voiceOn) speak(`${update.agent_acknowledgement} ${update.follow_up_questions.map((q) => q.question).join(" ")}`);
}

$("#btn-answer").addEventListener("click", () => { stopSpeaking(); openListen("answers"); });
$("#btn-show").addEventListener("click", () => { stopSpeaking(); nextRound().catch(showError); });

// ------------------------------------------------------------------ presentation

async function nextRound() {
  working("Curating your journeys", "Choosing destinations, routes and the story for each one.");
  try {
    state.round = await api(`/api/sessions/${state.session.id}/variations`, { method: "POST" });
  } catch (e) { show("brief"); throw e; }
  startShow();
}

function slides() {
  const r = state.round.variations;
  return [{ kind: "intro" }, ...r.variations.map((v) => ({ kind: "option", v })), { kind: "close" }];
}

async function startShow() {
  state.slideIndex = 0;
  state.phase = "presentation";
  show("show");
  document.documentElement.requestFullscreen?.().catch(() => {});
  try { await recorder.start(); } catch (e) { $("#caption").textContent = "Microphone is off. You can still react in the last slide."; }
  renderSlide("forward");
}

function goTo(index) {
  const all = slides();
  if (index < 0 || index >= all.length || index === state.slideIndex) return;
  const dir = index > state.slideIndex ? "forward" : "backward";
  recorder.flush(); // close the segment for the option that was on screen
  state.slideIndex = index;
  renderSlide(dir);
}

function renderSlide(direction) {
  stopSpeaking();
  const all = slides();
  const s = all[state.slideIndex];
  state.variationId = s.kind === "option" ? s.v.id : null;
  state.phase = s.kind === "close" ? "feedback" : "presentation";
  $("#slide-count").textContent = `${state.slideIndex + 1} / ${all.length}`;
  const update = () => {
    const el = s.kind === "option" ? optionSlide(s.v, state.slideIndex, all.length - 2) : s.kind === "intro" ? introSlide() : closeSlide();
    $("#slide").replaceWith(el);
    if (s.kind === "option") drawMap(s.v);
  };
  if (document.startViewTransition) document.startViewTransition({ update, types: [direction] });
  else update();

  const text = s.kind === "option" ? s.v.narration : s.kind === "intro" ? state.round.variations.round_intro : state.round.variations.closing_prompt;
  if (state.voiceOn) setTimeout(() => speak(text), 500);
}

const roman = (n) => ["I", "II", "III", "IV", "V", "VI"][n - 1] || n;

function introSlide() {
  return h("div", { id: "slide", class: "slide text-only" },
    h("div", { class: "bg", style: "background: radial-gradient(circle at 30% 30%, #2a2414, #000 70%)" }),
    h("div", { class: "content" },
      h("div", {},
        h("p", { class: "eyebrow" }, `Round ${state.round.number}`),
        h("h1", {}, state.round.number === 1 ? "A few journeys, chosen for you" : "Closer to what you love"),
        h("p", { class: "tagline" }, state.round.variations.round_intro),
        h("div", { class: "slide-actions" }, h("button", { class: "btn gold", onclick: () => goTo(1) }, "Begin")))));
}

function optionSlide(v, index, total) {
  const bg = h("div", { class: "bg" });
  const credit = h("div", { class: "credit" });
  loadImage(v.stops[0]?.wikipedia_title || v.stops[0]?.name, bg, credit);
  const facts = h("dl", { class: "facts" },
    h("dt", {}, "Best time"), h("dd", {}, v.best_season),
    h("dt", {}, "Budget"), h("dd", {}, v.budget_per_person),
    h("dt", {}, "Getting there"), h("dd", {}, v.travel_effort));
  return h("div", { id: "slide", class: "slide" },
    bg, h("div", { class: "shade" }),
    h("div", { class: "content" },
      h("div", {},
        h("p", { class: "eyebrow" }, `Journey ${roman(index)} of ${roman(total)} · ${v.differs_by}`),
        h("p", { class: "route" }, v.stops.map((s) => s.nights ? `${s.name} · ${s.nights}n` : s.name).join("  →  ")),
        h("h1", {}, v.title),
        h("p", { class: "tagline" }, v.tagline),
        h("div", { class: "mood" }, v.mood_words.map((w) => h("span", {}, w))),
        h("ul", { class: "highlights" }, v.highlights.map((x) => h("li", {}, x))),
        h("p", { class: "why" }, v.why_it_fits),
        h("div", { class: "slide-actions" },
          h("button", { class: "btn gold", onclick: () => openPlan(v) }, "Plan this journey"),
          h("button", { class: "btn ghost", onclick: () => speak(v.narration) }, "Hear it again"))),
      h("div", { class: "side" }, h("div", { class: "map", id: "map" }), facts)),
    credit);
}

function closeSlide() {
  const reply = h("p", { class: "reply" });
  const actions = h("div", { class: "slide-actions" },
    h("button", { class: "btn gold", onclick: () => submitFeedback(reply, actions) }, "Here's what I think"));
  return h("div", { id: "slide", class: "slide text-only" },
    h("div", { class: "bg", style: "background: radial-gradient(circle at 70% 40%, #2a2414, #000 70%)" }),
    h("div", { class: "content" },
      h("div", {},
        h("p", { class: "eyebrow" }, "Your reactions"),
        h("h1", {}, "Which stayed with you?"),
        h("p", { class: "tagline" }, state.round.variations.closing_prompt),
        h("p", { class: "muted" }, "Say it out loud, then press the button. For example: “I loved the second one, let's plan it, directional is enough.”"),
        reply, actions)));
}

async function submitFeedback(replyEl, actionsEl) {
  stopSpeaking();
  actionsEl.replaceChildren(h("span", { class: "muted" }, "Thinking about what you said…"));
  try {
    await waitForUploads();
    const fb = await api(`/api/sessions/${state.session.id}/feedback`, { method: "POST" });
    replyEl.textContent = fb.agent_reply;
    if (state.voiceOn) speak(fb.agent_reply);
    const chosen = state.round.variations.variations.find((v) => v.id === fb.chosen_variation_id);
    const buttons = [];
    if (fb.decision === "plan" && chosen) {
      buttons.push(h("button", { class: "btn gold", onclick: () => openPlan(chosen, fb.plan_level) }, `Plan “${chosen.title}”`));
      buttons.push(h("button", { class: "btn ghost", onclick: () => nextRound().catch(showError) }, "Show me another round first"));
    } else {
      buttons.push(h("button", { class: "btn gold", onclick: () => nextRound().catch(showError) },
        fb.decision === "widen" ? "Show me something different" : "Show me the refined options"));
    }
    actionsEl.replaceChildren(...buttons);
  } catch (e) {
    actionsEl.replaceChildren(h("button", { class: "btn gold", onclick: () => submitFeedback(replyEl, actionsEl) }, "Try again"));
    showError(e);
  }
}

$("#btn-prev").addEventListener("click", () => goTo(state.slideIndex - 1));
$("#btn-next").addEventListener("click", () => goTo(state.slideIndex + 1));
$("#btn-exit").addEventListener("click", () => { stopSpeaking(); recorder.stop(); show("brief"); });
$("#btn-voice").addEventListener("click", (e) => {
  state.voiceOn = !state.voiceOn;
  e.currentTarget.setAttribute("aria-pressed", String(state.voiceOn));
  e.currentTarget.textContent = state.voiceOn ? "Voice on" : "Voice off";
  if (!state.voiceOn) stopSpeaking();
});
document.addEventListener("keydown", (e) => {
  if ($("#view-show").hidden || e.target.closest("input, textarea")) return;
  if (e.key === "ArrowRight" || e.key === "PageDown") goTo(state.slideIndex + 1);
  if (e.key === "ArrowLeft" || e.key === "PageUp") goTo(state.slideIndex - 1);
  if (e.key === " ") { e.preventDefault(); stopSpeaking(); }
});

// ------------------------------------------------------------------ images and maps

const imageCache = new Map();
async function loadImage(title, bgEl, creditEl) {
  if (!title) return;
  try {
    if (!imageCache.has(title)) {
      const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replaceAll(" ", "_"))}`);
      imageCache.set(title, res.ok ? await res.json() : null);
    }
    const page = imageCache.get(title);
    const src = page?.originalimage?.source || page?.thumbnail?.source;
    if (!src) return;
    bgEl.style.backgroundImage = `url("${src}")`;
    creditEl.replaceChildren("Photo: ", h("a", { href: page.content_urls?.desktop?.page, target: "_blank", rel: "noopener" }, "Wikipedia / Wikimedia Commons"));
  } catch { /* the gradient stays */ }
}

let map;
function drawMap(v) {
  if (!window.L || !document.getElementById("map")) return;
  map?.remove();
  map = L.map("map", { zoomControl: false, attributionControl: true, scrollWheelZoom: false });
  L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; CARTO',
  }).addTo(map);
  const pts = v.stops.map((s) => [s.latitude, s.longitude]);
  pts.forEach((p, i) => L.circleMarker(p, { radius: 7, color: "#c9a45c", fillColor: "#c9a45c", fillOpacity: 0.9 })
    .addTo(map).bindTooltip(v.stops[i].name, { permanent: true, direction: "right", className: "" }));
  if (pts.length > 1) L.polyline(pts, { color: "#c9a45c", weight: 2, dashArray: "4 6" }).addTo(map);
  if (pts.length === 1) map.setView(pts[0], 8);
  else map.fitBounds(pts, { padding: [40, 40] });
}

// ------------------------------------------------------------------ voice (browser speech synthesis)

let voice;
function pickVoice() {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith("en"));
  const preferred = ["Daniel", "Google UK English Male", "Serena", "Arthur", "Samantha", "Google US English"];
  voice = preferred.map((n) => voices.find((v) => v.name.includes(n))).find(Boolean) || voices[0];
}
if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }

function speak(text) {
  if (!("speechSynthesis" in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  if (voice) u.voice = voice;
  u.rate = 0.95;
  // Keep what the traveler said before the voice started; drop what the mic heard while it spoke.
  u.onstart = () => { state.speaking = true; recorder.flush(false); $("#show-mic").classList.add("paused"); };
  const done = () => {
    if (!state.speaking) return;
    state.speaking = false; recorder.flush(true); $("#show-mic").classList.remove("paused");
  };
  u.onend = done;
  u.onerror = done;
  speechSynthesis.speak(u);
}
function stopSpeaking() {
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  if (state.speaking) { state.speaking = false; recorder.flush(true); }
  $("#show-mic").classList.remove("paused");
}

// ------------------------------------------------------------------ plan

let planVariation;
function openPlan(v, level) {
  stopSpeaking();
  recorder.stop();
  planVariation = v;
  $("#plan-title").textContent = `${v.title}: how much detail would you like?`;
  $("#plan-out").replaceChildren();
  document.querySelectorAll(".level").forEach((b) => b.setAttribute("aria-pressed", "false"));
  show("plan");
  if (level) makePlan(level);
}

document.querySelectorAll(".level").forEach((btn) => btn.addEventListener("click", () => makePlan(btn.dataset.level)));

async function makePlan(level) {
  document.querySelectorAll(".level").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.level === level)));
  const out = $("#plan-out");
  out.replaceChildren(h("div", { class: "center" }, h("div", { class: "spinner" }),
    h("p", { class: "muted" }, "Researching hotels, flights and tables. This takes a minute or two.")));
  try {
    const body = { variation_id: planVariation.id, level };
    await api(`/api/sessions/${state.session.id}/plan/research`, { method: "POST", body });
    out.querySelector("p").textContent = "Research done. Writing your plan…";
    const plan = await api(`/api/sessions/${state.session.id}/plan`, { method: "POST", body });
    out.replaceChildren(...renderPlan(plan));
    $("#plan-title").textContent = planVariation.title;
  } catch (e) { out.replaceChildren(); showError(e); }
}

const link = (text, url) => (url ? h("a", { href: url, target: "_blank", rel: "noopener" }, text) : text);
const table = (head, rows) => h("table", {}, h("thead", {}, h("tr", {}, head.map((x) => h("th", {}, x)))),
  h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c ?? ""))))));

function renderPlan(p) {
  const parts = [
    h("p", { class: "lede" }, p.summary),
    h("p", { class: "muted" }, `${p.total_nights} nights · ${p.budget_estimate} · level: ${p.level}`),
    h("div", { class: "actions plan-actions" }, h("button", { class: "btn ghost", onclick: () => window.print() }, "Print or save as PDF")),
  ];
  const section = (title, ...body) => parts.push(h("section", {}, h("h3", {}, title), ...body));
  section("Flights", table(["Route", "Carriers", "Time", "Notes"], p.flights.map((f) => [
    link(`${f.origin} → ${f.destination}`, f.search_url), f.suggested_carriers.join(", "), f.typical_duration,
    [f.departure_window, f.notes].filter(Boolean).join(". ")])));
  section("Where to stay", table(["Stop", "Nights", "Hotel", "Area", "Price", "Why"], p.stays.flatMap((s) => s.hotels.map((ho, i) => [
    i === 0 ? s.stop : "", i === 0 ? s.nights : "", link(ho.name, ho.url), ho.area, ho.price_band,
    [ho.why, ho.room_suggestion].filter(Boolean).join(". ")]))));
  if (p.transfers.length) section("Getting between stops", table(["From", "To", "How", "Time", "Notes"], p.transfers.map((t) => [
    t.origin, t.destination, [t.primary_mode, t.alternative_mode && `or ${t.alternative_mode}`].filter(Boolean).join(" "), t.duration, t.notes])));
  if (p.days.length) section("Day by day", ...p.days.map((d) => h("div", { class: "day" },
    h("b", {}, `Day ${d.day}`),
    h("div", {}, h("strong", {}, `${d.location}: ${d.theme}`),
      d.anchor_activity && h("div", {}, d.anchor_activity),
      ["morning", "afternoon", "evening"].filter((k) => d[k]).map((k) => h("div", { class: "muted" }, `${k[0].toUpperCase() + k.slice(1)}: ${d[k]}`))))));
  if (p.dining.length) section("Where to eat", table(["Stop", "Place", "Kind", "Meal", "Book ahead", "Why"], p.dining.map((d) => [
    d.stop, link(d.name, d.url), d.kind, d.meal, d.reservation_needed ? "Yes" : "No", d.why])));
  section("Practical", h("ul", {}, p.practical.map((x) => h("li", {}, x))));
  section("Booking checklist", h("ol", {}, p.booking_checklist.map((x) => h("li", {}, x))));
  section("Check before booking", h("ul", { class: "caveat" }, p.caveats.map((x) => h("li", {}, x))));
  return parts;
}

// ------------------------------------------------------------------ boot

async function resume(id) {
  const s = await api(`/api/sessions/${id}`);
  state.session = s;
  if (s.rounds.length) {
    state.round = s.rounds.at(-1);
    if (s.brief_update) renderBrief(s.brief_update);
    stopSpeaking();
    startShow();
  } else if (s.brief_update) renderBrief(s.brief_update);
  else openListen("brainstorm");
}

async function boot() {
  const cfg = await api("/api/config").catch(() => null);
  state.config = cfg || {};
  if (cfg?.access_code_required && !localStorage.getItem("travia-code")) { show("home"); askForCode(); return; }
  if (cfg && (cfg.mock_llm || cfg.mock_stt)) {
    const badge = $("#mode-badge");
    badge.hidden = false;
    badge.textContent = [cfg.mock_llm && "mock planner", cfg.mock_stt && "mock transcription"].filter(Boolean).join(" · ");
  }
  const id = location.hash.slice(1);
  if (id) return resume(id).catch((e) => { showError(e); show("home"); });
  show("home");
  const recent = await api("/api/sessions").catch(() => []);
  if (recent.length) {
    $("#recent").hidden = false;
    $("#recent-list").replaceChildren(...recent.slice(0, 5).map((r) => h("li", {},
      h("a", { href: `#${r.id}`, onclick: () => setTimeout(() => location.reload()) },
        r.summary || "Untitled brainstorm", h("span", { class: "muted" }, `  ·  ${new Date(r.created_at * 1000).toLocaleDateString()} · ${r.rounds} rounds`)))));
  }
}
boot();
