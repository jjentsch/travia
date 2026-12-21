"""Travia web server.

Local:   uvicorn travia.server:app --reload
Vercel:  app.py at the repo root imports `app` from here.
"""

from __future__ import annotations

import hmac
import logging
import os
import time
import uuid
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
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
    if ACCESS_CODE and path.startswith("/api/") and path != "/api/config":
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
        items.append({"id": s.id, "created_at": s.created_at, "summary": brief.summary if brief else None,
                      "rounds": len(s.rounds), "plans": len(s.plans)})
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


@app.post("/api/sessions/{sid}/feedback")
def feedback(sid: str):
    s = load(sid)
    if not s.rounds:
        raise HTTPException(400, "No presentation yet.")
    result = _run(llm.feedback, s, s.rounds[-1])
    s = load(sid)
    s.rounds[-1].feedback = result
    store.save(s)
    return result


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


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
