"""Session storage.

Two backends with the same interface:
- SupabaseStore when SUPABASE_URL and SUPABASE_SECRET_KEY are set (deployed).
- FileStore otherwise (local JSON files in data/sessions/).

Speech segments are stored apart from the rest of the session and only ever
appended, so segments arriving in parallel never overwrite each other.
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path

import httpx

from .models import Segment, Session


log = logging.getLogger("travia.storage")

class NotFound(KeyError):
    pass


class FileStore:
    def __init__(self, root: Path):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._update_lock = threading.Lock()

    def _state(self, sid: str) -> Path:
        return self.root / f"{sid}.json"

    def _segs(self, sid: str) -> Path:
        return self.root / f"{sid}.segments.jsonl"

    def create(self, session: Session) -> None:
        self.save(session)
        self._segs(session.id).touch()

    def load(self, sid: str) -> Session:
        p = self._state(sid)
        if not p.exists():
            raise NotFound(sid)
        data = json.loads(p.read_text())
        segs = self._segs(sid)
        data["segments"] = [json.loads(line) for line in segs.read_text().splitlines() if line.strip()] if segs.exists() else []
        return Session.model_validate(data)

    def save(self, session: Session) -> None:
        # Write to a temp file and swap it in, so a concurrent reader never sees a half-written file.
        path = self._state(session.id)
        tmp = path.with_suffix(f".{threading.get_ident()}.tmp")
        tmp.write_text(session.model_dump_json(indent=1, exclude={"segments"}))
        os.replace(tmp, path)

    def update(self, sid: str, mutate) -> Session:
        """Load, change and save one session as a single step (no lost updates in this process)."""
        with self._update_lock:
            s = self.load(sid)
            mutate(s)
            self.save(s)
            return s

    def append_segment(self, sid: str, seg: Segment) -> None:
        if not self._state(sid).exists():
            raise NotFound(sid)
        with self._lock, self._segs(sid).open("a") as f:
            f.write(seg.model_dump_json() + "\n")

    def recent(self, limit: int = 20) -> list[Session]:
        files = [p for p in self.root.glob("*.json")]
        files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
        out = []
        for p in files[:limit]:
            try:
                out.append(self.load(p.stem))
            except Exception:  # an old or damaged session should not hide the rest
                log.warning("skipping unreadable session %s", p.stem)
        return out


class SupabaseStore:
    """Talks to Supabase's REST API (PostgREST) with the project's secret key.
    The key stays on the server; row level security blocks everyone else."""

    def __init__(self, url: str, key: str, transport: httpx.BaseTransport | None = None):
        self.base = url.rstrip("/") + "/rest/v1"
        self.http = httpx.Client(
            transport=transport,
            timeout=20,
            headers={"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        )

    def _check(self, r: httpx.Response) -> httpx.Response:
        if r.status_code >= 400:
            raise RuntimeError(f"Supabase error {r.status_code}: {r.text[:300]}")
        return r

    def create(self, session: Session) -> None:
        state = session.model_dump(mode="json", exclude={"segments"})
        self._check(self.http.post(f"{self.base}/sessions", json={"id": session.id, "state": state}))

    def load(self, sid: str) -> Session:
        r = self._check(self.http.get(f"{self.base}/sessions", params={"id": f"eq.{sid}", "select": "state"}))
        rows = r.json()
        if not rows:
            raise NotFound(sid)
        segs = self._check(self.http.get(
            f"{self.base}/segments",
            params={"session_id": f"eq.{sid}", "select": "phase,text,round,variation_id,question,section,at", "order": "id.asc"},
        )).json()
        return Session.model_validate({**rows[0]["state"], "segments": segs})

    def save(self, session: Session) -> None:
        state = session.model_dump(mode="json", exclude={"segments"})
        self._check(self.http.patch(
            f"{self.base}/sessions", params={"id": f"eq.{session.id}"},
            json={"state": state, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
        ))

    def update(self, sid: str, mutate) -> Session:
        """Load, change, save. The window between load and save is milliseconds; good enough here."""
        s = self.load(sid)
        mutate(s)
        self.save(s)
        return s

    def append_segment(self, sid: str, seg: Segment) -> None:
        self._check(self.http.post(f"{self.base}/segments", json={"session_id": sid, **seg.model_dump(mode="json")}))

    def recent(self, limit: int = 20) -> list[Session]:
        rows = self._check(self.http.get(
            f"{self.base}/sessions", params={"select": "state", "order": "updated_at.desc", "limit": str(limit)},
        )).json()
        out = []
        for row in rows:
            try:
                out.append(Session.model_validate({**row["state"], "segments": []}))
            except Exception:  # an old or damaged session should not hide the rest
                log.warning("skipping unreadable session")
        return out


def make_store(default_root: Path):
    # NEXT_PUBLIC_SUPABASE_URL is the name the Vercel Supabase integration uses.
    url = os.environ.get("SUPABASE_URL") or os.environ.get("NEXT_PUBLIC_SUPABASE_URL")
    key = os.environ.get("SUPABASE_SECRET_KEY")
    if url and key:
        return SupabaseStore(url, key)
    # On Vercel only /tmp is writable; without Supabase, sessions there are temporary.
    fallback = Path("/tmp/travia-sessions") if os.environ.get("VERCEL") else default_root
    return FileStore(Path(os.environ.get("TRAVIA_DATA_DIR", fallback)))
