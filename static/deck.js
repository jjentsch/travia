// The grand presentation, built with reveal.js (MIT, vendored in /static/vendor/reveal).
//
// Layout: one horizontal slide per option, with a vertical stack of sections
// under it: overview, getting there, the stay, rooms, tastes, where to eat,
// what to do, day by day. Swipe or arrow keys move between them; Esc shows an
// overview of the whole deck. Photos load just before a slide is shown.

import Reveal from "./vendor/reveal/reveal.mjs";

const MODE_ICON = { flight: "plane", train: "train-front", car: "car", boat: "ship", transfer: "car", walk: "footprints" };
const KIND_ICON = {
  beach: "palmtree", water: "waves", boat: "sailboat", hike: "mountain", culture: "landmark", food: "utensils",
  wine: "wine", spa: "flower-2", nightlife: "martini", shopping: "shopping-bag", nature: "trees", adventure: "compass", other: "star",
};
export const SECTION_ICON = {
  overview: "sparkles", journey: "plane", stay: "bed-double", rooms: "door-open", tastes: "chef-hat",
  eat: "utensils", do: "compass", days: "calendar",
};

export function createDeck({ h, icon, chip, tip, api, config, onSlide, onPlan, onDone, onExit }) {
  const root = document.querySelector("#deck");
  const slidesEl = root.querySelector(".slides");
  let deck = null;
  const photoCache = new Map();
  const maps = new Map();

  // ---------------------------------------------------------------- photos

  async function placePhotos(query, n) {
    const k = `${query}|${n}`;
    if (!photoCache.has(k)) {
      photoCache.set(k, api(`/api/places/photos?q=${encodeURIComponent(query)}&n=${n}&w=1600`).catch(() => null));
    }
    return photoCache.get(k);
  }

  async function wikiPhoto(title) {
    const k = `wiki|${title}`;
    if (!photoCache.has(k)) {
      photoCache.set(k, fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replaceAll(" ", "_"))}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((p) => p && (p.originalimage?.source || p.thumbnail?.source)
          ? { photos: [{ url: p.originalimage?.source || p.thumbnail?.source, attributions: [{ name: "Wikimedia Commons", uri: p.content_urls?.desktop?.page }] }] }
          : null)
        .catch(() => null));
    }
    return photoCache.get(k);
  }

  /** A photo frame that fills itself when its slide is about to show. */
  function photo({ q, idx = 0, n = 1, wiki, cls = "", fallbackIcon = "image" }) {
    const el = h("figure", { class: `ph ${cls}`, "data-q": q || "", "data-idx": idx, "data-n": n, "data-wiki": wiki || "" },
      h("span", { class: "ph-icon", "aria-hidden": "true" }, icon(fallbackIcon)));
    return el;
  }

  async function fillPhoto(fig) {
    if (fig.dataset.done) return;
    fig.dataset.done = "1";
    const idx = +fig.dataset.idx;
    let res = null;
    if (fig.dataset.q && config().place_photos) res = await placePhotos(fig.dataset.q, +fig.dataset.n);
    let p = res?.photos?.[idx] || res?.photos?.[0];
    if (!p && fig.dataset.wiki) p = (await wikiPhoto(fig.dataset.wiki))?.photos?.[0];
    if (!p?.url) return;
    const img = h("img", { src: p.url, alt: "", loading: "eager", decoding: "async" });
    img.addEventListener("load", () => fig.classList.add("loaded"));
    fig.prepend(img);
    const credits = (p.attributions || []).filter((a) => a.name);
    if (credits.length) {
      fig.append(h("figcaption", {}, credits.map((a, i) => [i ? ", " : "", a.uri ? h("a", { href: a.uri, target: "_blank", rel: "noopener" }, a.name) : a.name])));
    }
  }

  function preparePhotos(slide) {
    if (!slide) return;
    slide.querySelectorAll("figure.ph").forEach(fillPhoto);
  }

  // ---------------------------------------------------------------- maps

  function drawRoute(slide) {
    const el = slide?.querySelector(".route-map");
    if (!el || !window.L) return;
    if (maps.has(el)) { maps.get(el).invalidateSize(); restartRoute(el); return; }
    const legs = JSON.parse(el.dataset.legs);
    const map = L.map(el, { zoomControl: false, attributionControl: true, scrollWheelZoom: false, dragging: true });
    // CARTO's light basemap needs a (public) key; without one, use the standard OpenStreetMap tiles.
    const osm = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
    const cartoKey = config().carto_key;
    const tiles = cartoKey
      ? L.tileLayer(`https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoKey)}`, { attribution: `${osm} &copy; <a href="https://carto.com/attributions">CARTO</a>` })
      : L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: osm });
    tiles.addTo(map);
    const pts = [];
    legs.forEach((g, i) => {
      const a = [g.origin_lat, g.origin_lon], b = [g.dest_lat, g.dest_lon];
      pts.push(a, b);
      L.polyline(arc(a, b, g.mode === "flight"), { color: "#b08a3e", weight: 3, className: `route-line leg-${i}` }).addTo(map);
      L.circleMarker(b, { radius: 6, color: "#b08a3e", fillColor: "#fff", fillOpacity: 1, weight: 3 }).addTo(map)
        .bindTooltip(g.destination, { permanent: true, direction: "top", className: "pin-label" });
      if (i === 0) L.circleMarker(a, { radius: 5, color: "#6e695f", fillColor: "#6e695f", fillOpacity: 1 }).addTo(map)
        .bindTooltip(g.origin, { permanent: true, direction: "bottom", className: "pin-label" });
    });
    map.fitBounds(pts, { padding: [50, 50] });
    maps.set(el, map);
    restartRoute(el);
  }

  function restartRoute(el) {
    el.classList.remove("animate");
    void el.offsetWidth; // restart the CSS animation
    el.classList.add("animate");
  }

  /** A gentle great-circle-ish arc so flights read as flights. */
  function arc(a, b, curved) {
    if (!curved) return [a, b];
    const out = [];
    const dx = b[1] - a[1], dy = b[0] - a[0];
    const bend = Math.min(12, Math.hypot(dx, dy) * 0.18);
    for (let t = 0; t <= 1.0001; t += 0.05) {
      const lat = a[0] + dy * t + Math.sin(Math.PI * t) * bend;
      const lon = a[1] + dx * t;
      out.push([lat, lon]);
    }
    return out;
  }

  // ---------------------------------------------------------------- slides

  const sec = (vid, section, cls, ...kids) =>
    h("section", { "data-vid": vid, "data-section": section, class: cls || null, "data-auto-animate": section === "overview" || section === "stay" ? "" : null }, ...kids);

  const label = (section, text) => h("p", { class: "sec-label" }, icon(SECTION_ICON[section]), text);
  const frag = (el, i, kind = "fade-up") => { el.classList.add("fragment", kind); if (i != null) el.dataset.fragmentIndex = i; return el; };
  const stagger = (items) => items.map((el, i) => (el.style.setProperty("--i", i), el));

  function introSlide(round) {
    const n = round.variations.variations.length;
    return h("section", { class: "intro", "data-section": "intro" },
      h("div", { class: "big-icon" }, icon("sparkles")),
      h("h1", {}, round.number === 1 ? `${n} journeys` : "Closer"),
      h("p", { class: "tagline" }, round.variations.round_intro),
      h("p", { class: "hint" }, icon("arrow-right"), icon("arrow-down")));
  }

  function overviewSlide(v, sc, index, total) {
    const hotel = sc?.stays?.[0]?.hotel;
    return sec(v.id, "overview", "hero",
      photo({ q: hotel?.place_query, wiki: v.stops[0]?.wikipedia_title, cls: "bleed", fallbackIcon: "palmtree" }),
      h("div", { class: "hero-card" },
        h("p", { class: "route" }, h("span", { class: "num" }, `${index}/${total}`),
          v.stops.map((s, i) => [i ? icon("arrow-right") : null, s.nights ? `${s.name} ${s.nights}n` : s.name]).flat()),
        h("h1", { "data-id": `t-${v.id}` }, v.title),
        h("p", { class: "tagline" }, v.tagline),
        h("ul", { class: "highlights" }, stagger(v.highlights.map((x, i) => frag(h("li", {}, icon("star"), x), i)))),
        h("div", { class: "chips" },
          chip("sun", v.best_season, "Best time"), chip("wallet", v.budget_per_person, "Budget per person"),
          chip("plane", v.travel_effort, "Getting there"), chip("compass", v.differs_by, "What sets it apart"),
          tip(h("button", { type: "button", class: "chip", "aria-label": "Why this fits" }, icon("info")), v.why_it_fits)),
        h("div", { class: "slide-actions" },
          h("button", { class: "btn gold", onclick: () => onPlan(v) }, icon("route"), "Plan this"),
          sc ? h("span", { class: "hint" }, icon("arrow-down")) : null)));
  }

  function journeySlide(v, sc) {
    const legs = sc.getting_there || [];
    if (!legs.length) return null;
    return sec(v.id, "journey", "split",
      h("div", { class: "route-map", "data-legs": JSON.stringify(legs), role: "img", "aria-label": "Route map" }),
      h("div", { class: "side" },
        label("journey", "Getting there"),
        h("ol", { class: "legs" }, stagger(legs.map((g, i) => frag(h("li", {},
          h("span", { class: "leg-icon" }, icon(MODE_ICON[g.mode] || "route")),
          h("div", {}, h("strong", {}, `${g.origin} → ${g.destination}`), h("span", { class: "muted" }, `${g.duration} · ${g.note}`))), i))))));
  }

  function staySlide(v, st) {
    return sec(v.id, "stay", "hero",
      photo({ q: st.hotel.place_query, n: 4, idx: 0, cls: "bleed", fallbackIcon: "bed-double" }),
      h("div", { class: "hero-card" },
        label("stay", "The stay"),
        h("h1", { "data-id": `t-${v.id}` }, st.hotel.name),
        h("p", { class: "tagline" }, st.hotel.blurb),
        h("div", { class: "chips" }, chip("sparkles", st.style, "Style"),
          ...stagger(st.features.map((f, i) => frag(chip("circle-check", f, "Feature"), i)))),
        st.dining?.length ? h("ul", { class: "mini" }, st.dining.map((d) => h("li", {}, icon("wine"), d))) : null));
  }

  function roomsSlide(v, st) {
    if (!st.rooms?.length) return null;
    return sec(v.id, "rooms", "cards-slide",
      label("rooms", "Rooms"),
      h("div", { class: "cards two" }, stagger(st.rooms.map((r, i) => frag(h("article", { class: "card-x" },
        photo({ q: st.hotel.place_query, n: 4, idx: i + 1, fallbackIcon: "bed-double" }),
        h("div", { class: "card-body" }, h("h3", {}, r.name),
          h("ul", { class: "feat" }, r.features.map((f) => h("li", {}, icon("circle-check"), f))))), i)))));
  }

  function spotCards(spots, iconFor, section, title, cols) {
    if (!spots?.length) return null;
    return [label(section, title),
      h("div", { class: `cards ${cols}` }, stagger(spots.map((s, i) => frag(h("article", { class: "card-x" },
        photo({ q: s.place_query, fallbackIcon: iconFor(s, i) }),
        h("div", { class: "card-body" },
          h("h3", {}, h("span", { class: "kind-icon" }, icon(iconFor(s, i))), s.name),
          h("p", { class: "muted" }, s.blurb))), i))))];
  }

  function tastesSlide(v, sc) {
    const c = spotCards(sc.tastes, () => "chef-hat", "tastes", "Tastes", "three");
    return c && sec(v.id, "tastes", "cards-slide", ...c);
  }
  function eatSlide(v, sc) {
    const c = spotCards(sc.eat_nearby, () => "utensils", "eat", "Where to eat", "four");
    return c && sec(v.id, "eat", "cards-slide", ...c);
  }
  function doSlide(v, sc) {
    const c = spotCards(sc.do_nearby, (s, i) => KIND_ICON[sc.activity_kinds?.[i]] || "star", "do", "Things to do", "five");
    return c && sec(v.id, "do", "cards-slide", ...c);
  }

  function daysSlide(v, sc) {
    if (!sc.days?.length) return null;
    return sec(v.id, "days", "days-slide",
      label("days", "Day by day"),
      h("ol", { class: "timeline" }, stagger(sc.days.map((d, i) => frag(h("li", {},
        h("div", { class: "day-num" }, d.day),
        h("div", { class: "day-body" }, h("strong", {}, d.title),
          h("div", { class: "tods" },
            h("span", {}, icon("sunrise"), d.morning), h("span", {}, icon("sun-medium"), d.afternoon), h("span", {}, icon("moon"), d.evening)))), i)))));
  }

  function closeSlide(round) {
    const reply = h("p", { class: "reply" });
    const actions = h("div", { class: "slide-actions" });
    const done = tip(h("button", { class: "btn gold" }, icon("message-circle"), "Done"), "Say which one you liked, then tap Done");
    done.addEventListener("click", () => onDone(reply, actions));
    actions.append(done);
    return h("section", { class: "intro", "data-section": "close" },
      h("div", { class: "big-icon" }, icon("heart")),
      h("h1", {}, "Which one?"),
      h("p", { class: "tagline" }, round.variations.closing_prompt),
      reply, actions);
  }

  function optionStack(v, sc, index, total) {
    const parts = [overviewSlide(v, sc, index, total)];
    if (sc) {
      parts.push(journeySlide(v, sc));
      for (const st of sc.stays || []) parts.push(staySlide(v, st), roomsSlide(v, st));
      parts.push(tastesSlide(v, sc), eatSlide(v, sc), doSlide(v, sc), daysSlide(v, sc));
    }
    return h("section", { "data-vid": v.id }, parts.filter(Boolean));
  }

  // ---------------------------------------------------------------- lifecycle

  async function show(round) {
    const opts = round.variations.variations;
    slidesEl.replaceChildren(
      introSlide(round),
      ...opts.map((v, i) => optionStack(v, round.showcases?.[v.id], i + 1, opts.length)),
      closeSlide(round));
    maps.forEach((m) => m.remove());
    maps.clear();
    if (deck) { deck.sync(); deck.slide(0, 0); return; }
    deck = new Reveal(root, {
      embedded: true, hash: false, history: false, controls: true, controlsTutorial: true, progress: true,
      center: false, disableLayout: true, transition: "slide", transitionSpeed: "default", backgroundTransition: "fade",
      autoAnimateDuration: 0.8, keyboardCondition: keyAllowed, touch: true, overview: true, help: false,
    });
    await deck.initialize();
    deck.on("slidechanged", changed);
    deck.on("ready", changed);
    changed({ currentSlide: deck.getCurrentSlide() });
    root.focus();
  }

  // Arrow keys drive the deck while it is on screen, unless the user is typing or a dialog is open.
  function keyAllowed() {
    if (root.closest("[hidden]") || document.querySelector("dialog[open]")) return false;
    const el = document.activeElement;
    return !(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)));
  }

  function changed({ currentSlide }) {
    preparePhotos(currentSlide);
    // Load the next slides too, so photos are there when they arrive.
    const { h: hi, v: vi } = deck.getIndices();
    preparePhotos(deck.getSlide(hi, vi + 1));
    preparePhotos(deck.getSlide(hi + 1, 0));
    drawRoute(currentSlide);
    onSlide(currentSlide?.dataset.vid || null, currentSlide?.dataset.section || null);
  }

  function next() { deck?.next(); }
  function prev() { deck?.prev(); }

  return { show, next, prev };
}
