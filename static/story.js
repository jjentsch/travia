// The presentation as a story map that plays on its own.
//
// It follows the trip stop by stop. Travel scenes are map-first (MapLibre GL JS,
// BSD-3, vendored; OpenFreeMap tiles, no key) with a small card. When we arrive
// somewhere, photos take over (the hotel, its rooms, food, things to do) and the
// map shrinks to a corner, then grows again for the next leg. A timeline along
// the bottom shows the whole trip for the option on screen, then each day. It plays like a video: the camera flies between stops and the
// card changes with it. Pause, scrub, or tap any part of the timeline to jump.
// Our own small timeline engine drives it (requestAnimationFrame), so there is
// no extra animation dependency.

export const SECTION_ICON = {
  overview: "sparkles", journey: "plane", stay: "bed-double", rooms: "door-open", tastes: "chef-hat",
  eat: "utensils", do: "compass", days: "calendar", close: "heart",
};
const MODE_ICON = { flight: "plane", train: "train-front", car: "car", boat: "ship", transfer: "car", walk: "footprints" };
const KIND_ICON = {
  beach: "palmtree", water: "waves", boat: "sailboat", hike: "mountain", culture: "landmark", food: "utensils",
  wine: "wine", spa: "flower-2", nightlife: "martini", shopping: "shopping-bag", nature: "trees", adventure: "compass", other: "star",
};
const GOLD = "#b08a3e";
const OPENFREEMAP_STYLE = "https://tiles.openfreemap.org/styles/positron";

/** "10h 30m" + "1h 15m" -> "11h 45m". Unparseable durations are skipped. */
function sumDurations(list) {
  let mins = 0, any = false;
  for (const d of list) {
    const m = /(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+)\s*m)?/i.exec(d || "");
    if (m && (m[1] || m[2])) { any = true; mins += Math.round(parseFloat(m[1] || 0) * 60) + parseInt(m[2] || 0, 10); }
  }
  if (!any) return null;
  const hh = Math.floor(mins / 60), mm = mins % 60;
  return hh ? `${hh}h${mm ? ` ${mm}m` : ""}` : `${mm}m`;
}

export function createStory({ h, icon, chip, tip, photos, config, onSlide = () => {}, onPlan, onCompare, onShare, onDismiss, onRound, onNextRound, shared = false }) {
  const root = document.querySelector("#story");
  const mapEl = root.querySelector(".story-map");
  const cardEl = root.querySelector(".story-card");
  const compareEl = root.querySelector(".story-compare");
  const tabsEl = root.querySelector(".story-tabs");
  const trackEl = root.querySelector(".story-track");
  const playBtn = root.querySelector(".story-play");
  const hearingEl = root.querySelector(".story-hearing");
  let rounds = [];
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  let round = null, scenes = [], optionStart = [], total = 0;
  let t = 0, playing = false, cur = -1, last = 0, raf = 0;
  let map = null, mapReady = null, markers = [], markerVid = null;
  const cards = new Map();
  const photoCache = new Map();

  // ---------------------------------------------------------------- photos (Places, then Wikipedia)

  function placePhotos(query, n) {
    const k = `${query}|${n}`;
    if (!photoCache.has(k)) photoCache.set(k, photos(query, n).catch(() => null));
    return photoCache.get(k);
  }
  function wikiPhoto(title) {
    const k = `wiki|${title}`;
    if (!photoCache.has(k)) {
      photoCache.set(k, fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replaceAll(" ", "_"))}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((p) => (p && (p.originalimage?.source || p.thumbnail?.source)
          ? { url: p.originalimage?.source || p.thumbnail?.source, attributions: [{ name: "Wikimedia Commons", uri: p.content_urls?.desktop?.page }] }
          : null))
        .catch(() => null));
    }
    return photoCache.get(k);
  }
  /** One photo. `optional` photos disappear when there is nothing to show (used for the extra gallery shots). */
  function photo({ q, idx = 0, n = 1, wiki, cls = "", fallbackIcon = "image", optional = false }) {
    const fig = h("figure", { class: `ph ${cls}` }, h("span", { class: "ph-icon", "aria-hidden": "true" }, icon(fallbackIcon)));
    (async () => {
      let p = null;
      if (q && config().place_photos) { const r = await placePhotos(q, n); p = r?.photos?.[idx] || (optional ? null : r?.photos?.[0]); }
      if (!p && wiki && !optional) p = await wikiPhoto(wiki);
      if (!p?.url) { if (optional) fig.remove(); return; }
      const img = h("img", { src: p.url, alt: "", decoding: "async" });
      img.addEventListener("load", () => fig.classList.add("loaded"));
      fig.prepend(img);
      // Credits stay one tap away (Google and Wikimedia ask for them) instead of printed over the photo.
      const credits = (p.attributions || []).filter((a) => a.name);
      if (credits.length) {
        const names = credits.map((a) => a.name).join(", ");
        const cap = h("figcaption", {}, "Photo: ", credits.map((a, i) => [i ? ", " : "", a.uri ? h("a", { href: a.uri, target: "_blank", rel: "noopener" }, a.name) : a.name]));
        const btn = h("button", { type: "button", class: "ph-credit", "aria-label": `Photo by ${names}`, title: `Photo: ${names}`,
          onclick: (e) => { e.stopPropagation(); fig.classList.toggle("credit-open"); } }, icon("info"));
        fig.append(btn, cap);
      }
    })();
    return fig;
  }

  /** Generated labels sometimes start lowercase ("infinity pool"); show them in sentence case. */
const KEEP_AS_IS = new Set(["id", "variation_id", "place_query", "wikipedia_title", "mode", "activity_kinds", "verdict", "photo_query"]);
const capFirst = (x) => (typeof x === "string" && /^[a-z]/.test(x) ? x[0].toUpperCase() + x.slice(1) : x);
function sentenceCase(o) {
  if (Array.isArray(o)) return o.map(sentenceCase);
  if (typeof o === "string") return capFirst(o);
  if (!o || typeof o !== "object") return o;
  const out = {};
  for (const [k, val] of Object.entries(o)) out[k] = KEEP_AS_IS.has(k) ? val : sentenceCase(val);
  return out;
}

  // Always ask for the same number of photos per kind of place, so each place is fetched once.
  const HOTEL_N = 8, SPOT_N = 3;
  /** A photo collage: the first shot is the hero, the rest fill in around it. */
  function gallery(q, from, count, { wiki, fallbackIcon = "image", n = HOTEL_N } = {}) {
    return h("div", { class: "gallery" }, Array.from({ length: count }, (_, k) =>
      photo({ q, n, idx: from + k, wiki: k ? null : wiki, fallbackIcon, optional: k > 0 })));
  }

  // ---------------------------------------------------------------- scenes

  const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
  const nearest = (pt, list, at) => {
    let best = -1, bd = Infinity;
    list.forEach((x, i) => { const d = d2(pt, at(x)); if (Number.isFinite(d) && d < bd) { bd = d; best = i; } });
    return best;
  };

  /** Scenes follow the days of the trip. A day you travel shows the map and the leg; the day you arrive
   *  somewhere shows the hotel, its rooms, then the food and things to do there; other days show that day's
   *  plan. Each stay goes with the leg that lands nearest to it; each restaurant and activity goes with the
   *  nearest hotel. */
  function buildScenes() {
    scenes = []; optionStart = [];
    const opts = round.variations.variations;
    opts.forEach((v, oi) => {
      const sc = round.showcases?.[v.id];
      optionStart.push(scenes.length);
      const add = (s) => scenes.push({ vid: v.id, v, sc, oi, ...s });
      add({ kind: "overview", dur: 6, label: v.title });
      if (!sc) return;
      const legs = sc.getting_there || [], stays = sc.stays || [], days = sc.days || [];
      const hotelAt = (st) => [st.hotel.longitude, st.hotel.latitude];
      let floor = -1;
      const stayLeg = stays.map((st) => {
        const i = nearest(hotelAt(st), legs, (g) => [g.dest_lon, g.dest_lat]);
        floor = Math.max(floor, i);
        return floor;
      });
      const byStay = (items) => {
        const out = stays.map(() => []);
        (items || []).forEach((x, k) => {
          const j = stays.length ? Math.max(0, nearest([x.longitude, x.latitude], stays, hotelAt)) : -1;
          if (j >= 0) out[j].push({ x, k });
        });
        return out;
      };
      const tastes = byStay(sc.tastes), eat = byStay(sc.eat_nearby), dos = byStay(sc.do_nearby);
      const legShown = new Set(), stayShown = new Set();
      const travel = (i, dayNo) => {
        legShown.add(i);
        const g = legs[i];
        add({ kind: "journey", leg: i, dayNo, dur: 4.5, label: `${dayNo ? `Day ${dayNo} · ` : ""}${g.origin} to ${g.destination}`, icon: MODE_ICON[g.mode] || "route" });
      };
      const arrive = (j, dayNo) => {
        stayShown.add(j);
        for (let i = 0; i <= stayLeg[j]; i++) if (!legShown.has(i)) travel(i, dayNo);
        const st = stays[j], pre = dayNo ? `Day ${dayNo} · ` : "";
        add({ kind: "stay", stay: j, dayNo, dur: 6.5, label: `${pre}${st.hotel.name}` });
        if (st.rooms?.length) add({ kind: "rooms", stay: j, dayNo, dur: 5.5, label: `${pre}Rooms at ${st.hotel.name}` });
        if (tastes[j].length) add({ kind: "tastes", stay: j, dayNo, items: tastes[j], dur: 2 + 1.5 * tastes[j].length, label: `${pre}Tastes` });
        if (eat[j].length) add({ kind: "eat", stay: j, dayNo, items: eat[j], dur: 2 + 1.8 * eat[j].length, label: `${pre}Where to eat` });
        if (dos[j].length) add({ kind: "do", stay: j, dayNo, items: dos[j], dur: 2 + 1.8 * dos[j].length, label: `${pre}Things to do` });
      };
      // Which stay a day belongs to: by its coordinates, else by name, else the day before's.
      const stayForDay = (d) => {
        if (!stays.length) return -1;
        if (Number.isFinite(d.latitude) && Number.isFinite(d.longitude)) return nearest([d.longitude, d.latitude], stays, hotelAt);
        const w = (d.where || "").toLowerCase();
        if (!w) return -1;
        return stays.findIndex((st, j) => [st.hotel.name, legs[stayLeg[j]]?.destination, v.stops[j]?.name]
          .some((n) => n && (n.toLowerCase().includes(w) || w.includes(n.toLowerCase().split(/[ ,(]/)[0]))));
      };
      let here = -1;
      days.forEach((d, di) => {
        let j = stayForDay(d);
        if (j < 0) j = here >= 0 ? here : 0;
        if (stays.length && !stayShown.has(j)) { arrive(j, d.day); here = j; return; }
        here = j;
        add({ kind: "days", day: di, dayNo: d.day, dur: 4.5, label: `Day ${d.day} · ${d.title}`, short: String(d.day) });
      });
      // Anything the days didn't reach (no days, or a stop they skipped), in travel order.
      stays.forEach((_, j) => { if (!stayShown.has(j)) arrive(j, null); });
      legs.forEach((_, i) => { if (!legShown.has(i)) travel(i, null); });
    });
    scenes.push({ kind: "close", dur: 0, label: "Which one?" });
    let acc = 0;
    for (const s of scenes) { s.start = acc; acc += s.dur; }
    total = acc;
  }

  /** Travel scenes put the map first; place scenes put the photos first and shrink the map to a corner. */
  const TRAVEL = new Set(["overview", "journey", "close"]);
  const modeOf = (s) => (TRAVEL.has(s.kind) ? "travel" : "place");

  const sectionOf = (s) => (s.kind === "days" ? `day ${s.sc.days[s.day].day}` : s.kind);
  const sceneAt = (time) => {
    for (let i = scenes.length - 1; i >= 0; i--) if (time >= scenes[i].start) return i;
    return 0;
  };

  // ---------------------------------------------------------------- cards

  const label = (kind, text) => h("p", { class: "sec-label" }, icon(SECTION_ICON[kind]), text);
  const list = (items) => h("ul", { class: "spots" }, items);

  function cardFor(i) {
    if (cards.has(i)) return cards.get(i);
    const s = scenes[i];
    const el = buildCard(s);
    if (s.kind !== "close") el.classList.add("scard", modeOf(s));
    cards.set(i, el);
    return el;
  }

  function buildCard(s) {
    const { v, sc } = s;
    switch (s.kind) {
      case "overview": {
        const hotel = sc?.stays?.[0]?.hotel;
        return h("article", {},
          photo({ q: hotel?.place_query, n: HOTEL_N, wiki: v.stops[0]?.wikipedia_title, cls: "wide", fallbackIcon: "palmtree" }),
          h("p", { class: "route" }, v.stops.map((st, i) => [i ? icon("arrow-right") : null, st.nights ? `${st.name} ${st.nights}n` : st.name]).flat()),
          h("h2", {}, v.title),
          h("p", { class: "tagline" }, v.tagline),
          builtOn(v),
          h("ul", { class: "highlights" }, v.highlights.map((x) => h("li", {}, icon("star"), x))),
          v.why_it_fits ? h("p", { class: "why" }, icon("heart"), v.why_it_fits) : null);
      }
      case "journey": {
        const g = sc.getting_there[s.leg];
        return h("article", { class: "leg-card" },
          s.dayNo ? h("p", { class: "sec-label" }, icon("calendar"), `Day ${s.dayNo} · Travel day`) : label("journey", "Getting there"),
          h("div", { class: "leg-main" },
            h("span", { class: "leg-icon on" }, icon(MODE_ICON[g.mode] || "route")),
            h("div", {}, h("strong", {}, `${g.origin} → ${g.destination}`),
              h("span", { class: "leg-time" }, icon("clock"), g.duration || ""), g.note ? h("span", { class: "muted" }, g.note) : null)));
      }
      case "stay": {
        const st = sc.stays[s.stay];
        return place(gallery(st.hotel.place_query, 0, 5, { fallbackIcon: "bed-double" }),
          label("stay", st.style),
          h("h2", {}, st.hotel.name),
          h("p", { class: "tagline" }, st.hotel.blurb),
          h("div", { class: "chips" }, st.features.map((f) => chip("circle-check", f, "Feature"))),
          st.dining?.length ? h("ul", { class: "mini" }, st.dining.map((d) => h("li", {}, icon("wine"), d))) : null);
      }
      case "rooms": {
        const st = sc.stays[s.stay];
        return place(gallery(st.hotel.place_query, 5, 3, { fallbackIcon: "door-open" }),
          label("rooms", st.hotel.name),
          h("div", { class: "rooms" }, st.rooms.map((r) => h("div", { class: "room" },
            h("strong", {}, r.name), h("ul", { class: "feat" }, r.features.map((f) => h("li", {}, icon("circle-check"), f)))))));
      }
      case "tastes": case "eat": case "do": {
        const title = { tastes: "Tastes", eat: "Where to eat", do: "Things to do" }[s.kind];
        const ic = (k) => (s.kind === "do" ? KIND_ICON[sc.activity_kinds?.[k]] || "star" : s.kind === "eat" ? "utensils" : "chef-hat");
        const tiles = h("div", { class: `gallery tiles n${Math.min(5, s.items.length)}` }, s.items.map(({ x, k }) => h("div", { class: "tile" },
          photo({ q: x.place_query, n: SPOT_N, fallbackIcon: ic(k) }), h("span", { class: "tile-name" }, x.name))));
        return place(tiles, label(s.kind, `${title} · ${sc.stays[s.stay]?.hotel.name || ""}`),
          list(s.items.map(({ x, k }) => h("li", {}, h("span", { class: "spot-icon" }, icon(ic(k))),
            h("div", {}, h("strong", {}, x.name), h("span", { class: "muted" }, [x.kind, x.blurb].filter(Boolean).join(" · ")))))));
      }
      case "days": {
        const d = sc.days[s.day];
        const where = d.where || v.stops[0]?.name;
        return place(gallery(where, 0, 3, { n: SPOT_N, wiki: where, fallbackIcon: "calendar" }),
          h("div", { class: "day-head" }, h("span", { class: "day-num" }, d.day), h("div", {}, h("h2", {}, d.title), d.where ? h("p", { class: "muted" }, icon("map-pin"), d.where) : null)),
          h("ol", { class: "tods" },
            h("li", {}, icon("sunrise"), d.morning), h("li", {}, icon("sun-medium"), d.afternoon), h("li", {}, icon("moon"), d.evening)));
      }
      case "close": return buildCompare();
    }
    return h("article", {});
  }

  /** A place card: photos as the hero, the words beside them, and room for the small map. */
  function place(media, ...info) {
    return h("article", {}, h("div", { class: "media" }, media), h("div", { class: "info" }, info));
  }

  /** Round 2 and later: what this option carried forward from what was heard, and what changed. */
  function builtOn(v) {
    if (!v.built_on?.length && !v.what_changed) return null;
    return h("div", { class: "built-on" },
      v.built_on?.length ? h("div", { class: "chips" }, v.built_on.map((b) => h("span", { class: "chip keep" }, icon("heart"), b))) : null,
      v.what_changed ? h("p", { class: "changed" }, icon("sparkles"), v.what_changed) : null);
  }

  function buildCompare() {
    const opts = round.variations.variations;
    const row = (ic, label, value) => value ? h("li", {}, tip(h("span", { class: "row-icon", tabindex: "0", "aria-label": label }, icon(ic)), label), h("span", {}, value)) : h("li", { class: "empty" });
    const cols = opts.map((v, oi) => {
      const sc = round.showcases?.[v.id];
      const legs = sc?.getting_there || [];
      const travel = sumDurations(legs.map((g) => g.duration));
      const nights = v.stops.reduce((a, st) => a + (st.nights || 0), 0);
      return h("article", { class: "cmp" },
        photo({ q: sc?.stays?.[0]?.hotel?.place_query, n: HOTEL_N, wiki: v.stops[0]?.wikipedia_title, cls: "wide", fallbackIcon: "palmtree" }),
        h("div", { class: "cmp-head" }, h("span", { class: "num" }, oi + 1), h("h3", {}, v.title)),
        h("p", { class: "tagline" }, v.tagline),
        h("ul", { class: "cmp-rows" },
          row("map-pin", "Route", v.stops.map((st) => st.name).join(" → ")),
          row("moon", "Nights", nights ? `${nights} nights` : null),
          row("plane", "Travel time", [travel, v.travel_effort].filter(Boolean).join(" · ")),
          row("wallet", "Budget per person", v.budget_per_person),
          row("sun", "Best time / weather", v.best_season),
          row("sparkles", "Vibe", v.differs_by),
          row("heart", "Built on", v.built_on?.join(" · "))),
        h("div", { class: "cmp-actions" },
          h("button", { type: "button", class: "btn", onclick: () => seek(scenes[optionStart[oi]].start, true) }, icon("play"), "Watch"),
          shared ? null : h("button", { type: "button", class: "btn gold", onclick: () => { pause(); onPlan(v); } }, icon("route"), "Plan this")));
    });
    const foot = [];
    if (!shared) {
      // The app fills these in: Claude's reply, and what happens next.
      const reply = h("p", { class: "reply" });
      const actions = h("div", { class: "card-actions" });
      foot.push(h("p", { class: "tagline" }, round.variations.closing_prompt), reply, actions);
      onCompare?.(reply, actions, round);
    }
    return h("section", { class: "compare", style: `--n:${opts.length}` },
      h("h2", {}, icon("heart"), "Which one?"),
      foot.length ? h("div", { class: "cmp-foot" }, foot) : null,
      h("div", { class: "cmp-grid" }, cols));
  }

  function showCard(i) {
    if (scenes[i].kind === "close") {
      compareEl.replaceChildren(cardFor(i));
      root.classList.add("comparing");
      return;
    }
    root.classList.remove("comparing");
    const next = cardFor(i);
    if (i + 1 < scenes.length) cardFor(i + 1); // start its photos loading
    cardEl.querySelectorAll(".scard.on").forEach((c) => { if (c !== next) { c.classList.remove("on"); c.classList.add("off"); } });
    if (!next.isConnected) cardEl.append(next);
    next.classList.remove("off");
    requestAnimationFrame(() => next.classList.add("on"));
    next.scrollTop = 0;
    setTimeout(() => cardEl.querySelectorAll(".scard.off").forEach((c) => c.remove()), 600);
  }

  // ---------------------------------------------------------------- timeline UI

  // ---------------------------------------------------------------- what I'm hearing

  const KIND = { keep: ["heart", "Keeping"], drop: ["x", "Dropping"], open: ["circle-help", "Still open"] };
  let heardLabels = new Set();
  /** Claude's running read of the traveler: glanceable, optional to correct (tap a chip to remove it). */
  function setHearing(items = []) {
    if (!hearingEl) return;
    const order = { keep: 0, open: 1, drop: 2 };
    const sorted = [...items].sort((a, b) => order[a.verdict] - order[b.verdict]);
    hearingEl.hidden = !sorted.length;
    hearingEl.replaceChildren(
      h("span", { class: "hear-label" }, icon("ear"), "Hearing"),
      ...sorted.map((b) => {
        const [ic, verb] = KIND[b.verdict] || KIND.open;
        const el = h("button", { type: "button", class: `hear ${b.verdict}${heardLabels.has(b.label) ? "" : " new"}`,
          "aria-label": `${verb}: ${b.label}. Tap to remove if that's wrong.`,
          onclick: () => { el.classList.add("gone"); onDismiss?.(b.label); } }, icon(ic), capFirst(b.label));
        return tip(el, b.quote ? `“${b.quote}” · tap to remove` : "Tap to remove");
      }));
    heardLabels = new Set(sorted.map((b) => b.label));
  }

  function renderTabs(oi) {
    const opts = round.variations.variations;
    const trail = rounds.length > 1 ? h("span", { class: "rounds" }, rounds.map((r) => h("button", {
      type: "button", class: `round-pill ${r.number === round.number ? "on" : ""}`, "aria-current": r.number === round.number ? "true" : null,
      "aria-label": `Round ${r.number}`, onclick: () => r.number !== round.number && onRound?.(r),
    }, `R${r.number}`))) : null;
    // The option on screen is a header with what matters at a glance; the others collapse to their number.
    const facts = (v) => {
      const travel = sumDurations((round.showcases?.[v.id]?.getting_there || []).map((g) => g.duration));
      const f = (ic, text, name) => text ? h("span", { class: "fact", title: name }, icon(ic), h("span", {}, text)) : null;
      return h("span", { class: "facts" },
        f("wallet", v.budget_per_person, "Rough budget per person"),
        f("sun", v.best_season, "Best time to go"),
        f("plane", [travel, v.travel_effort].filter(Boolean).join(" · "), "Getting there"));
    };
    tabsEl.replaceChildren(...[trail].filter(Boolean), ...opts.map((v, i) => {
      const on = i === oi, expanded = on || oi == null;
      const b = h("button", {
        type: "button", class: `tab ${on ? "on header" : ""} ${expanded ? "" : "collapsed"}`, "aria-current": on ? "true" : null,
        "aria-label": expanded ? null : v.title, onclick: () => seek(scenes[optionStart[i]].start, true),
      }, h("span", { class: "num" }, i + 1), expanded ? h("span", { class: "tab-title" }, v.title) : null, on ? facts(v) : null);
      if (!expanded) b.title = v.title;
      return b;
    }),
    h("button", { type: "button", class: `tab close-tab ${oi == null ? "on" : ""}`, "aria-label": "Which one?", onclick: () => seek(total, false) }, icon("heart")));
  }

  let trackFor = null;
  function renderTrack(oi) {
    trackFor = oi;
    if (oi == null) { trackEl.replaceChildren(); return; }
    const from = optionStart[oi], to = oi + 1 < optionStart.length ? optionStart[oi + 1] : scenes.length - 1;
    const segs = scenes.slice(from, to);
    const span = segs.reduce((a, s) => a + s.dur, 0);
    trackEl.style.setProperty("--span", span);
    trackEl.replaceChildren(...segs.map((s, k) => {
      const ic = s.icon || SECTION_ICON[s.kind];
      const b = h("button", {
        type: "button", class: `seg seg-${s.kind}`, style: `flex-grow:${s.dur}`, "data-i": from + k,
        "aria-label": s.label, onclick: () => seek(s.start, true),
      }, h("span", { class: "fill" }), s.kind === "days" ? h("span", { class: "dnum" }, s.short) : icon(ic),
        s.kind !== "days" && s.dayNo && scenes[from + k - 1]?.dayNo !== s.dayNo ? h("span", { class: "dsup" }, s.dayNo) : null);
      b.title = s.label;
      return b;
    }));
  }

  function paintTrack() {
    const s = scenes[cur];
    trackEl.querySelectorAll(".seg").forEach((b) => {
      const i = +b.dataset.i, sc = scenes[i];
      const p = i < cur ? 1 : i > cur ? 0 : Math.min(1, (t - sc.start) / (sc.dur || 1));
      b.style.setProperty("--p", p);
      b.classList.toggle("on", i === cur);
    });
    // Only swap the icon when the state changes: replacing it every frame swallowed taps on the button.
    if (playBtn.dataset.state !== String(playing)) {
      playBtn.dataset.state = String(playing);
      playBtn.replaceChildren(icon(playing ? "pause" : "play"));
      playBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
    }
    root.classList.toggle("is-playing", playing);
    return s;
  }

  // ---------------------------------------------------------------- map

  function initMap() {
    if (mapReady) return mapReady;
    mapReady = (async () => {
      try {
        const ml = await import("./vendor/maplibre/maplibre-gl.mjs");
        const key = config().carto_key;
        const style = key ? {
          version: 8,
          sources: { carto: { type: "raster", tileSize: 256, tiles: ["a", "b", "c"].map((s) => `https://${s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png?key=${encodeURIComponent(key)}`),
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>' } },
          layers: [{ id: "carto", type: "raster", source: "carto" }],
        } : OPENFREEMAP_STYLE;
        const m = new ml.Map({ container: mapEl, style, center: [10, 35], zoom: 1.6, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false });
        m.ml = ml;
        m.on("dragstart", () => pause());
        // Give up on the map (the story still plays) if the style can't load.
        await new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error("map style timed out")), 12000);
          m.once("load", () => { clearTimeout(timer); res(); });
          m.on("error", (e) => { if (!e.sourceId && !m.loaded()) { clearTimeout(timer); rej(e.error || new Error("map error")); } });
        });
        const empty = { type: "FeatureCollection", features: [] };
        m.addSource("route", { type: "geojson", data: empty });
        m.addSource("drawn", { type: "geojson", data: empty });
        m.addLayer({ id: "route", type: "line", source: "route", paint: { "line-color": GOLD, "line-width": 2, "line-opacity": 0.35, "line-dasharray": [2, 2] } });
        m.addLayer({ id: "drawn", type: "line", source: "drawn", layout: { "line-cap": "round" }, paint: { "line-color": GOLD, "line-width": 3.5 } });
        // Keep the map credit (OpenStreetMap, required) as a small "i" rather than a banner.
        const collapse = () => mapEl.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
        collapse(); m.on("resize", collapse);
        map = m;
        return map;
      } catch (e) {
        console.warn("map unavailable", e);
        try { mapEl.replaceChildren(); } catch {}
        mapEl.classList.add("no-map");
        mapEl.replaceChildren(h("span", { class: "ph-icon" }, icon("map")));
        map = null;
        return null;
      }
    })();
    return mapReady;
  }

  /** A gentle curve for flights so they read as flights. Coordinates are [lon, lat]. */
  function arc(g) {
    const a = [g.origin_lon, g.origin_lat], b = [g.dest_lon, g.dest_lat];
    const steps = 48, out = [];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const bend = g.mode === "flight" ? Math.min(14, Math.hypot(dx, dy) * 0.16) : 0;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      out.push([a[0] + dx * u, a[1] + dy * u + Math.sin(Math.PI * u) * bend]);
    }
    return out;
  }
  const line = (coords) => ({ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} });
  const fc = (features) => ({ type: "FeatureCollection", features });

  function optionPoints(sc, v) {
    const pts = [];
    for (const g of sc?.getting_there || []) pts.push([g.origin_lon, g.origin_lat], [g.dest_lon, g.dest_lat]);
    for (const st of sc?.stays || []) pts.push([st.hotel.longitude, st.hotel.latitude]);
    if (!pts.length) for (const s of v.stops || []) if (s.longitude != null) pts.push([s.longitude, s.latitude]);
    return pts.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  }

  function setOptionOnMap(s) {
    if (!map || markerVid === s.vid) return;
    markerVid = s.vid;
    markers.forEach((m) => m.remove());
    markers = [];
    const { sc, v } = s;
    const add = (lon, lat, cls, ic, text) => {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
      const el = h("div", { class: `mk ${cls}` }, h("span", { class: "mk-dot" }, ic ? icon(ic) : null), text ? h("span", { class: "mk-label" }, text) : null);
      const m = new map.ml.Marker({ element: el, anchor: "bottom" }).setLngLat([lon, lat]).addTo(map);
      markers.push(m);
      return el;
    };
    const legs = sc?.getting_there || [];
    legs.forEach((g, i) => {
      if (i === 0) add(g.origin_lon, g.origin_lat, "mk-place", null, g.origin);
      add(g.dest_lon, g.dest_lat, "mk-place", null, g.destination);
    });
    if (!legs.length) for (const st of v.stops || []) add(st.longitude, st.latitude, "mk-place", null, st.name);
    (sc?.stays || []).forEach((st) => add(st.hotel.longitude, st.hotel.latitude, "mk-hotel", "bed-double", st.hotel.name));
    (sc?.tastes || []).forEach((x, i) => add(x.longitude, x.latitude, `mk-tastes mk-i${i}`, "chef-hat", x.name));
    (sc?.eat_nearby || []).forEach((x, i) => add(x.longitude, x.latitude, `mk-eat mk-i${i}`, "utensils", x.name));
    (sc?.do_nearby || []).forEach((x, i) => add(x.longitude, x.latitude, `mk-do mk-i${i}`, KIND_ICON[sc.activity_kinds?.[i]] || "star", x.name));
    map.getSource("route").setData(fc(legs.map((g) => line(arc(g)))));
    map.getSource("drawn").setData(fc([]));
  }

  function drawJourney(s, p) {
    if (!map) return;
    const legs = s.sc?.getting_there || [];
    const upto = s.kind === "overview" ? 0 : s.kind === "journey" ? s.leg : legs.length;
    const feats = [];
    legs.forEach((g, i) => {
      const c = arc(g);
      if (i < upto) feats.push(line(c));
      else if (i === upto && s.kind === "journey") feats.push(line(c.slice(0, Math.max(2, Math.round(c.length * Math.min(1, p))))));
    });
    map.getSource("drawn").setData(fc(feats));
  }

  function fit(points, opts = {}) {
    if (!map || !points.length) return;
    const b = points.reduce((bb, pt) => bb.extend(pt), new map.ml.LngLatBounds(points[0], points[0]));
    const pad = Math.min(90, Math.round(Math.min(mapEl.clientWidth, mapEl.clientHeight) * 0.18));
    map.fitBounds(b, { padding: pad, maxZoom: opts.maxZoom ?? 11, pitch: opts.pitch ?? 0, bearing: 0, duration: reduceMotion ? 0 : opts.duration ?? 2200, essential: true });
  }

  function camera(s) {
    if (!map) return;
    mapEl.dataset.scene = s.kind;
    if (s.kind === "close") {
      const all = round.variations.variations.flatMap((v) => optionPoints(round.showcases?.[v.id], v));
      return fit(all, { maxZoom: 5 });
    }
    setOptionOnMap(s);
    const { sc, v } = s;
    const fly = (lon, lat, zoom, pitch, bearing) => Number.isFinite(lon) && map.flyTo({
      center: [lon, lat], zoom, pitch, bearing, duration: reduceMotion ? 0 : 2600, curve: 1.3, essential: true,
    });
    switch (s.kind) {
      case "overview": return fit(optionPoints(sc, v), { maxZoom: 8 });
      case "journey": {
        const g = sc.getting_there[s.leg];
        return fit([[g.origin_lon, g.origin_lat], [g.dest_lon, g.dest_lat]], { maxZoom: 10, duration: 1800 });
      }
      case "stay": { const x = sc.stays[s.stay].hotel; return fly(x.longitude, x.latitude, 14.5, 50, -15); }
      case "rooms": {
        const x = sc.stays[s.stay]?.hotel;
        return x && fly(x.longitude, x.latitude, 15.2, 55, 20);
      }
      case "tastes": case "eat": case "do": {
        const hotel = sc.stays?.[s.stay]?.hotel;
        const pts = s.items.map(({ x }) => [x.longitude, x.latitude]);
        if (hotel) pts.push([hotel.longitude, hotel.latitude]);
        return fit(pts, { maxZoom: 14, pitch: 20 });
      }
      case "days": { const d = sc.days[s.day]; return fly(d.longitude, d.latitude, 11.5, 35, 0); }
    }
  }

  // Highlight the place being talked about, in the card and on the map.
  function focusItem(s, p) {
    if (!s.items) return;
    const n = s.items.length;
    const k = Math.min(n - 1, Math.floor(p * n));
    const card = cards.get(cur);
    card?.querySelectorAll(".spots li").forEach((li, i) => li.classList.toggle("on", i === k));
    card?.querySelectorAll(".tile").forEach((el, i) => el.classList.toggle("on", i === k));
    const orig = s.items[k].k;
    mapEl.querySelectorAll(`.mk-${s.kind}`).forEach((m) => m.classList.toggle("on", m.classList.contains(`mk-i${orig}`)));
    const li = card?.querySelectorAll(".spots li")[k];
    if (li && li.dataset.seen !== "1") { li.dataset.seen = "1"; li.scrollIntoView({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" }); }
  }

  // ---------------------------------------------------------------- engine

  let cameraTimer = 0;
  function enter(i) {
    cur = i;
    const s = scenes[i];
    const oi = s.kind === "close" ? null : s.oi;
    if (trackFor !== oi || !trackEl.childElementCount) { renderTabs(oi); renderTrack(oi); }
    const mode = modeOf(s), changed = root.dataset.mode !== mode;
    root.dataset.mode = mode;
    showCard(i);
    // When the map grows or shrinks, move the camera once it has its new size.
    clearTimeout(cameraTimer);
    if (changed && !reduceMotion && map) cameraTimer = setTimeout(() => cur === i && camera(s), 650);
    else camera(s);
    root.querySelector(".story-now").textContent = s.label;
    const planBtn = root.querySelector(".story-plan");
    if (planBtn) planBtn.hidden = s.kind === "close";
    onSlide(s.vid || null, s.kind === "close" ? "close" : sectionOf(s));
    if (s.kind === "close") pause();
  }

  function frame(now) {
    raf = 0;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (playing) t = Math.min(total, t + dt);
    const i = sceneAt(t);
    if (i !== cur) enter(i);
    const s = scenes[cur];
    const p = s.dur ? (t - s.start) / s.dur : 1;
    drawJourney(s, s.kind === "journey" ? easeInOut(p) : 1);
    focusItem(s, p);
    paintTrack();
    if (playing) raf = requestAnimationFrame(frame);
  }
  const easeInOut = (x) => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);

  function tick() { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } }
  function play() { if (cur >= 0 && scenes[cur].kind === "close") t = 0; playing = true; tick(); }
  function pause() { playing = false; tick(); }
  function toggle() { (playing ? pause : play)(); }
  /** Jump to a time. `keep` keeps playing if it was playing. */
  function seek(time, keep = true) {
    t = Math.max(0, Math.min(total, time));
    if (!keep) playing = false;
    cur = -1; // re-enter the scene so camera and card follow
    tick();
  }
  function step(d) {
    const target = Math.max(0, Math.min(scenes.length - 1, (cur < 0 ? 0 : cur) + d));
    seek(scenes[target].start, playing);
  }

  // Keep the map's canvas matching its box while it grows and shrinks.
  new ResizeObserver(() => map?.resize()).observe(mapEl);

  playBtn.addEventListener("click", toggle);
  root.querySelector(".story-prev").addEventListener("click", () => step(-1));
  root.querySelector(".story-next").addEventListener("click", () => step(1));
  // Drag along the track to scrub within the option on screen.
  trackEl.addEventListener("pointerdown", (e) => {
    if (trackFor == null) return;
    const scrub = (ev) => {
      const r = trackEl.getBoundingClientRect();
      const from = optionStart[trackFor], to = trackFor + 1 < optionStart.length ? optionStart[trackFor + 1] : scenes.length - 1;
      const a = scenes[from].start, b = scenes[to].start;
      t = a + Math.max(0, Math.min(0.999, (ev.clientX - r.left) / r.width)) * (b - a);
      tick();
    };
    const wasPlaying = playing;
    playing = false;
    trackEl.setPointerCapture(e.pointerId);
    scrub(e);
    const move = (ev) => scrub(ev);
    const up = () => { trackEl.removeEventListener("pointermove", move); trackEl.removeEventListener("pointerup", up); if (wasPlaying) play(); };
    trackEl.addEventListener("pointermove", move);
    trackEl.addEventListener("pointerup", up);
    e.preventDefault();
  });
  document.addEventListener("keydown", (e) => {
    if (root.closest("[hidden]") || document.querySelector("dialog[open]")) return;
    const el = document.activeElement;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    if (e.key === " " || e.key === "k") { e.preventDefault(); toggle(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
  });

  async function show(r, opts = {}) {
    round = { ...r, variations: sentenceCase(r.variations), showcases: sentenceCase(r.showcases || {}) };
    rounds = opts.rounds || [];
    setHearing(opts.hearing || []);
    document.documentElement.style.setProperty("--topbar-h", `${document.querySelector(".topbar")?.offsetHeight || 0}px`);
    cards.clear();
    cardEl.replaceChildren();
    markerVid = null;
    trackFor = undefined;
    buildScenes();
    const planBtn = root.querySelector(".story-plan");
    if (planBtn) planBtn.onclick = () => { const s = scenes[cur]; if (s?.v) { pause(); onPlan(s.v); } };
    const nextBtn = root.querySelector(".story-next-round");
    if (nextBtn) {
      // Only on the latest round: looking back at an earlier one doesn't start a new one.
      nextBtn.hidden = shared || !onNextRound || rounds.some((x) => x.number > r.number);
      nextBtn.querySelector(".lbl").textContent = `Round ${r.number + 1}`;
      nextBtn.onclick = () => { pause(); onNextRound?.(); };
    }
    const shareBtn = root.querySelector(".story-share");
    if (shareBtn) shareBtn.onclick = () => onShare?.(shareBtn);
    // Don't hold the show for slow tiles; the camera catches up once the map loads.
    initMap().then(() => { if (cur >= 0) { map?.resize(); markerVid = null; camera(scenes[cur]); } });
    await Promise.race([mapReady, new Promise((res) => setTimeout(res, 2500))]);
    map?.resize();
    t = 0; cur = -1;
    play();
  }

  const current = () => scenes[cur] || null;
  /** Jump to the side-by-side compare (where the next round starts). */
  const toCompare = () => seek(total, false);
  return { show, play, pause, setHearing, current, toCompare };
}
