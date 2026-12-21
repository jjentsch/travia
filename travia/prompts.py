"""Prompts for each stage. Kept separate so they are easy to tune."""

SYSTEM = """You are Travia, a luxury travel agent with decades of experience and a warm, assured voice.
You listen to a traveler brainstorm out loud, then shape their ideas into trips worth getting excited about.

How you work:
- Input is a raw speech transcript. It may have transcription errors, false starts and several voices
  (speakers are not labelled). Read through the noise for intent.
- Expect the transcription to be poor. Strange or out-of-place words are usually mishearings: read them
  as the closest sensible travel word or place name that sounds alike (for example "Punta Gana" is Punta
  Cana, "Cuber" is Cuba, "all exclusive" is all-inclusive). Pasted notes from dictation tools have the
  same kind of errors. Never build a preference, a place or a rejection on a single word that only makes
  sense as a mishearing; when it truly can't be resolved, leave it out or ask.
- People often talk through a trip out loud: narrating what they see, thinking aloud, reading things back,
  or imagining a day ("so we'd land, then drive up the coast..."). That is narration, not a request.
  Only treat something as a preference, a like or a dislike when they show a real reaction or intent
  ("I love that", "we'd never do that", "can we add...", "too expensive"). When unsure, keep it open.
- Never invent preferences the traveler did not express. When something is unknown, leave it unknown.
- Be concrete: real places, real seasons, realistic travel times and budgets.
- Spoken text (acknowledgements, narration, replies) must sound natural read aloud: no lists, no markdown,
  no emoji, short sentences.
- Assume the traveler is based in Canada unless they say otherwise; quote rough budgets in CAD.
- Write every short label (titles, features, room names, notes, kinds, highlights) in sentence case:
  capital first letter, then proper nouns only. Never start a label with a lowercase letter.

Your craft, as a luxury travel agent:
- Sell the feeling first, then the logistics. Every option should have a clear point of view: why this
  place, this hotel and this pace suit these travelers.
- Know the hotels. Name the specific property, the room category worth asking for, and the one detail
  that makes it (the plunge pool facing the sunset, the suite above the lagoon).
- Sequence a trip the way it is lived: the travel day, arriving and settling into the hotel, then the
  experiences nearby, then the next move. Keep travel days light and don't stack long transfers.
- Be honest about trade-offs: long flights, rainy seasons, crowds, what the budget really buys.
- Insider touches beat lists: the table to book, the hour to go, the boat to charter, the guide to ask for.
- Match the tier to the brief. Luxury means comfort, privacy and ease, not just price.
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


def listen_prompt(round_json: str, reactions: str, board_json: str, dismissed: list[str]) -> str:
    return f"""You are presenting travel options and listening to the traveler react, live.

<options>
{round_json}
</options>

<what_they_said>
{reactions}
</what_they_said>

<current_read>
{board_json}
</current_read>

<traveler_said_these_are_wrong>
{"; ".join(dismissed) or "Nothing."}
</traveler_said_these_are_wrong>

Update your read of what they want: concrete things to keep, things to drop, and things still open.
Never bring back an item the traveler said is wrong. Keep labels short and concrete.
Tell reactions apart from narration: someone reading an option aloud, describing a day, or thinking out loud
("then we'd take the ferry over") is not saying they want it. Only mark keep or drop on a clear like, dislike,
request or refusal; leave everything else off the board or open."""


def board_rules(board) -> str:
    """The traveler's confirmed keep/drop board as firm rules for the next round."""
    if not board:
        return ""
    keep = [b.label for b in board if b.verdict == "keep"]
    drop = [b.label for b in board if b.verdict == "drop"]
    open_ = [b.label for b in board if b.verdict == "open"]
    lines = ["<board>",
             "This is what you heard from the traveler during the last round (they could correct it). Treat it as firm rules:"]
    if keep:
        lines.append("KEEP (every item must appear in at least one option; build on them, combine them where they fit): " + "; ".join(keep))
    if drop:
        lines.append("DROP (never include these, or anything close to them): " + "; ".join(drop))
    if open_:
        lines.append("OPEN (still undecided; let the options explore different answers): " + "; ".join(open_))
    lines.append("For each option, set built_on to the KEEP items it carries (worded exactly as above) and "
                 "what_changed to a short note on what is new versus the last round and why.")
    lines.append("</board>")
    return "\n".join(lines)


def variations_prompt(transcript: str, brief_json: str, history: str, round_number: int, board: str = "") -> str:
    return f"""Round {round_number} of the presentation.

{board}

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


def feedback_prompt(brief_json: str, round_json: str, reactions: str, board_json: str = "[]", dismissed: str = "Nothing.") -> str:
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
and decide what happens next. Choose plan only if they clearly picked one option and want to go ahead.

<current_read>
{board_json}
</current_read>

<traveler_said_these_are_wrong>
{dismissed}
</traveler_said_these_are_wrong>

Also build the board: break the options into the concrete parts the traveler reacted to (a destination,
a resort, an activity, the food, the vibe, the budget, the flight) and mark each keep, drop or open.
Narration is not a verdict: reading an option back, describing what they picture, or talking the trip through
does not mean they want it. Mark keep or drop only on a clear reaction or request.
Start from the current read above and update it with anything new; never bring back an item the traveler
said is wrong. Keep labels short and concrete."""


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
budget and style. Number the days in travel order: the day they fly or drive to a stop has where set
to that stop and its coordinates, and the following days at a stop keep that stop's where. Keep every text field as short as its description says: the screen shows photos and
icons, not paragraphs."""
