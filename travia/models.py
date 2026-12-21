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
    question: str = Field(description="One short, warm question, as a travel agent would ask it out loud.")
    why: str = Field(description="What the answer will change about the options, in one short phrase.")
    topic: str = Field(description="One word: timing, budget, travelers, pace, region, lodging, interests, duration, or other.")


class TripBrief(BaseModel):
    summary: str = Field(description="Two sentences that capture the trip the traveler is imagining.")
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
        description="One or two sentences the agent says back, showing it understood, before asking the questions."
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
    title: str = Field(description="Evocative title, 2 to 6 words.")
    tagline: str = Field(description="One line that sells the feeling.")
    differs_by: str = Field(description="What sets this option apart from the others in the round, in a few words.")
    stops: list[Stop] = Field(description="1 to 4 stops in travel order.")
    why_it_fits: str = Field(description="One or two sentences tying it to what the traveler said.")
    highlights: list[str] = Field(description="3 to 5 signature experiences, each under 12 words.")
    best_season: str
    budget_per_person: str = Field(description="Rough range in the traveler's likely currency, e.g. 'CAD 4,000-6,000 excl. flights'.")
    travel_effort: str = Field(description="How hard it is to get there and around, e.g. 'One connection, then a 1h transfer'.")
    mood_words: list[str] = Field(description="3 or 4 single words for the mood.")
    narration: str = Field(
        description=(
            "What the agent says while this option is on screen: 80 to 130 words, spoken, second person, "
            "polished and vivid like a luxury travel agent, ending with a light question inviting a reaction."
        )
    )


class VariationSet(BaseModel):
    round_intro: str = Field(description="Opening words for the presentation, 40 to 70 words, spoken.")
    variations: list[Variation]
    closing_prompt: str = Field(description="What the agent says after the last option, inviting reactions or a choice.")


# ---------------------------------------------------------------- feedback

class VariationReaction(BaseModel):
    variation_id: str
    sentiment: Literal["love", "like", "mixed", "dislike", "no_reaction"]
    notes: str = Field(description="What they said about it, in a short phrase.")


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
    agent_reply: str = Field(description="What the agent says back, 1 to 3 sentences, spoken.")
    follow_up_questions: list[FollowUpQuestion] = Field(description="0 to 2 questions, only if something important is still unclear.")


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
    at: float


class Round(BaseModel):
    number: int
    variations: VariationSet
    feedback: Optional[FeedbackResult] = None


class Session(BaseModel):
    id: str
    created_at: float
    segments: list[Segment] = []
    brief_update: Optional[BriefUpdate] = None
    rounds: list[Round] = []
    plans: list[TripPlan] = []
    research_notes: dict[str, str] = {}  # "<option id>:<level>" -> web research notes
