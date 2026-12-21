// Small DOM, icon and tooltip helpers shared by the app and the shared-trip page.

import { ICONS } from "./icons.js";

/** Tiny DOM builder. Text is always set as text, never HTML. */
export function h(tag, attrs = {}, ...children) {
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
export function icon(name) {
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
export function hydrateIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => el.replaceWith(icon(el.dataset.icon)));
}

let tipCount = 0;
/** Attach a short tooltip (popover="hint" opened by interestfor) to a button or link. */
export function tip(trigger, text) {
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
export function chip(iconName, value, label, cls = "") {
  return tip(h("button", { type: "button", class: `chip ${cls}` }, icon(iconName), value), label);
}

/** Icon-only button with an accessible name and a tooltip of the same words. */
export function iconButton(iconName, label, onclick, cls = "iconbtn") {
  return tip(h("button", { type: "button", class: cls, "aria-label": label, onclick }, icon(iconName)), label);
}

export function loadTooltipPolyfill() {
  if ("interestForElement" in HTMLButtonElement.prototype) return;
  const s = document.createElement("script");
  s.src = "/static/vendor/interestfor/interestfor.min.js";
  document.head.append(s);
}

