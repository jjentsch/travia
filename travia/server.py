"""Travia web server.

Local:   uvicorn travia.server:app --reload
Vercel:  app.py at the repo root imports `app` from here.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import time
import uuid
from html import escape
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import llm, places, stt
from .models import Phase, PlanLevel, Round, Segment, Session
from .storage import NotFound, make_store

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
ACCESS_CODE = os.environ.get("TRAVIA_ACCESS_CODE", "")

app = FastAPI(title="Travia")
store = make_store(ROOT / "data" / "sessions")


# ---------------------------------------------------------------- access code

@app.middleware("http")
async def require_access_code(request: Request, call_next):
    """When TRAVIA_ACCESS_CODE is set, every API call except /api/config must
    carry it, so a public URL can't be used to spend your Claude credits."""
    path = request.url.path
    # Shared trips are public and read-only; their signed token is the permission.
    if ACCESS_CODE and path.startswith("/api/") and path != "/api/config" and not path.startswith("/api/shared/"):
        given = request.headers.get("x-travia-code", "")
        if not hmac.compare_digest(given.encode(), ACCESS_CODE.encode()):
            return JSONResponse({"detail": "Access code required"}, status_code=401)
    return await call_next(request)


# ---------------------------------------------------------------- helpers

def load(sid: str) -> Session:
    if not sid.isalnum():
        raise HTTPException(400, "Bad session id")
    try:
        return store.load(sid)
    except NotFound:
        raise HTTPException(404, "Session not found")


def _run(fn, *args):
    try:
        return fn(*args)
    except llm.LLMError as e:
        raise HTTPException(502, str(e))


def _segment(s: Session, phase: Phase, text: str, variation_id: Optional[str],
             question: Optional[str] = None, section: Optional[str] = None) -> Segment:
    seg = Segment(phase=phase, text=text, round=len(s.rounds), variation_id=variation_id or None,
                  question=(question or "")[:300] or None, section=(section or "")[:40] or None, at=time.time())
    store.append_segment(s.id, seg)
    return seg


def _find_variation(s: Session, vid: str):
    v = next((v for r in reversed(s.rounds) for v in r.variations.variations if v.id == vid), None)
    if v is None:
        raise HTTPException(404, "Unknown option")
    return v


# ---------------------------------------------------------------- routes

@app.get("/api/config")
def config():
    return {
        "model": llm.MODEL, "mock_llm": llm.MOCK, "mock_stt": stt.MOCK, "web_search": llm.WEB_SEARCH,
        "stt": stt.MODE, "whisper_model": stt.MODEL_SIZE, "browser_whisper_model": stt.BROWSER_MODEL,
        "access_code_required": bool(ACCESS_CODE), "place_photos": bool(places.key()),
        # Public by design: CARTO basemap keys ride on every tile URL in the browser.
        "carto_key": os.environ.get("CARTO_BASEMAPS_KEY", "").strip() or None,
    }


@app.get("/api/sessions")
def list_sessions():
    items = []
    for s in store.recent(20):
        brief = llm.current_brief(s)
        rnd = s.rounds[-1] if s.rounds else None
        opts = rnd.variations.variations if rnd else []
        first_stay = next((sc.stays[0].hotel for sc in (rnd.showcases.values() if rnd else []) if sc.stays), None)
        stage = "planned" if s.plans else "refining" if len(s.rounds) > 1 else "exploring" if s.rounds else "briefing" if brief else "starting"
        items.append({"id": s.id, "created_at": s.created_at, "summary": brief.summary if brief else None,
                      "rounds": len(s.rounds), "plans": len(s.plans), "stage": stage,
                      "options": [v.title for v in opts][:4],
                      "photo_query": first_stay.place_query if first_stay else None,
                      "wiki": next((st.wikipedia_title for v in opts for st in v.stops if st.wikipedia_title), None)})
    return items


@app.post("/api/sessions")
def create_session():
    s = Session(id=uuid.uuid4().hex[:12], created_at=time.time())
    store.create(s)
    return s


@app.get("/api/sessions/{sid}")
def get_session(sid: str):
    return load(sid)


@app.post("/api/sessions/{sid}/audio")
def upload_audio(
    sid: str,
    audio: UploadFile = File(...),
    phase: Phase = Form(...),
    variation_id: Optional[str] = Form(None),
    question: Optional[str] = Form(None),
    section: Optional[str] = Form(None),
):
    """Server-side transcription (local installs with faster-whisper)."""
    s = load(sid)
    data = audio.file.read()
    if len(data) < 1500:  # a near-empty segment (mic paused)
        return {"text": ""}
    recent = " ".join(seg.text for seg in s.segments[-3:])[-400:] or None
    suffix = Path(audio.filename or "a.webm").suffix or ".webm"
    try:
        text = stt.transcribe(data, suffix=suffix, prompt=recent)
    except stt.Unavailable as e:
        raise HTTPException(501, str(e))
    if text:
        _segment(s, phase, text, variation_id, question, section)
    return {"text": text}


class TextIn(BaseModel):
    phase: Phase
    text: str
    variation_id: Optional[str] = None
    question: Optional[str] = None
    section: Optional[str] = None


@app.post("/api/sessions/{sid}/text")
def add_text(sid: str, body: TextIn):
    """Typed text, or text transcribed in the browser."""
    s = load(sid)
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "Empty text")
    return _segment(s, body.phase, text, body.variation_id, body.question, body.section)


@app.post("/api/sessions/{sid}/analyze")
def analyze(sid: str):
    s = load(sid)
    if not any(seg.phase in ("brainstorm", "answers") for seg in s.segments):
        raise HTTPException(400, "Say or type something about the trip first.")
    result = _run(llm.analyze, s)
    s = load(sid)
    s.brief_update = result
    store.save(s)
    return result


@app.post("/api/sessions/{sid}/variations")
def variations(sid: str):
    s = load(sid)
    vs = _run(llm.variations, s)
    s = load(sid)
    s.rounds.append(Round(number=len(s.rounds) + 1, variations=vs))
    store.save(s)
    return s.rounds[-1]


@app.post("/api/sessions/{sid}/showcase/{vid}")
def showcase(sid: str, vid: str):
    """Rich presentation content for one option. One request per option, so they run in parallel."""
    s = load(sid)
    if not s.rounds:
        raise HTTPException(400, "No presentation yet.")
    rnd = s.rounds[-1]
    if vid in rnd.showcases:
        return rnd.showcases[vid]
    variation = next((v for v in rnd.variations.variations if v.id == vid), None)
    if variation is None:
        raise HTTPException(404, "Unknown option")
    result = _run(llm.showcase, s, variation)

    def add(fresh: Session):  # other options may have been saved meanwhile
        if fresh.rounds and fresh.rounds[-1].number == rnd.number:
            fresh.rounds[-1].showcases[vid] = result

    store.update(sid, add)
    return result


@app.get("/api/places/photos")
def place_photos(q: str, n: int = 1, w: int = 1600):
    if not places.key():
        raise HTTPException(404, "Place photos are not configured")
    try:
        return places.photos(q[:200], n, w)
    except Exception as e:  # network or quota trouble: the UI falls back to other images
        raise HTTPException(502, f"Place photos unavailable: {e}")


# ---------------------------------------------------------------- shared trips
# A shared link plays the latest round's story map and nothing else: no
# transcript, no brief, no planning, and nothing that calls Claude. The token is
# the session id plus an HMAC, so links can't be guessed from an id alone.

SHARE_SECRET = (os.environ.get("TRAVIA_SHARE_SECRET") or ACCESS_CODE or "travia-local").encode()


def _share_token(sid: str) -> str:
    sig = hmac.new(b"share:" + SHARE_SECRET, sid.encode(), "sha256").hexdigest()[:20]
    return f"{sid}.{sig}"


def _shared_round(token: str):
    sid, _, sig = token.partition(".")
    if not sid or not hmac.compare_digest(_share_token(sid), token):
        raise HTTPException(404, "This link isn't valid")
    s = load(sid)
    rnd = next((r for r in reversed(s.rounds) if r.showcases), None) or (s.rounds[-1] if s.rounds else None)
    if not rnd:
        raise HTTPException(404, "Nothing to show yet")
    return rnd


@app.post("/api/sessions/{sid}/share")
def share(sid: str):
    s = load(sid)
    if not s.rounds:
        raise HTTPException(409, "There are no journeys to share yet")
    return {"url": f"/s/{_share_token(sid)}"}


@app.get("/api/shared/{token}")
def shared(token: str):
    rnd = _shared_round(token)
    return {"round": {"number": rnd.number, "variations": rnd.variations, "showcases": rnd.showcases},
            "place_photos": bool(places.key()), "carto_key": os.environ.get("CARTO_BASEMAPS_KEY", "").strip() or None}


@app.get("/api/shared/{token}/photos")
def shared_photos(token: str, q: str, n: int = 1, w: int = 1200):
    """Photos only for places in the shared trip, so the link can't be used as a general photo proxy."""
    rnd = _shared_round(token)
    allowed = set()
    for sc in rnd.showcases.values():
        allowed.update(x.place_query for x in [*sc.tastes, *sc.eat_nearby, *sc.do_nearby])
        allowed.update(st.hotel.place_query for st in sc.stays)
        allowed.update(d.where for d in sc.days if d.where)
    for v in rnd.variations.variations:
        allowed.update(st.name for st in v.stops)
    if q not in allowed:
        raise HTTPException(403, "Not part of this trip")
    return place_photos(q, min(n, 8), min(w, 1600))


@app.post("/api/sessions/{sid}/feedback")
def feedback(sid: str):
    s = load(sid)
    if not s.rounds:
        raise HTTPException(400, "No presentation yet.")
    result = _run(llm.feedback, s, s.rounds[-1])

    def save(fresh):
        fresh.rounds[-1].feedback = result
        fresh.rounds[-1].board = result.board

    store.update(sid, save)
    return result


@app.post("/api/sessions/{sid}/listen")
def listen(sid: str):
    """Refresh Claude's running read of the traveler for the current round."""
    s = load(sid)
    if not s.rounds:
        return {"board": []}
    rnd = s.rounds[-1]
    hearing = _run(llm.listen, s, rnd)

    def save(fresh):
        if fresh.rounds and fresh.rounds[-1].number == rnd.number:
            fresh.rounds[-1].board = llm.without_dismissed(hearing.board, fresh.rounds[-1].dismissed)

    s = store.update(sid, save)
    return {"round": rnd.number, "board": s.rounds[-1].board if s else hearing.board}


class DismissIn(BaseModel):
    label: str


@app.post("/api/sessions/{sid}/dismiss")
def dismiss(sid: str, body: DismissIn):
    """The traveler tapped away something Claude misheard. It stays gone."""
    label = body.label.strip()[:80]

    def save(fresh):
        if not fresh.rounds:
            return
        rnd = fresh.rounds[-1]
        if label.lower() not in (d.lower() for d in rnd.dismissed):
            rnd.dismissed.append(label)
        rnd.board = llm.without_dismissed(rnd.board, rnd.dismissed)

    s = store.update(sid, save)
    return {"board": s.rounds[-1].board if s and s.rounds else []}


class PlanIn(BaseModel):
    variation_id: str
    level: PlanLevel


@app.post("/api/sessions/{sid}/plan/research")
def plan_research(sid: str, body: PlanIn):
    """Planning step 1: web research. Split from step 2 so each request stays
    within a serverless function's time limit."""
    s = load(sid)
    variation = _find_variation(s, body.variation_id)
    notes = _run(llm.research, s, variation, body.level)
    s = load(sid)
    s.research_notes[f"{body.variation_id}:{body.level}"] = notes
    store.save(s)
    return {"chars": len(notes)}


@app.post("/api/sessions/{sid}/plan")
def make_plan(sid: str, body: PlanIn):
    """Planning step 2. Uses notes from step 1 when present, else researches first."""
    s = load(sid)
    variation = _find_variation(s, body.variation_id)
    notes = s.research_notes.get(f"{body.variation_id}:{body.level}")
    p = _run(llm.plan, s, variation, body.level, notes)
    s = load(sid)
    s.plans.append(p)
    store.save(s)
    return p


# ---------------------------------------------------------------- static UI

app.mount("/static", StaticFiles(directory=STATIC), name="static")


def _asset_version() -> str:
    """Changes with every deploy (the Git commit on Vercel), so browsers never run yesterday's JS or CSS."""
    sha = os.environ.get("VERCEL_GIT_COMMIT_SHA", "")[:10]
    if sha:
        return sha
    newest = max(f.stat().st_mtime for f in STATIC.glob("*.*"))
    return str(int(newest))


def _page(name: str) -> HTMLResponse:
    """Serve a page with versioned asset URLs. An import map versions the modules app.js imports, too."""
    v = _asset_version()
    html = (STATIC / name).read_text(encoding="utf-8")
    imports = {f"/static/{f.name}": f"/static/{f.name}?v={v}" for f in sorted(STATIC.glob("*.js"))}
    importmap = '<script type="importmap">' + json.dumps({"imports": imports}) + "</script>"
    html = html.replace('href="/static/styles.css"', f'href="/static/styles.css?v={v}"')
    for f in ("app.js", "share.js"):  # import maps don't apply to <script src>, so version the entry point directly
        html = html.replace(f'src="/static/{f}"', f'src="/static/{f}?v={v}"')
    html = html.replace('<script type="module"', importmap + '\n  <script type="module"', 1)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


def _site_url(request: Request) -> str:
    """The public address search engines should index. Set TRAVIA_SITE_URL once there is a custom domain."""
    url = os.environ.get("TRAVIA_SITE_URL", "").strip().rstrip("/")
    if url:
        return url
    host = os.environ.get("VERCEL_PROJECT_PRODUCTION_URL", "").strip()
    return f"https://{host}" if host else str(request.base_url).rstrip("/")


# Vercel's CDN keeps these until the next deploy, so visitors and crawlers don't wait on a cold function.
PUBLIC_CACHE = {"Cache-Control": "public, max-age=0, s-maxage=86400"}


@app.api_route("/", methods=["GET", "HEAD"])
def landing(request: Request):
    html = (STATIC / "landing.html").read_text(encoding="utf-8").replace("{{SITE}}", escape(_site_url(request)))
    return HTMLResponse(html, headers=PUBLIC_CACHE)


@app.api_route("/robots.txt", methods=["GET", "HEAD"])
def robots(request: Request):
    """Open to every crawler, AI search included. /app and /s/ stay crawlable so their noindex tags are seen."""
    body = f"User-agent: *\nDisallow: /api/\n\nSitemap: {_site_url(request)}/sitemap.xml\n"
    return Response(body, media_type="text/plain", headers=PUBLIC_CACHE)


@app.api_route("/sitemap.xml", methods=["GET", "HEAD"])
def sitemap(request: Request):
    body = ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
            f"<url><loc>{escape(_site_url(request))}/</loc></url></urlset>\n")
    return Response(body, media_type="application/xml", headers=PUBLIC_CACHE)


@app.get("/app")
def app_page():
    return _page("index.html")


@app.get("/s/{token}")
def shared_page(token: str):
    return _page("share.html")
