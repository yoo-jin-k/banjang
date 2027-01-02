import json
import re

from pydantic import ValidationError

from .brief import render_brief
from .scheduler import TaskSpec, validate_plan
from .server.models import MAX_TASK_SKILLS, Interview, LeadProposal, ProposedTask


def select_skills(raw: object, allowed: frozenset[str]) -> list[str]:
    if not isinstance(raw, list):
        return []
    names = (name for name in raw if isinstance(name, str) and name in allowed)
    return list(dict.fromkeys(names))[:MAX_TASK_SKILLS]


def parse_lead_reply(summary: str) -> LeadProposal:
    proposal, issues = parse_reply(summary)
    return with_notice(proposal, issues)


def with_notice(proposal: LeadProposal, issues: list[str]) -> LeadProposal:
    if not issues:
        return proposal
    return LeadProposal(
        interview=proposal.interview,
        reply=proposal.reply
        + "\n작업계획서에서 다음 내용을 확인해 주세요.\n"
        + "\n".join(issues)
        + "\n빠진 내용을 보충하거나 긴 내용을 줄여 다시 요청해 주세요.",
        tasks=[],
    )


def parse_reply(
    summary: str,
    *,
    general: bool = False,
    allowed: frozenset[str] = frozenset(),
    previous: LeadProposal | None = None,
) -> tuple[LeadProposal, list[str]]:
    data = decode_reply(summary)
    if data is None:
        return LeadProposal(reply=summary, tasks=[]), []
    proposal = LeadProposal(reply=data["reply"], tasks=[])
    if general:
        return proposal, []
    raw = data.get("interview", previous.interview if previous else None)
    if raw is not None:
        try:
            proposal.interview = Interview.model_validate(raw)
        except ValidationError:
            proposal.interview = None
    if not data["tasks"] or (proposal.interview and proposal.interview.questions):
        return proposal, []
    prior = {task.id: task.skills for task in previous.tasks} if previous else {}
    return parse_tasks(proposal, data["tasks"], allowed, prior)


def decode_reply(summary: str) -> dict | None:
    decoder = json.JSONDecoder()
    for match in re.finditer(r"\{", summary):
        try:
            data, _ = decoder.raw_decode(summary, match.start())
        except (ValueError, RecursionError):
            continue
        reply, tasks = data.get("reply"), data.get("tasks")
        if not isinstance(reply, str) or not isinstance(tasks, list):
            continue
        return data
    return None


def parse_tasks(
    proposal: LeadProposal,
    tasks: list,
    allowed: frozenset[str],
    prior: dict[str, list[str]],
) -> tuple[LeadProposal, list[str]]:
    issues = []
    items = []
    invalid_ids = []
    try:
        if len(tasks) > 5 or not all(isinstance(task, dict) for task in tasks):
            raise ValueError
        for index, raw in enumerate(tasks, 1):
            fields = raw.copy()
            brief = fields.pop("brief", None)
            text, missing = render_brief(fields.get("title"), brief)
            name = fields.get("id")
            if not isinstance(name, str) or not re.fullmatch(
                r"[a-z0-9][a-z0-9-]{0,31}", name
            ):
                labels = ", ".join(["작업 ID", *missing])
                invalid_ids.append(f"{index}번째 작업: {labels}")
                continue
            if missing:
                issues.append(f"{name}: {', '.join(missing)}")
            # 계획 오류는 보충 요청 대상이 아니므로 본문이 없어도 의존 관계를 검사합니다.
            fields["task"] = text or "작성 대기"
            fields["skills"] = select_skills(
                fields.get("skills", prior.get(name)), allowed
            )
            items.append(ProposedTask.model_validate(fields))
        if invalid_ids:
            raise ValueError
        validate_plan(
            [TaskSpec(item.id, item.task, tuple(item.depends_on)) for item in items]
        )
    except ValueError:
        notice = "작업 목록 형식이 올바르지 않아 제외했습니다."
        if invalid_ids:
            notice += "\n" + "\n".join(invalid_ids)
        proposal.reply += f"\n{notice}"
        return proposal, []
    proposal.tasks = items
    return proposal, issues
