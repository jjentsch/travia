# Travia prototype

Talk through a trip idea out loud. Travia transcribes it locally, asks follow-up
questions, presents trip options as a narrated full-screen show while it keeps
listening to your reactions, and loops until you pick one. Then it builds the
plan at one of three levels: just the necessities, directional, or detailed.

Design doc: see the "Travia prototype design" doc in the project.

## Run it (macOS or Linux, Python 3.10+)

```bash
cd travia
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-local.txt

ant auth login          # or: export ANTHROPIC_API_KEY=sk-ant-...
uvicorn travia.server:app --port 8000
```

Open http://localhost:8000/app in Chrome, Edge or Safari and allow the microphone.

The first time you speak, faster-whisper downloads the Whisper model
(about 480 MB for `small`). After that, transcription runs fully on your laptop.

If Claude Code ever warns that its own `/login` is expiring, run `/login` there
first, so it does not switch to the API sign-in above and bill that account.

### Try the UI without spending credits

```bash
TRAVIA_MOCK_LLM=1 TRAVIA_MOCK_STT=1 uvicorn travia.server:app --port 8000
```

Mock mode uses canned trips (Amalfi, Maldives, Tulum, Bali, Crete, Algarve) and
fake transcripts, so you can click through every screen.

## Deployed version (Vercel + Supabase)

The same code deploys to Vercel as one Python function (`app.py`), with
sessions stored in Supabase Postgres (`supabase/migrations/`). Differences
from the local version:

- **Transcription runs in the browser.** Vercel can't run Whisper, so the page
  loads Whisper (`onnx-community/whisper-base`, about 80-150 MB, cached after
  the first visit) through Transformers.js and sends only text to the server.
  Chrome or Edge with WebGPU is fastest; other browsers fall back to WASM.
- **Access code.** Set `TRAVIA_ACCESS_CODE` and the API refuses calls without
  it, so a public URL can't spend your Claude credits.
- **Planning is two requests** (research, then writing) so each fits the
  300-second function limit.

Vercel environment variables:

| Variable | Value |
| --- | --- |
| `ANTHROPIC_API_KEY` | Your Claude API key (mark Sensitive) |
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` (or `NEXT_PUBLIC_SUPABASE_URL`) |
| `SUPABASE_SECRET_KEY` | Supabase secret key (`sb_secret_...`, mark Sensitive) |
| `TRAVIA_ACCESS_CODE` | Any passphrase you choose |
| `TRAVIA_STT` | `browser` |

## Settings (environment variables)

| Variable | Default | What it does |
| --- | --- | --- |
| `TRAVIA_MODEL` | `claude-opus-5-5` | Claude model for every stage |
| `TRAVIA_WEB_SEARCH` | `1` | Let Claude search the web for real hotels, routes and restaurants when planning. `0` = use model knowledge only (cheaper, less current) |
| `WHISPER_MODEL` | `small` | `tiny`, `base`, `small`, `medium`, `large-v3`, `distil-large-v3`. Bigger = more accurate, slower |
| `WHISPER_LANGUAGE` | auto | e.g. `en` to skip language detection |
| `TRAVIA_MOCK_LLM` | `0` | `1` = canned Claude responses |
| `TRAVIA_MOCK_STT` | `0` | `1` = fake transcripts |
| `TRAVIA_STT` | auto | `server` (faster-whisper here) or `browser` (Whisper in the visitor's browser). Auto picks `server` when faster-whisper is installed |
| `TRAVIA_BROWSER_WHISPER_MODEL` | `onnx-community/whisper-base` | Model for browser transcription |
| `TRAVIA_ACCESS_CODE` | none | Require this code on every API call |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | none | Store sessions in Supabase instead of local files |
| `TRAVIA_SITE_URL` | Vercel production URL | Public address used for the landing page's canonical link, share image and sitemap. Set it when you add a custom domain |
| `GOOGLE_MAPS_API_KEY` | none | Real place photos in the presentation (Places API (New), server-only) |
| `CARTO_BASEMAPS_KEY` | none | CARTO light basemap for route maps; public, sent to the browser. Without it, OpenStreetMap tiles are used |

## How a session flows

1. **Brainstorm.** Press the mic and talk. Audio is cut into 6-second segments;
   each is transcribed by Whisper as you go. You can also type.
2. **Brief.** "I'm done for now" sends the transcript to Claude, which returns a
   structured brief, a specificity level (open, directional, focused, specific)
   and 2 to 4 follow-up questions. Answer out loud, or skip.
3. **Presentation.** Claude creates 2 to 4 options. The breadth follows the
   specificity: an open brief gets options on different continents; a specific
   one gets options that differ in pace and hotel tier. Each option has its own
   slide, photo (Wikipedia), map (OpenStreetMap) and spoken narration. Use the
   arrow keys; space stops the voice.
4. **Reactions.** The mic stays on. Every segment is tagged with the option on
   screen, so "too far" is tied to the right trip. Audio heard while Travia is
   speaking is thrown away so the narration is not mistaken for you.
5. **Next round or plan.** On the last slide, say what you think and press
   "Here's what I think". Claude decides to refine, widen, or plan. You can also
   press "Plan this journey" on any slide.
6. **Plan.** Pick a level. Claude first researches with web search, then writes
   the plan as structured data. Print or save it as a PDF from the browser.

Sessions are saved in Supabase when it is configured, otherwise as JSON in `data/sessions/`, and can be reopened from the home page.

## Code map

| Path | What |
| --- | --- |
| `app.py`, `vercel.json` | Vercel entrypoint and function settings |
| `travia/server.py` | FastAPI routes and the access code check |
| `travia/storage.py` | Session storage: local files or Supabase |
| `travia/llm.py` | Claude calls per stage (structured outputs, web search, refusal fallback) |
| `travia/prompts.py` | The prompts, including the breadth rules |
| `travia/models.py` | Pydantic models: the app state and the JSON schemas Claude fills |
| `travia/stt.py` | faster-whisper transcription (local) |
| `static/stt-worker.js` | Whisper in the browser (deployed) |
| `supabase/migrations/` | Database tables |
| `travia/mock.py` | Canned responses for mock mode |
| `static/landing.html` | Public landing page at `/`, self-contained (the app is at `/app`) |
| `static/` | The single-page UI (plain HTML, CSS, JS; Leaflet vendored) |
| `tests/test_flow.py` | Full loop in mock mode, plus the real Claude code path against a fake HTTP transport |

Run the tests with `python -m pytest -q` (needs `requirements-local.txt`).

## Cost, roughly

Each round is one Claude call for the brief, one for the options and one for
the reactions; a plan is a web research call plus a writing call. On Claude
Opus 5.5 ($4 in / $20 out per million tokens) a full session with two rounds and
one plan should land around a dollar or less (my estimate, not yet measured); web search is billed per search on
top. Measure your own with the `usage` lines in the server log.

## Known limits

- No speaker separation yet (pyannote.audio is the planned add-on).
- Prices and availability are indicative; the plan lists what to verify.
- Browser speech synthesis voices vary by OS; Piper is the open source upgrade.
- Narration waits for you: Travia does not talk over you, but you cannot
  interrupt it by voice yet (press space).
