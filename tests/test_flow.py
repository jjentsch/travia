"""End-to-end tests of the loop without real API calls.

1. test_mock_flow: the whole loop through the HTTP API in mock mode.
2. test_claude_requests: the real Claude code path, with the Anthropic HTTP
   transport replaced by a fake that checks each request and answers with
   schema-valid JSON. This verifies request shape (model, betas, fallbacks,
   structured output, web search) and response parsing.

Run: .venv/bin/python -m pytest -q
"""

import json
import os
import sys
from pathlib import Path

import tempfile

os.environ["TRAVIA_MOCK_STT"] = "1"
os.environ["TRAVIA_DATA_DIR"] = tempfile.mkdtemp()  # keep test sessions out of data/
os.environ.pop("SUPABASE_URL", None)
os.environ.pop("NEXT_PUBLIC_SUPABASE_URL", None)
os.environ.pop("TRAVIA_ACCESS_CODE", None)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import anthropic  # noqa: E402
import httpx2  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from travia import llm, mock, server  # noqa: E402

SAMPLE = (Path(__file__).resolve().parent.parent / "samples" / "brainstorm_open.txt").read_text()

client = TestClient(server.app)


def run_loop():
    sid = client.post("/api/sessions").json()["id"]
    assert client.post(f"/api/sessions/{sid}/text", json={"phase": "brainstorm", "text": SAMPLE}).status_code == 200

    # A fake audio segment goes through the upload and (mock) transcription path.
    r = client.post(f"/api/sessions/{sid}/audio", data={"phase": "brainstorm"},
                    files={"audio": ("segment.webm", b"\x1a" * 4000, "audio/webm")})
    assert r.status_code == 200 and r.json()["text"]

    brief = client.post(f"/api/sessions/{sid}/analyze").json()
    assert brief["brief"]["specificity"] in ("open", "directional", "focused", "specific")
    assert 1 <= len(brief["follow_up_questions"]) <= 4

    rnd = client.post(f"/api/sessions/{sid}/variations").json()
    options = rnd["variations"]["variations"]
    assert rnd["number"] == 1 and len(options) >= 2

    first, second = options[0]["id"], options[1]["id"]
    client.post(f"/api/sessions/{sid}/text", json={"phase": "presentation", "variation_id": first, "text": "Oh I love this, it's perfect"})
    client.post(f"/api/sessions/{sid}/text", json={"phase": "presentation", "variation_id": second, "text": "No, too far for us"})
    fb = client.post(f"/api/sessions/{sid}/feedback").json()

    rnd2 = client.post(f"/api/sessions/{sid}/variations").json()
    assert rnd2["number"] == 2

    plans = {}
    for level in ("necessities", "directional", "detailed"):
        assert client.post(f"/api/sessions/{sid}/plan/research", json={"variation_id": first, "level": level}).status_code == 200
        r = client.post(f"/api/sessions/{sid}/plan", json={"variation_id": first, "level": level})
        assert r.status_code == 200, r.text
        plans[level] = r.json()
    session = client.get(f"/api/sessions/{sid}").json()
    assert len(session["plans"]) == 3 and len(session["rounds"]) == 2
    return fb, plans


def test_mock_flow():
    llm.MOCK = True
    fb, plans = run_loop()
    assert fb["decision"] in ("refine", "widen", "plan")
    assert any(r["sentiment"] == "love" for r in fb["reactions"])
    assert plans["necessities"]["days"] == [] and plans["necessities"]["dining"] == []
    assert plans["detailed"]["days"][0]["morning"]
    assert plans["directional"]["days"][0]["morning"] is None


def test_claude_requests():
    """Real code path, fake HTTP transport."""
    seen = []
    brief = mock.analyze(SAMPLE)
    canned = {
        "BriefUpdate": brief,
        "VariationSet": mock.variations(brief.brief, 1),
        "FeedbackResult": None,  # built lazily below
        "TripPlan": None,
    }

    def handler(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content)
        seen.append({"body": body, "beta": request.headers.get("anthropic-beta", "")})
        assert body["model"] == "claude-opus-5-5"
        assert body["fallbacks"] == "default"
        assert "server-side-fallback-2026-07-01" in request.headers.get("anthropic-beta", "")
        assert "thinking" not in body and "temperature" not in body
        prompt = body["messages"][0]["content"]
        if body.get("tools"):
            assert body["tools"][0]["type"] == "web_search_20260318"
            text = "Research notes: Hotel Example (https://example.com/hotel)."
        else:
            fmt = body["output_config"]["format"]
            assert fmt["type"] == "json_schema"
            props = set(fmt["schema"]["properties"])
            if "follow_up_questions" in props and "decision" not in props:
                text = canned["BriefUpdate"].model_dump_json()
            elif "variations" in props:
                text = canned["VariationSet"].model_dump_json()
            elif "decision" in props:
                text = mock.feedback(brief.brief, server.load(_sid[0]).rounds[-1], prompt).model_dump_json()
            else:
                assert "research_notes" in prompt and "Hotel Example" in prompt
                v = canned["VariationSet"].variations[0]
                text = mock.plan(v, "directional").model_dump_json()
        return httpx2.Response(200, json={
            "id": "msg_test", "type": "message", "role": "assistant", "model": body["model"],
            "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None,
            "usage": {"input_tokens": 10, "output_tokens": 10},
        })

    llm.MOCK = False
    llm.WEB_SEARCH = True
    llm._client = anthropic.Anthropic(api_key="test", http_client=httpx2.Client(transport=httpx2.MockTransport(handler)))
    _sid = []
    orig_post = client.post

    def tracking_post(url, *a, **kw):
        r = orig_post(url, *a, **kw)
        if url == "/api/sessions":
            _sid.append(r.json()["id"])
        return r

    client.post = tracking_post
    try:
        run_loop()
    finally:
        client.post = orig_post
        llm._client = None
    efforts = [s["body"]["output_config"]["effort"] for s in seen]
    assert "high" in efforts and "medium" in efforts
    # analyze, variations, feedback, variations, then (research + plan) x 3
    assert len(seen) == 10  # research calls come from /plan/research now


def test_access_code(monkeypatch):
    monkeypatch.setattr(server, "ACCESS_CODE", "sunny-beach")
    assert client.get("/api/config").json()["access_code_required"] is True
    assert client.post("/api/sessions").status_code == 401
    assert client.post("/api/sessions", headers={"X-Travia-Code": "wrong"}).status_code == 401
    assert client.post("/api/sessions", headers={"X-Travia-Code": "sunny-beach"}).status_code == 200
    assert client.get("/app").status_code == 200  # the page itself loads; it asks for the code


def test_supabase_store():
    """SupabaseStore against an in-memory fake of the PostgREST API."""
    import httpx

    from travia.models import Segment, Session
    from travia.storage import NotFound, SupabaseStore

    tables = {"sessions": [], "segments": []}

    def handler(req: httpx.Request) -> httpx.Response:
        assert req.headers["apikey"] == "secret" and req.headers["authorization"] == "Bearer secret"
        table = req.url.path.rsplit("/", 1)[-1]
        rows = tables[table]
        q = dict(req.url.params)
        match = lambda r: all(str(r.get(k)) == v[3:] for k, v in q.items() if v.startswith("eq."))  # noqa: E731
        if req.method == "POST":
            row = json.loads(req.content)
            if table == "segments":
                row["id"] = len(rows) + 1
            rows.append(row)
            return httpx.Response(201)
        if req.method == "PATCH":
            for r in rows:
                if match(r):
                    r.update(json.loads(req.content))
            return httpx.Response(204)
        found = [r for r in rows if match(r)]
        cols = q.get("select", "").split(",")
        return httpx.Response(200, json=[{c: r.get(c) for c in cols} for r in found])

    store = SupabaseStore("https://x.supabase.co", "secret", transport=httpx.MockTransport(handler))
    s = Session(id="abc123", created_at=1.0)
    store.create(s)
    store.append_segment("abc123", Segment(phase="brainstorm", text="beach please", at=2.0))
    store.append_segment("abc123", Segment(phase="presentation", text="love it", variation_id="amalfi", round=1, at=3.0))
    loaded = store.load("abc123")
    assert [x.text for x in loaded.segments] == ["beach please", "love it"]
    loaded.research_notes["amalfi:detailed"] = "notes"
    store.save(loaded)
    assert store.load("abc123").research_notes == {"amalfi:detailed": "notes"}
    try:
        store.load("missing")
        raise AssertionError("expected NotFound")
    except NotFound:
        pass


def test_showcase_share_and_list(monkeypatch):
    """Showcases save, the trip list carries stage and photo hints, and a shared
    link plays the story without the access code but can't be forged or used to
    fetch arbitrary photos."""
    llm.MOCK = True
    sid = client.post("/api/sessions").json()["id"]
    client.post(f"/api/sessions/{sid}/text", json={"phase": "brainstorm", "text": SAMPLE})
    client.post(f"/api/sessions/{sid}/analyze")
    vid = client.post(f"/api/sessions/{sid}/variations").json()["variations"]["variations"][0]["id"]
    sc = client.post(f"/api/sessions/{sid}/showcase/{vid}").json()
    assert sc["variation_id"] == vid and sc["days"][0]["where"]

    item = next(x for x in client.get("/api/sessions").json() if x["id"] == sid)
    assert item["stage"] == "exploring" and item["options"] and item["photo_query"]

    monkeypatch.setattr(server, "ACCESS_CODE", "sunny-beach")
    code = {"X-Travia-Code": "sunny-beach"}
    url = client.post(f"/api/sessions/{sid}/share", headers=code).json()["url"]
    token = url.rsplit("/", 1)[1]
    assert client.get(url).status_code == 200  # the page itself
    shared = client.get(f"/api/shared/{token}").json()  # no code needed
    assert vid in shared["round"]["showcases"] and "segments" not in shared["round"]
    assert client.get(f"/api/shared/{sid}.forged").status_code == 404
    assert client.get(f"/api/shared/{token}/photos", params={"q": "Eiffel Tower"}).status_code == 403
    assert client.get(f"/api/sessions/{sid}").status_code == 401  # the session itself stays private


def test_listening_between_rounds():
    """Reactions update the running read; a dismissed read stays gone; the next
    round carries the keeps forward and never uses a dropped place."""
    llm.MOCK = True
    sid = client.post("/api/sessions").json()["id"]
    client.post(f"/api/sessions/{sid}/text", json={"phase": "brainstorm", "text": SAMPLE})
    client.post(f"/api/sessions/{sid}/analyze")
    opts = client.post(f"/api/sessions/{sid}/variations").json()["variations"]["variations"]
    a, b = opts[0], opts[1]
    client.post(f"/api/sessions/{sid}/text", json={"phase": "presentation", "variation_id": a["id"], "section": "overview", "text": "I love this one"})
    client.post(f"/api/sessions/{sid}/text", json={"phase": "presentation", "variation_id": b["id"], "section": "overview", "text": "No, not for us"})
    board = client.post(f"/api/sessions/{sid}/listen").json()["board"]
    verdicts = {x["label"]: x["verdict"] for x in board}
    keep, drop = a["stops"][0]["name"], b["stops"][0]["name"]
    assert verdicts == {keep: "keep", drop: "drop"}

    client.post(f"/api/sessions/{sid}/text", json={"phase": "feedback", "text": "what about the budget though"})
    board = client.post(f"/api/sessions/{sid}/listen").json()["board"]
    assert any(x["verdict"] == "open" for x in board)
    board = client.post(f"/api/sessions/{sid}/dismiss", json={"label": "budget ceiling"}).json()["board"]
    assert all(x["label"] != "budget ceiling" for x in board)
    fb = client.post(f"/api/sessions/{sid}/feedback").json()
    assert all(x["label"] != "budget ceiling" for x in fb["board"])  # stays gone

    rnd2 = client.post(f"/api/sessions/{sid}/variations").json()["variations"]["variations"]
    assert all(drop not in [s["name"] for s in v["stops"]] for v in rnd2)
    assert any(keep in v["built_on"] for v in rnd2) and rnd2[0]["what_changed"]


def test_landing_page_is_indexable(monkeypatch):
    """The landing page is public and complete without scripts; the app and shared trips stay out of search."""
    monkeypatch.setattr(server, "ACCESS_CODE", "sunny-beach")
    monkeypatch.setenv("TRAVIA_SITE_URL", "https://example.com/")
    page = client.get("/")
    assert page.status_code == 200 and "{{" not in page.text and "noindex" not in page.text
    assert '<link rel="canonical" href="https://example.com/">' in page.text
    assert page.text.count("<h1") == 1
    ld = page.text.split('<script type="application/ld+json">')[1].split("</script>")[0]
    assert {x["@type"] for x in json.loads(ld)["@graph"]} == {"WebSite", "WebApplication"}
    for path in ("/", "/robots.txt", "/sitemap.xml"):
        assert client.head(path).status_code == 200  # link previews and some crawlers ask with HEAD
    assert "Sitemap: https://example.com/sitemap.xml" in client.get("/robots.txt").text
    assert "<loc>https://example.com/</loc>" in client.get("/sitemap.xml").text
    assert "noindex" in client.get("/app").text
    assert "noindex" in (server.STATIC / "share.html").read_text()
