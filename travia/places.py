"""Photos of real places from Google Places API (New).

The key (GOOGLE_MAPS_API_KEY) stays on the server. The browser asks
/api/places/photos?q=... and gets back image URLs plus the attributions
Google requires us to show next to each photo.

Photo names expire, so they are never stored. Resolved results are kept in a
small in-memory cache for the life of the server process.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections import OrderedDict

import httpx

log = logging.getLogger("travia.places")

API = "https://places.googleapis.com/v1"
CACHE_TTL = 6 * 3600
CACHE_MAX = 500


class NotConfigured(RuntimeError):
    pass


_cache: "OrderedDict[tuple, tuple[float, dict]]" = OrderedDict()
_lock = threading.Lock()


def key() -> str | None:
    return os.environ.get("GOOGLE_MAPS_API_KEY") or None


def _cached(k):
    with _lock:
        hit = _cache.get(k)
        if hit and time.time() - hit[0] < CACHE_TTL:
            _cache.move_to_end(k)
            return hit[1]
    return None


def _store(k, value):
    with _lock:
        _cache[k] = (time.time(), value)
        while len(_cache) > CACHE_MAX:
            _cache.popitem(last=False)


def photos(query: str, count: int = 1, width: int = 1600, transport: httpx.BaseTransport | None = None) -> dict:
    """Find the place that best matches `query` and return up to `count` photos.

    Returns {"place": {...}, "photos": [{"url", "width", "height", "attributions": [{"name", "uri"}]}]}.
    """
    api_key = key()
    if not api_key:
        raise NotConfigured("GOOGLE_MAPS_API_KEY is not set")
    count = max(1, min(count, 8))
    width = max(200, min(width, 2400))
    ck = (query.strip().lower(), count, width)
    if (hit := _cached(ck)) is not None:
        return hit

    with httpx.Client(timeout=15, transport=transport) as http:
        r = http.post(
            f"{API}/places:searchText",
            headers={
                "X-Goog-Api-Key": api_key,
                "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.googleMapsUri,places.photos",
            },
            json={"textQuery": query, "maxResultCount": 1},
        )
        if r.status_code >= 400:
            log.warning("places search %s: %s", r.status_code, r.text[:200])
            r.raise_for_status()
        found = (r.json().get("places") or [None])[0]
        result = {"place": None, "photos": []}
        if found:
            result["place"] = {
                "name": (found.get("displayName") or {}).get("text"),
                "address": found.get("formattedAddress"),
                "maps_url": found.get("googleMapsUri"),
            }
            for p in (found.get("photos") or [])[:count]:
                m = http.get(
                    f"{API}/{p['name']}/media",
                    params={"maxWidthPx": width, "skipHttpRedirect": "true"},
                    headers={"X-Goog-Api-Key": api_key},
                )
                if m.status_code >= 400:
                    log.warning("places photo %s: %s", m.status_code, m.text[:200])
                    continue
                result["photos"].append({
                    "url": m.json().get("photoUri"),
                    "width": p.get("widthPx"),
                    "height": p.get("heightPx"),
                    "attributions": [
                        {"name": a.get("displayName"), "uri": a.get("uri")} for a in p.get("authorAttributions") or []
                    ],
                })
    _store(ck, result)
    return result
