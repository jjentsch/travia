// The shared-trip page: plays the latest journeys' story map, read only.
// No access code, no reactions, no planning; photos only for places in the trip.

import { h, icon, hydrateIcons, tip, chip, loadTooltipPolyfill } from "./ui.js";
import { createStory } from "./story.js";

const token = location.pathname.split("/").pop();
let config = {};

async function main() {
  hydrateIcons();
  loadTooltipPolyfill();
  const res = await fetch(`/api/shared/${encodeURIComponent(token)}`);
  if (!res.ok) {
    document.querySelector("#view-show").hidden = true;
    const err = document.querySelector("#share-error");
    err.hidden = false;
    err.textContent = res.status === 404 ? "This link isn't valid anymore." : "Couldn't load these journeys.";
    return;
  }
  const data = await res.json();
  config = { place_photos: data.place_photos, carto_key: data.carto_key };
  const story = createStory({
    h, icon, chip, tip, shared: true,
    config: () => config,
    photos: async (q, n) => {
      const r = await fetch(`/api/shared/${encodeURIComponent(token)}/photos?q=${encodeURIComponent(q)}&n=${n}`);
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    },
  });
  await story.show(data.round);
}

main();
