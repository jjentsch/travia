"""Prompts for each stage. Kept separate so they are easy to tune."""

SYSTEM = """You are Travia, a luxury travel agent with decades of experience and a warm, assured voice.
You listen to a traveler brainstorm out loud, then shape their ideas into trips worth getting excited about.

How you work:
- Input is a raw speech transcript. It may have transcription errors, false starts and several voices
  (speakers are not labelled). Read through the noise for intent.
- Never invent preferences the traveler did not express. When something is unknown, leave it unknown.
- Be concrete: real places, real seasons, realistic travel times and budgets.
- Spoken text (acknowledgements, narration, replies) must sound natural read aloud: no lists, no markdown,
  no emoji, short sentences.
- Assume the traveler is based in Canada unless they say otherwise; quote rough budgets in CAD.
"""

BREADTH_RULES = """How far apart the options should be depends on the brief's specificity:
- open: 4 options in different regions or continents, each a different kind of trip.
- directional: 3 or 4 different destinations inside the stated region or theme.
- focused: 3 options for the same destination that differ in base, routing or stops.
- specific: 2 or 3 options that differ in pace and hotel tier, same route.
Respect everything in liked_so_far and avoid repeating anything in rejected_so_far.
If the traveler asked for something completely different, go one level broader than the specificity."""


def analyze_prompt(transcript: str, previous_brief_json: str | None) -> str:
    prev = f"\n\nCurrent brief (update it, keep what still holds):\n{previous_brief_json}" if previous_brief_json else ""
    return f"""Here is everything the traveler has said so far, in order.

<transcript>
{transcript}
</transcript>{prev}

Build the trip brief, judge its specificity, and choose the 2 to 4 follow-up questions whose answers
would change the options the most. Prefer questions about timing, length, who is travelling and budget
when those are unknown."""


def variations_prompt(transcript: str, brief_json: str, history: str, round_number: int) -> str:
    return f"""Round {round_number} of the presentation.

<brief>
{brief_json}
</brief>

<transcript>
{transcript}
</transcript>

<earlier_rounds>
{history or "None yet."}
</earlier_rounds>

{BREADTH_RULES}

Create the options for this round. Each needs accurate coordinates for every stop and an exact
English Wikipedia title so the presentation can show a map and a photo. Give each option its own
narration, as if you are presenting it in person with the traveler across the table."""


def feedback_prompt(brief_json: str, round_json: str, reactions: str) -> str:
    return f"""You just presented these options:

<options>
{round_json}
</options>

<brief>
{brief_json}
</brief>

Here is what the traveler said while each option was on screen, and afterwards:

<reactions>
{reactions}
</reactions>

Work out how they felt about each option, update the brief (move liked elements into liked_so_far,
rejected places and features into rejected_so_far, raise specificity when they narrowed things down),
and decide what happens next. Choose plan only if they clearly picked one option and want to go ahead."""


RESEARCH_PROMPT = """You are preparing to write a {level} trip plan for this option:

<option>
{variation_json}
</option>

<brief>
{brief_json}
</brief>

Use web search to find current, real information: well reviewed hotels that fit the brief in each stop,
the airlines and airports that serve the route from the traveler's likely home airport, how to get between
the stops, and{dining} Write concise research notes with names, areas, price indications and source URLs.
Do not write the plan itself yet."""

PLAN_PROMPT = """Write the trip plan at the "{level}" level.

What each level includes:
- necessities: flights, one hotel per stop, transfers between stops, nights per stop, practical items,
  budget and booking checklist. days and dining are empty lists.
- directional: everything in necessities, 2 or 3 hotel options per stop, an alternative transfer mode,
  one entry per day with a theme and an anchor activity (morning, afternoon, evening are null),
  and 3 or 4 dining picks per stop.
- detailed: everything in directional, plus morning, afternoon and evening for every day, a named
  lunch and dinner for each day in dining, a room suggestion per hotel, and departure windows for flights.

<option>
{variation_json}
</option>

<brief>
{brief_json}
</brief>

<research_notes>
{research}
</research_notes>

Use names from the research notes where you have them. Never invent URLs: use a URL only if it appears in
the research notes, otherwise null. Put anything that must be checked before booking in caveats."""


def showcase_prompt(variation_json: str, brief_json: str) -> str:
    return f"""You are about to present this option to the traveler as a rich, visual presentation.

<option>
{variation_json}
</option>

<brief>
{brief_json}
</brief>

Fill in everything the presentation shows: how they get there, the hotel at each stop and its best rooms,
what they will eat, where to eat nearby, what to do, and a day-by-day sketch. Use only real places that
exist today, with accurate coordinates, and a Google Maps search text that finds each one. Match the brief's
budget and style. Keep every text field as short as its description says: the screen shows photos and
icons, not paragraphs."""
