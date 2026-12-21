"""Claude calls for each stage of the loop.

Every call returns a validated Pydantic model via structured outputs. Set
TRAVIA_MOCK_LLM=1 to use canned responses (no API key, no cost) while working
on the UI.
"""

from __future__ import annotations

import json
import logging
import os
from typing import TypeVar

from pydantic import BaseModel

from . import mock, prompts
from .models import (
    BriefUpdate,
    FeedbackResult,
    Hearing,
    PlanLevel,
    Round,
    Session,
    Showcase,
    TripBrief,
    TripPlan,
    Variation,
    VariationSet,
)

log = logging.getLogger("travia.llm")

MODEL = os.environ.get("TRAVIA_MODEL", "claude-opus-5-5")
MOCK = os.environ.get("TRAVIA_MOCK_LLM", "0") == "1"
WEB_SEARCH = os.environ.get("TRAVIA_WEB_SEARCH", "1") == "1"
# Server-side fallback: if the model declines a request for policy reasons the
# API retries on the model's default fallback inside the same call.
BETAS = ["server-side-fallback-2026-07-01"]

T = TypeVar("T", bound=BaseModel)

_client = None


def _get_client():
    global _client
    if _client is None:
        import anthropic

        if os.environ.get("VERCEL") and not os.environ.get("ANTHROPIC_API_KEY"):
            raise LLMError("ANTHROPIC_API_KEY is not set. Add it in the Vercel project's Environment Variables, then redeploy.")
        # Credentials: ANTHROPIC_API_KEY, or a profile from `ant auth login`.
        _client = anthropic.Anthropic()
    return _client


class LLMError(RuntimeError):
    pass


def _check_stop(response) -> None:
    if response.stop_reason == "refusal":
        detail = getattr(response, "stop_details", None)
        raise LLMError(f"Claude declined this request ({getattr(detail, 'category', None) or 'no category'}).")
    if response.stop_reason == "max_tokens":
        raise LLMError("Claude's answer was cut off (max_tokens). Try again or raise max_tokens.")


def _structured(prompt: str, schema: type[T], effort: str, max_tokens: int = 16000) -> T:
    client = _get_client()
    response = client.beta.messages.parse(
        model=MODEL,
        max_tokens=max_tokens,
        betas=BETAS,
        fallbacks="default",
        system=prompts.SYSTEM,
        output_config={"effort": effort},
        messages=[{"role": "user", "content": prompt}],
        output_format=schema,
    )
    _check_stop(response)
    log.info("usage %s: in=%s out=%s", schema.__name__, response.usage.input_tokens, response.usage.output_tokens)
    parsed = response.parsed_output
    if parsed is None:
        raise LLMError("Claude returned no structured output.")
    return parsed


# ---------------------------------------------------------------- helpers

def transcript_text(session: Session, phases: set[str] | None = None, round_number: int | None = None) -> str:
    lines = []
    for seg in session.segments:
        if phases and seg.phase not in phases:
            continue
        if round_number is not None and seg.round != round_number:
            continue
        tag = seg.phase
        if seg.variation_id:
            tag += f" | while viewing {seg.variation_id}"
        if seg.section:
            tag += f" / {seg.section} section"
        if seg.question:
            tag += f" | answering: {seg.question}"
        lines.append(f"[{tag}] {seg.text}")
    return "\n".join(lines)


def _history(session: Session) -> str:
    parts = []
    for rnd in session.rounds:
        titles = ", ".join(f"{v.id} ({v.title}: {', '.join(s.name for s in v.stops)})" for v in rnd.variations.variations)
        line = f"Round {rnd.number}: {titles}."
        if rnd.feedback:
            reacts = "; ".join(f"{r.variation_id}={r.sentiment} ({r.notes})" for r in rnd.feedback.reactions)
            line += f" Reactions: {reacts}. Decision: {rnd.feedback.decision}."
        if rnd.board:
            line += " Board: " + "; ".join(f"{b.verdict} {b.label}" for b in rnd.board) + "."
        parts.append(line)
    return "\n".join(parts)


def current_brief(session: Session) -> TripBrief | None:
    for rnd in reversed(session.rounds):
        if rnd.feedback:
            return rnd.feedback.brief
    return session.brief_update.brief if session.brief_update else None


# ---------------------------------------------------------------- stages

def analyze(session: Session) -> BriefUpdate:
    transcript = transcript_text(session, {"brainstorm", "answers"})
    brief = current_brief(session)
    if MOCK:
        return mock.analyze(transcript)
    prev = brief.model_dump_json(indent=1) if brief else None
    return _structured(prompts.analyze_prompt(transcript, prev), BriefUpdate, effort="medium")


def variations(session: Session) -> VariationSet:
    brief = current_brief(session)
    if brief is None:
        raise LLMError("Analyze the brainstorm before asking for variations.")
    round_number = len(session.rounds) + 1
    board = latest_board(session)
    if MOCK:
        return enforce_board(mock.variations(brief, round_number, board), board)
    prompt = prompts.variations_prompt(
        transcript_text(session),
        brief.model_dump_json(indent=1),
        _history(session),
        round_number,
        prompts.board_rules(board),
    )
    return enforce_board(_structured(prompt, VariationSet, effort="high"), board)


def latest_board(session: Session):
    """The board from the last round: the traveler's edits if any, else what feedback proposed."""
    if not session.rounds:
        return []
    last = session.rounds[-1]
    return last.board or (last.feedback.board if last.feedback else [])


def enforce_board(vs: VariationSet, board) -> VariationSet:
    """Drop any option that lands on a place the traveler dropped, as long as one option remains."""
    dropped = [b.label.lower() for b in board if b.verdict == "drop" and b.kind == "place"]
    if not dropped:
        return vs
    def hits(v):
        names = [v.title.lower(), *(f"{s.name} {s.country}".lower() for s in v.stops)]
        return any(d in n or n.split(" ")[0] == d for d in dropped for n in names)
    kept = [v for v in vs.variations if not hits(v)]
    if kept and len(kept) < len(vs.variations):
        log.warning("removed %d option(s) that used a dropped place", len(vs.variations) - len(kept))
        vs = vs.model_copy(update={"variations": kept})
    return vs


def feedback(session: Session, rnd: Round) -> FeedbackResult:
    brief = current_brief(session)
    reactions = transcript_text(session, {"presentation", "feedback"}, round_number=rnd.number)
    if MOCK:
        result = mock.feedback(brief, rnd, reactions)
        return result.model_copy(update={"board": without_dismissed(result.board, rnd.dismissed)})
    prompt = prompts.feedback_prompt(
        brief.model_dump_json(indent=1),
        rnd.variations.model_dump_json(indent=1, exclude={"round_intro", "closing_prompt"}),
        reactions or "(The traveler said nothing during this round.)",
        json.dumps([b.model_dump() for b in rnd.board]),
        "; ".join(rnd.dismissed) or "Nothing.",
    )
    result = _structured(prompt, FeedbackResult, effort="medium")
    return result.model_copy(update={"board": without_dismissed(result.board, rnd.dismissed)})


def without_dismissed(board, dismissed):
    gone = {d.strip().lower() for d in dismissed}
    return [b for b in board if b.label.strip().lower() not in gone]


def listen(session: Session, rnd: Round) -> Hearing:
    """Update the running read of the traveler from everything said so far this round. Quick and cheap."""
    reactions = transcript_text(session, {"presentation", "feedback"}, round_number=rnd.number)
    if not reactions:
        return Hearing(board=rnd.board)
    if MOCK:
        result = mock.listen(rnd, reactions)
    else:
        prompt = prompts.listen_prompt(
            rnd.variations.model_dump_json(indent=1, include={"variations": {"__all__": {"id", "title", "stops", "highlights", "differs_by"}}}),
            reactions,
            json.dumps([b.model_dump() for b in rnd.board]),
            rnd.dismissed,
        )
        result = _structured(prompt, Hearing, effort="low")
    return Hearing(board=without_dismissed(result.board, rnd.dismissed))


def showcase(session: Session, variation: Variation) -> Showcase:
    """The rich presentation content for one option (hotel, rooms, food, things to do, days)."""
    brief = current_brief(session)
    if MOCK:
        return mock.showcase(variation)
    prompt = prompts.showcase_prompt(
        variation.model_dump_json(indent=1, exclude={"narration"}),
        brief.model_dump_json(indent=1) if brief else "{}",
    )
    result = _structured(prompt, Showcase, effort="medium")
    result.variation_id = variation.id
    return result


def _research(variation: Variation, brief: TripBrief, level: PlanLevel) -> str:
    """Phase 1 of planning: let Claude search the web and take notes."""
    client = _get_client()
    dining = " restaurants worth booking in each stop." if level != "necessities" else " nothing else."
    messages = [
        {
            "role": "user",
            "content": prompts.RESEARCH_PROMPT.format(
                level=level,
                variation_json=variation.model_dump_json(indent=1, exclude={"narration"}),
                brief_json=brief.model_dump_json(indent=1),
                dining=dining,
            ),
        }
    ]
    notes: list[str] = []
    for _ in range(4):  # web search can pause a long turn; resume it a few times
        response = client.beta.messages.create(
            model=MODEL,
            max_tokens=16000,
            betas=BETAS,
            fallbacks="default",
            system=prompts.SYSTEM,
            output_config={"effort": "medium"},
            tools=[{"type": "web_search_20260318", "name": "web_search", "max_uses": 10}],
            messages=messages,
        )
        if response.stop_reason == "refusal":
            _check_stop(response)
        notes.extend(b.text for b in response.content if b.type == "text")
        if response.stop_reason != "pause_turn":
            break
        messages.append({"role": "assistant", "content": response.content})
    return "\n".join(notes).strip()


def research(session: Session, variation: Variation, level: PlanLevel) -> str:
    """Planning step 1 (its own request, so each step fits a serverless time limit)."""
    if MOCK:
        return "Mock research notes."
    if not WEB_SEARCH:
        return "(Web research is off. Use your own knowledge and mark prices as estimates.)"
    return _research(variation, current_brief(session), level)


def plan(session: Session, variation: Variation, level: PlanLevel, research_notes: str | None = None) -> TripPlan:
    """Planning step 2: write the structured plan from the research notes."""
    brief = current_brief(session)
    if MOCK:
        return mock.plan(variation, level)
    notes = research_notes if research_notes is not None else research(session, variation, level)
    prompt = prompts.PLAN_PROMPT.format(
        level=level,
        variation_json=variation.model_dump_json(indent=1, exclude={"narration"}),
        brief_json=brief.model_dump_json(indent=1),
        research=notes,
    )
    result = _structured(prompt, TripPlan, effort="high")
    result.level = level
    return result


def schema_report() -> dict:
    """Used by the smoke test to make sure every schema converts cleanly."""
    from anthropic.lib._parse._transform import to_json_output_format  # type: ignore

    out = {}
    for model in (BriefUpdate, VariationSet, FeedbackResult, TripPlan, Showcase):
        out[model.__name__] = len(json.dumps(to_json_output_format(model)))
    return out
