"""Canned responses for TRAVIA_MOCK_LLM=1, so the UI can be built and tested
without an API key. The logic is deliberately simple; it only has to exercise
every screen and both branches of the loop."""

from __future__ import annotations

import re

from .models import (
    BoardItem,
    BriefUpdate,
    DayPlan,
    DiningPick,
    FeedbackResult,
    FlightLeg,
    FollowUpQuestion,
    Hearing,
    Hotel,
    HotelStay,
    ItineraryDay,
    Leg,
    Room,
    Round,
    Showcase,
    Spot,
    Stay,
    Stop,
    Transfer,
    TripBrief,
    TripPlan,
    Variation,
    VariationReaction,
    VariationSet,
)

CATALOG = [
    ("amalfi", "Lemon Groves and Cliffside Light", "Italy's most cinematic coastline, at a slow pace", "Mediterranean, coastal towns",
     [("Positano", "Italy", 40.6281, 14.4850, "Positano"), ("Ravello", "Italy", 40.6492, 14.6118, "Ravello")]),
    ("maldives", "A Villa Over Turquoise Water", "Barefoot luxury on a private atoll", "Indian Ocean, total seclusion",
     [("Baa Atoll", "Maldives", 5.2000, 73.0000, "Baa Atoll")]),
    ("tulum", "Cenotes, Ruins and White Sand", "Jungle meets beach on the Riviera Maya", "Caribbean, culture and beach",
     [("Tulum", "Mexico", 20.2114, -87.4654, "Tulum")]),
    ("bali", "Temples, Rice Terraces and Surf", "Spirit and sea across two very different bases", "Southeast Asia, two bases",
     [("Ubud", "Indonesia", -8.5069, 115.2625, "Ubud"), ("Uluwatu", "Indonesia", -8.8291, 115.0849, "Uluwatu Temple")]),
    ("crete", "Myths, Gorges and Tavernas", "Greece's largest island, by road", "Mediterranean, road trip",
     [("Chania", "Greece", 35.5138, 24.0180, "Chania"), ("Elounda", "Greece", 35.2611, 25.7214, "Elounda")]),
    ("algarve", "Golden Cliffs of the Algarve", "Sea caves by day, fresh fish by night", "Atlantic Europe, easy and sunny",
     [("Lagos", "Portugal", 37.1028, -8.6730, "Lagos, Portugal")]),
]


def _words(text: str) -> set[str]:
    return set(re.findall(r"[a-z]+", text.lower()))


def _specificity(words: set[str]) -> str:
    signals = sum(
        bool(words & group)
        for group in (
            {"june", "july", "august", "spring", "summer", "winter", "march", "april", "may", "december"},
            {"week", "weeks", "days", "nights"},
            {"budget", "spend", "luxury", "cheap"},
            {"italy", "greece", "mexico", "portugal", "maldives", "bali", "europe", "caribbean", "asia"},
        )
    )
    return ["open", "directional", "focused", "specific", "specific"][signals]


def analyze(transcript: str) -> BriefUpdate:
    words = _words(transcript)
    spec = _specificity(words)
    questions = [
        FollowUpQuestion(question="When are you hoping to travel, and for how long?", why="Season decides which coasts are at their best", topic="timing"),
        FollowUpQuestion(question="Who's coming along with you?", why="Changes the hotels and the pace", topic="travelers"),
        FollowUpQuestion(question="Is this a splurge, or comfortable but sensible?", why="Sets the hotel tier", topic="budget"),
    ]
    return BriefUpdate(
        brief=TripBrief(
            summary="A warm-weather escape centred on the beach. " + (transcript[:140] + "..." if transcript else ""),
            specificity=spec,  # type: ignore[arg-type]
            destinations_mentioned=[c[0].title() for c in CATALOG if c[0] in words],
            timing=None, duration=None, travelers=None, budget=None, pace=None, lodging_style=None,
            interests=[w for w in ("food", "beach", "culture", "hiking", "wine", "diving") if w in words] or ["beach"],
            must_haves=["sunshine"], avoid=[], liked_so_far=[], rejected_so_far=[],
        ),
        follow_up_questions=questions,
        agent_acknowledgement="Sun, sea and somewhere that feels like a real escape. Lovely. Let me ask you a few things before I show you what I have in mind.",
    )


def _variation(entry, nights: int | None) -> Variation:
    vid, title, tagline, differs, stops = entry
    return Variation(
        id=vid, title=title, tagline=tagline, differs_by=differs,
        stops=[Stop(name=n, country=c, latitude=la, longitude=lo, nights=nights, wikipedia_title=w) for n, c, la, lo, w in stops],
        why_it_fits="You asked for sun and water first and foremost; this delivers both without compromise.",
        highlights=["Private boat day along the coast", "Long lunch with your feet almost in the sea", "A sunset you will talk about for years"],
        best_season="May to September", budget_per_person="CAD 5,000-8,000 excl. flights",
        travel_effort="One connection, then a short transfer", mood_words=["golden", "unhurried", "salt-air"],
        narration=(
            f"Picture this. {tagline}. You arrive in {stops[0][0]} as the light turns gold, and from that moment the days "
            "arrange themselves around the water. Mornings are slow, lunches are long, and evenings end somewhere with a view "
            "you will want to remember. It is the kind of trip that resets you. Tell me, does this one speak to you?"
        ),
    )


def variations(brief: TripBrief, round_number: int, board=()) -> VariationSet:
    rejected = " ".join(brief.rejected_so_far).lower()
    liked = " ".join(brief.liked_so_far).lower()
    pool = [c for c in CATALOG if c[0] not in rejected]
    if liked:
        pool.sort(key=lambda c: (c[0] not in liked, "mediterranean" not in c[3].lower() if "mediterranean" in liked else 0))
    count = {"open": 4, "directional": 4, "focused": 3, "specific": 2}[brief.specificity]
    chosen = pool[:count]
    return VariationSet(
        round_intro=(
            "Thank you for sharing all of that. I have put together a few journeys for you, each one a different answer to "
            "what you described. Sit back, and tell me how each one makes you feel as we go."
            if round_number == 1 else
            "I listened closely to what you loved last time. These options lean into exactly that."
        ),
        variations=[_carry(_variation(c, 4 if brief.duration else None), board) for c in chosen],
        closing_prompt="So, which of these stayed with you? We can refine further, or start planning the one you loved.",
    )


def _carry(v: Variation, board) -> Variation:
    keep = [b.label for b in board if b.verdict == "keep"]
    if not keep:
        return v
    return v.model_copy(update={"built_on": keep[:2], "what_changed": f"Leans into {keep[0]}, drops what you passed on."})


def _hear(rnd: Round, reactions: str) -> list[BoardItem]:
    """Keyword stand-in for Claude's read: loved options become keeps, disliked ones drops."""
    names = {v.id: v.stops[0].name for v in rnd.variations.variations}
    out: dict[str, BoardItem] = {b.label: b for b in rnd.board}
    for line in reactions.splitlines():
        if "budget" in line.lower() or "price" in line.lower():
            out["budget ceiling"] = BoardItem(label="budget ceiling", kind="budget", verdict="open", quote=line[-60:])
        m = re.search(r"while viewing ([a-z0-9-]+)[^\]]*\] (.*)", line)
        if not m or m.group(1) not in names:
            continue
        vid, said = m.group(1), m.group(2).lower()
        verdict = "keep" if any(w in said for w in ("love", "amazing", "yes", "perfect", "great")) else \
            "drop" if any(w in said for w in ("no", "not", "too", "hate")) else None
        if verdict:
            out[names[vid]] = BoardItem(label=names[vid], kind="place", verdict=verdict, from_option=vid, quote=said[:60])
    return list(out.values())


def listen(rnd: Round, reactions: str) -> Hearing:
    return Hearing(board=_hear(rnd, reactions))


def feedback(brief: TripBrief, rnd: Round, reactions: str) -> FeedbackResult:
    words = _words(reactions)
    out: list[VariationReaction] = []
    liked, rejected = list(brief.liked_so_far), list(brief.rejected_so_far)
    for line in reactions.splitlines():
        m = re.search(r"while viewing ([a-z0-9-]+)[^\]]*\] (.*)", line)
        if not m:
            continue
        vid, said = m.group(1), m.group(2).lower()
        if any(w in said for w in ("love", "amazing", "yes", "perfect")):
            out.append(VariationReaction(variation_id=vid, sentiment="love", notes=said[:80]))
            liked.append(vid)
        elif any(w in said for w in ("no", "not", "too", "hate")):
            out.append(VariationReaction(variation_id=vid, sentiment="dislike", notes=said[:80]))
            rejected.append(vid)
    loved = [r.variation_id for r in out if r.sentiment == "love"]
    wants_plan = bool(words & {"plan", "book", "go"}) and loved
    level = "detailed" if "detailed" in words else "necessities" if "necessities" in words else "directional" if "directional" in words else None
    new_brief = brief.model_copy(update={
        "liked_so_far": liked, "rejected_so_far": rejected,
        "specificity": {"open": "directional", "directional": "focused", "focused": "specific", "specific": "specific"}[brief.specificity],
    })
    return FeedbackResult(
        brief=new_brief, reactions=out,
        decision="plan" if wants_plan else ("widen" if "different" in words else "refine"),
        chosen_variation_id=loved[0] if wants_plan else None,
        plan_level=level,  # type: ignore[arg-type]
        agent_reply="Wonderful, let's make it real." if wants_plan else "I hear you. Let me refine these around what you loved.",
        follow_up_questions=[],
        board=_hear(rnd, reactions),
    )


def plan(variation: Variation, level: str) -> TripPlan:
    stops = variation.stops
    nights = [s.nights or 4 for s in stops]
    detailed, necess = level == "detailed", level == "necessities"
    days: list[DayPlan] = []
    if not necess:
        d = 1
        for s, n in zip(stops, nights):
            for i in range(n):
                days.append(DayPlan(
                    day=d, location=s.name, theme="Arrival and first light" if i == 0 else "Slow coastal day",
                    morning="Breakfast on the terrace" if detailed else None,
                    afternoon="Boat out to a quiet cove" if detailed else None,
                    evening="Dinner with a view" if detailed else None,
                    anchor_activity="Private boat day" if i == 1 else "Wander the old town",
                ))
                d += 1
    return TripPlan(
        title=variation.title, level=level,  # type: ignore[arg-type]
        summary=f"{sum(nights)} nights across {', '.join(s.name for s in stops)}. Mock plan for UI testing.",
        total_nights=sum(nights),
        flights=[FlightLeg(origin="Toronto (YYZ)", destination=stops[0].name, suggested_carriers=["Air Canada", "ITA Airways"],
                           typical_duration="11h with one connection", notes="Mock data",
                           departure_window="Evening departure, arrive mid-morning" if detailed else None, search_url=None)],
        stays=[Stay(stop=s.name, nights=n, hotels=[Hotel(name=f"Example Hotel {s.name}", area="Centre", price_band="$$$ (estimate)",
                                                    why="Mock data", room_suggestion="Sea-view suite" if detailed else None, url=None)]
                   * (1 if necess else 2)) for s, n in zip(stops, nights)],
        transfers=[Transfer(origin=a.name, destination=b.name, primary_mode="Private car", alternative_mode=None if necess else "Ferry",
                            duration="1h 30m", notes="Mock data") for a, b in zip(stops, stops[1:])],
        days=days,
        dining=[] if necess else [DiningPick(stop=s.name, name=f"Example Trattoria {s.name}", kind="Seafood", meal="dinner",
                                             why="Mock data", reservation_needed=True, url=None) for s in stops],
        practical=["Passport valid 6 months beyond return", "Travel insurance"],
        budget_estimate=variation.budget_per_person,
        booking_checklist=["Flights", "Hotels", "Transfers"] + ([] if necess else ["Dinner reservations"]),
        caveats=["This is mock data for testing the interface."],
    )


def showcase(variation: Variation) -> Showcase:
    stops = variation.stops
    first = stops[0]

    def spot(name, kind, blurb, dlat=0.01, dlon=0.01, base=first):
        return Spot(name=name, place_query=f"{name} {base.name}", kind=kind, blurb=blurb,
                    latitude=base.latitude + dlat, longitude=base.longitude + dlon)

    legs = [Leg(mode="flight", origin="Toronto (YYZ)", destination=first.name, origin_lat=43.68, origin_lon=-79.63,
                dest_lat=first.latitude, dest_lon=first.longitude, duration="10h 30m", note="one stop, overnight")]
    legs += [Leg(mode="car", origin=a.name, destination=b.name, origin_lat=a.latitude, origin_lon=a.longitude,
                 dest_lat=b.latitude, dest_lon=b.longitude, duration="1h 15m", note="private driver")
             for a, b in zip(stops, stops[1:])]
    stays = [HotelStay(hotel=spot(f"Example Hotel {s.name}", "boutique hotel", "Sea views from every terrace", base=s),
                       style="Cliffside palazzo", features=["Infinity pool", "Private beach club", "Lemon-garden spa"],
                       rooms=[Room(name="Sea View Suite", features=["private terrace", "soaking tub", "sunset view"]),
                              Room(name="Garden Junior Suite", features=["garden access", "king bed", "rain shower"])],
                       dining=["La Terrazza: rooftop seafood", "Bar Limone: aperitivo at sunset"]) for s in stops]
    nights = sum(s.nights or 4 for s in stops)
    return Showcase(
        variation_id=variation.id, getting_there=legs, stays=stays,
        tastes=[spot("Spaghetti alle vongole", "pasta", "Clams, garlic, white wine"),
                spot("Grilled catch of the day", "seafood", "Straight off the boat"),
                spot("Delizia al limone", "dessert", "Lemon cream sponge")],
        eat_nearby=[spot(f"Trattoria {i}", "seafood trattoria", "Family-run, terrace over the water", 0.005 * i, -0.004 * i) for i in range(1, 5)],
        do_nearby=[spot(n, k, b, 0.01 * i, 0.012 * i, base=stops[-1] if i > 3 else first) for i, (n, k, b) in enumerate([
            ("Private boat to a hidden cove", "boat day", "Swim stops, prosecco, no crowds"),
            ("Path of the Gods", "coastal hike", "The coast from 500 m up"),
            ("Cooking class", "hands-on lunch", "Pasta with a local nonna"),
            ("Villa gardens", "gardens", "Terraces above the sea"),
            ("Sunset aperitivo", "bar", "Spritz as the town lights up")], 1)],
        activity_kinds=["boat", "hike", "food", "culture", "nightlife"],
        days=_days(stops, min(nights, 7)),
    )


def _days(stops, total):
    """Days in travel order: each stop for its share of nights."""
    at = []
    for s in stops:
        at += [s] * max(1, s.nights or 3)
    while len(at) < total:
        at.append(stops[-1])
    out = []
    for d in range(1, total + 1):
        s = at[d - 1]
        arriving = d == 1 or at[d - 2] is not s
        out.append(ItineraryDay(day=d, title=f"Arrive in {s.name}" if arriving else "Coast and cove",
                                morning="Slow breakfast on the terrace", afternoon="Boat out to a quiet cove",
                                evening="Dinner above the harbour", where=s.name, latitude=s.latitude, longitude=s.longitude))
    return out
