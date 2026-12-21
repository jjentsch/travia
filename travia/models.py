"""Data model for Travia.

These Pydantic models are both the app's internal state and the JSON schemas
Claude is asked to fill (structured outputs), so keep field descriptions clear:
Claude reads them.
"""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

Specificity = Literal["open", "directional", "focused", "specific"]
PlanLevel = Literal["necessities", "directional", "detailed"]
Phase = Literal["brainstorm", "answers", "presentation", "feedback"]


# ---------------------------------------------------------------- brief

class FollowUpQuestion(BaseModel):
    question: str = Field(description="One short, warm question, at most 10 words.")
    why: str = Field(description="What the answer changes, at most 6 words.")
    topic: str = Field(description="One word: timing, budget, travelers, pace, region, lodging, interests, duration, or other.")


class TripBrief(BaseModel):
    summary: str = Field(description="One sentence, at most 20 words, capturing the trip.")
    specificity: Specificity = Field(
        description=(
            "open = only a mood or climate ('somewhere sunny with a beach'); "
            "directional = a region or a few anchors; focused = a destination plus timing or length; "
            "specific = destination, dates, budget and style all known."
        )
    )
    destinations_mentioned: list[str] = Field(description="Places named or clearly implied. Empty if none.")
    timing: Optional[str] = Field(description="When they want to go, as stated. Null if unknown.")
    duration: Optional[str] = Field(description="Trip length, as stated. Null if unknown.")
    travelers: Optional[str] = Field(description="Who is going. Null if unknown.")
    budget: Optional[str] = Field(description="Budget or comfort level, as stated. Null if unknown.")
    pace: Optional[str] = Field(description="Relaxed, balanced, packed, etc. Null if unknown.")
    lodging_style: Optional[str] = Field(description="Resort, boutique, villa, etc. Null if unknown.")
    interests: list[str] = Field(description="Activities, food, culture, nature, etc.")
    must_haves: list[str] = Field(description="Things the trip must include.")
    avoid: list[str] = Field(description="Things the traveler does not want.")
    liked_so_far: list[str] = Field(description="Elements of earlier options the traveler reacted well to.")
    rejected_so_far: list[str] = Field(description="Elements or destinations of earlier options the traveler rejected.")


class BriefUpdate(BaseModel):
    brief: TripBrief
    follow_up_questions: list[FollowUpQuestion] = Field(
        description="2 to 4 questions whose answers would most change the options. Never ask about something already answered."
    )
    agent_acknowledgement: str = Field(
        description="One short sentence, at most 15 words, showing you understood."
    )


# ---------------------------------------------------------------- variations

class Stop(BaseModel):
    name: str = Field(description="Town, island or area name, e.g. 'Positano'.")
    country: str
    latitude: float
    longitude: float
    nights: Optional[int] = Field(description="Suggested nights here. Null if the brief has no length yet.")
    wikipedia_title: str = Field(description="Exact English Wikipedia article title for this place, used to fetch a photo.")


class Variation(BaseModel):
    id: str = Field(description="Short slug, unique in this round, e.g. 'amalfi-slow'.")
    title: str = Field(description="Evocative title, 2 to 5 words.")
    tagline: str = Field(description="At most 8 words that sell the feeling.")
    differs_by: str = Field(description="What sets it apart, 2 to 4 words.")
    stops: list[Stop] = Field(description="1 to 4 stops in travel order.")
    why_it_fits: str = Field(description="One sentence, at most 20 words, tying it to what the traveler said.")
    highlights: list[str] = Field(description="3 or 4 signature experiences, each 2 to 6 words.")
    best_season: str
    budget_per_person: str = Field(description="Short range in the traveler's likely currency, e.g. 'CAD 4-6k pp'.")
    travel_effort: str = Field(description="At most 6 words, e.g. '1 stop + 1h transfer'.")
    mood_words: list[str] = Field(description="3 or 4 single words for the mood.")
    narration: str = Field(
        description=(
            "Two or three vivid sentences, second person, like a luxury travel agent presenting the option."
        )
    )
    built_on: list[str] = Field(
        default_factory=list,
        description="Round 2 and later: the Keep items from the board that this option carries forward, worded exactly as on the board. Empty in round 1.",
    )
    what_changed: Optional[str] = Field(
        default=None,
        description="Round 2 and later: at most 14 words on what is new compared with the earlier round, and why. Null in round 1.",
    )


class VariationSet(BaseModel):
    round_intro: str = Field(description="One short opening line, at most 15 words.")
    variations: list[Variation]
    closing_prompt: str = Field(description="One short line inviting a choice, at most 12 words.")


# ---------------------------------------------------------------- feedback

class VariationReaction(BaseModel):
    variation_id: str
    sentiment: Literal["love", "like", "mixed", "dislike", "no_reaction"]
    notes: str = Field(description="What they said about it, in a short phrase.")


BoardKind = Literal["place", "stay", "activity", "food", "vibe", "budget", "timing", "travel", "other"]


class BoardItem(BaseModel):
    """One concrete thing the traveler reacted to, kept or dropped for the next round."""
    label: str = Field(description="The thing itself in 1 to 5 words, e.g. 'Punta Cana', 'adults-only resort', 'long transfers'.")
    kind: BoardKind
    verdict: Literal["keep", "drop", "open"] = Field(description="keep = carry forward, drop = never show again, open = unclear or undecided.")
    from_option: Optional[str] = Field(default=None, description="Id of the option it came from, if any.")
    quote: Optional[str] = Field(default=None, description="The traveler's own words behind it, at most 12 words. Null if inferred.")


class Hearing(BaseModel):
    """Claude's running read of the traveler during a round, shown as they talk."""
    board: list[BoardItem] = Field(
        description=(
            "Everything concrete heard so far this round, 0 to 10 items: places, resorts, activities, food, vibe, "
            "budget, timing, travel. Split options into their parts. Keep earlier items unless the traveler changed "
            "their mind. Only include what they actually said or clearly showed."
        )
    )


class FeedbackResult(BaseModel):
    brief: TripBrief = Field(description="The brief updated with everything learned from the reactions.")
    reactions: list[VariationReaction]
    decision: Literal["refine", "widen", "plan"] = Field(
        description=(
            "plan = the traveler chose an option and wants to plan it; widen = they want very different options; "
            "refine = they want another round, closer to what they liked."
        )
    )
    chosen_variation_id: Optional[str] = Field(description="Set only when decision is plan.")
    plan_level: Optional[PlanLevel] = Field(description="Set only if the traveler said how detailed the plan should be.")
    agent_reply: str = Field(description="One sentence back to the traveler, at most 20 words.")
    follow_up_questions: list[FollowUpQuestion] = Field(description="0 to 2 questions, only if something important is still unclear.")
    board: list[BoardItem] = Field(
        default_factory=list,
        description=(
            "3 to 10 concrete elements from this round's options the traveler reacted to: places, resorts, activities, "
            "food, vibe, budget, timing, travel. Split options into their parts: 'liked Punta Cana but not the long "
            "flight' is two items. Use open for things they wavered on or that are still unanswered."
        ),
    )


# ---------------------------------------------------------------- plan

class FlightLeg(BaseModel):
    origin: str
    destination: str
    suggested_carriers: list[str]
    typical_duration: str
    notes: str
    departure_window: Optional[str] = Field(description="Detailed level only, else null.")
    search_url: Optional[str] = Field(description="A real URL to search or book this route, or null.")


class Hotel(BaseModel):
    name: str
    area: str
    price_band: str = Field(description="e.g. '$$$ (CAD 600-900/night)'. Mark as estimate.")
    why: str
    room_suggestion: Optional[str] = Field(description="Detailed level only, else null.")
    url: Optional[str]


class Stay(BaseModel):
    stop: str
    nights: int
    hotels: list[Hotel] = Field(description="necessities: 1; directional and detailed: 2 or 3.")


class Transfer(BaseModel):
    origin: str
    destination: str
    primary_mode: str
    alternative_mode: Optional[str] = Field(description="Directional and detailed only, else null.")
    duration: str
    notes: str


class DayPlan(BaseModel):
    day: int
    location: str
    theme: str
    morning: Optional[str] = Field(description="Detailed level only, else null.")
    afternoon: Optional[str] = Field(description="Detailed level only, else null.")
    evening: Optional[str] = Field(description="Detailed level only, else null.")
    anchor_activity: Optional[str] = Field(description="Directional and detailed: the one thing that defines the day.")


class DiningPick(BaseModel):
    stop: str
    name: str
    kind: str = Field(description="e.g. 'Seafood trattoria', 'Rooftop cocktail bar'.")
    meal: str = Field(description="lunch, dinner, drinks, breakfast, or any.")
    why: str
    reservation_needed: bool
    url: Optional[str]


class TripPlan(BaseModel):
    title: str
    level: PlanLevel
    summary: str = Field(description="Three sentences: the shape of the trip and why it works.")
    total_nights: int
    flights: list[FlightLeg]
    stays: list[Stay]
    transfers: list[Transfer]
    days: list[DayPlan] = Field(description="Empty for necessities. One entry per day otherwise.")
    dining: list[DiningPick] = Field(description="Empty for necessities.")
    practical: list[str] = Field(description="Documents, visas, health, season, packing.")
    budget_estimate: str
    booking_checklist: list[str] = Field(description="What to book, in the order to book it.")
    caveats: list[str] = Field(description="What must be verified before booking (prices, availability, opening).")


# ---------------------------------------------------------------- session state

class Segment(BaseModel):
    phase: Phase
    text: str
    round: int = 0
    variation_id: Optional[str] = None
    question: Optional[str] = None  # the follow-up question on screen while answering
    section: Optional[str] = None   # presentation section on screen, e.g. "rooms"
    at: float


# ---------------------------------------------------------------- showcase (the rich presentation of one option)

TravelMode = Literal["flight", "train", "car", "boat", "transfer", "walk"]
ActivityKind = Literal["beach", "water", "boat", "hike", "culture", "food", "wine", "spa", "nightlife", "shopping", "nature", "adventure", "other"]


class Leg(BaseModel):
    mode: TravelMode
    origin: str = Field(description="Place name, e.g. 'Toronto (YYZ)'.")
    destination: str
    origin_lat: float
    origin_lon: float
    dest_lat: float
    dest_lon: float
    duration: str = Field(description="e.g. '8h 40m'.")
    note: str = Field(description="At most 6 words, e.g. 'Overnight, lie-flat seats'.")


class Spot(BaseModel):
    """A real, named place that can be looked up on Google Maps."""
    name: str = Field(description="Exact real name of the place.")
    place_query: str = Field(description="Google Maps search text that finds exactly this place, e.g. 'Le Sirenuse Positano'.")
    kind: str = Field(description="2 or 3 words, e.g. 'Seafood trattoria', 'Sunset sailing'.")
    blurb: str = Field(description="At most 10 words.")
    latitude: float
    longitude: float


class Room(BaseModel):
    name: str = Field(description="Room or suite category as the hotel names it.")
    features: list[str] = Field(description="3 features, each 1 to 4 words, e.g. 'Private plunge pool'.")


class HotelStay(BaseModel):
    hotel: Spot
    style: str = Field(description="2 or 3 words, e.g. 'Cliffside palazzo'.")
    features: list[str] = Field(description="3 or 4 signature features, each 1 to 4 words.")
    rooms: list[Room] = Field(description="2 room categories worth booking, best first.")
    dining: list[str] = Field(description="2 or 3 restaurants or bars inside the hotel, as 'Name: what it is' in at most 8 words.")


class ItineraryDay(BaseModel):
    day: int
    title: str = Field(description="2 to 4 words.")
    morning: str = Field(description="At most 6 words.")
    afternoon: str = Field(description="At most 6 words.")
    evening: str = Field(description="At most 6 words.")
    where: str = Field(default="", description="Town or area where the traveler sleeps that night, 1 to 3 words. On a travel day, the place they arrive.")
    latitude: Optional[float] = Field(default=None, description="Latitude of that town or area.")
    longitude: Optional[float] = Field(default=None, description="Longitude of that town or area.")


class Showcase(BaseModel):
    variation_id: str
    getting_there: list[Leg] = Field(description="Legs from the traveler's likely home airport to the first stop, then between stops, in order.")
    stays: list[HotelStay] = Field(description="One hotel per stop, in travel order. Real hotels that exist and fit the brief.")
    tastes: list[Spot] = Field(description="Signature dishes or food moments, 3 items. name is the dish, place_query finds a restaurant famous for it.")
    eat_nearby: list[Spot] = Field(description="4 real restaurants near the hotels worth booking.")
    do_nearby: list[Spot] = Field(description="5 real experiences or places to go.")
    activity_kinds: list[ActivityKind] = Field(description="One kind per item in do_nearby, same order.")
    days: list[ItineraryDay] = Field(description="A day-by-day sketch for the whole trip (or 4 sample days if the length is unknown).")


class Round(BaseModel):
    number: int
    variations: VariationSet
    showcases: dict[str, Showcase] = {}
    feedback: Optional[FeedbackResult] = None
    board: list[BoardItem] = []  # Claude's running read of what the traveler wants, built while they talk
    dismissed: list[str] = []  # labels the traveler tapped away as wrong; never brought back


class Session(BaseModel):
    id: str
    created_at: float
    segments: list[Segment] = []
    brief_update: Optional[BriefUpdate] = None
    rounds: list[Round] = []
    plans: list[TripPlan] = []
    research_notes: dict[str, str] = {}  # "<option id>:<level>" -> web research notes
