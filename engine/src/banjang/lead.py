import re
import subprocess
from pathlib import Path

from .adapters import claude, codex
from .adapters.base import AgentResult, AgentStatus
from .billing import BillingMode
from .lead_prompt import build_prompt, compact_prompt, revision_prompt
from .lead_reply import parse_reply, with_notice
from .server.models import (
    CHAT_ID,
    ChatFile,
    ChatMessage,
    ChatReply,
    CompactReply,
    ContextUsage,
    WorkerSkill,
    WorkTemplate,
)
from .workflow import AgentChoice, Instructions

ERRORS = {
    AgentStatus.USAGE_LIMITED: "총괄 AI 사용량 한도에 도달했습니다.",
    AgentStatus.NOT_RUN: "총괄 AI를 시작할 수 없습니다.",
    AgentStatus.FAILED: "총괄 AI 응답을 받지 못했습니다.",
}


class LeadError(Exception):
    pass


def chat_workspace(store_path: Path, chat_id: str) -> Path:
    if not re.fullmatch(CHAT_ID, chat_id):
        raise LeadError("대화 ID가 올바르지 않습니다.")
    try:
        chats = store_path.parent.resolve() / "chats"
        workspace = chats / chat_id
        for folder in (chats, workspace):
            folder.mkdir(parents=True, exist_ok=True)
            if folder.resolve(strict=True) != folder or folder.is_symlink():
                raise LeadError("대화 폴더 경로가 올바르지 않습니다.")
        return workspace
    except (OSError, RuntimeError) as exc:
        raise LeadError("대화 폴더를 열 수 없습니다.") from exc


def snapshot(workspace: Path) -> dict[str, tuple[int, int]]:
    files = {}
    for root, dirs, names in workspace.walk():
        dirs[:] = [name for name in dirs if not name.startswith(".")]
        for name in sorted(names):
            path = root / name
            try:
                target = path.resolve(strict=True)
                if not target.is_relative_to(workspace) or not target.is_file():
                    continue
                parts = path.relative_to(workspace).parts
                parts += target.relative_to(workspace).parts
                if any(part.startswith(".") for part in parts):
                    continue
                info = target.stat()
                files[path.relative_to(workspace).as_posix()] = (
                    info.st_size,
                    info.st_mtime_ns,
                )
            except (OSError, RuntimeError):
                continue
    return files


def git_status(repo: Path | None) -> bytes | None:
    if repo is None:
        return None
    try:
        result = subprocess.run(
            [
                "git",
                "--no-optional-locks",
                "status",
                "--porcelain",
                "--untracked-files=all",
            ],
            cwd=repo,
            capture_output=True,
            check=False,
            timeout=15,
        )
        return result.stdout if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def context_usage(result: AgentResult, prompt: str) -> ContextUsage:
    if result.context_tokens is None:
        return ContextUsage(
            used=(len(prompt) + 1) // 2, window=None, source="estimated"
        )
    return ContextUsage(
        used=result.context_tokens, window=result.context_window, source="reported"
    )


def compact(
    lead: AgentChoice, messages: list[ChatMessage], *, workspace: Path
) -> CompactReply:
    prompt = compact_prompt(messages)
    adapter = claude if lead.kind == "claude" else codex
    options = {"skip_git_check": True} if lead.kind == "codex" else {}
    try:
        result = adapter.run_agent(
            prompt,
            cwd=workspace,
            read_only=True,
            model=lead.model,
            timeout=300,
            billing=BillingMode.SUBSCRIPTION,
            **options,
        )
    except (OSError, ValueError) as exc:
        raise LeadError(ERRORS[AgentStatus.NOT_RUN]) from exc
    if result.status != AgentStatus.SUCCESS:
        raise LeadError(ERRORS[result.status])
    summary = result.summary.strip()[:6000]
    if not summary:
        raise LeadError(ERRORS[AgentStatus.FAILED])
    return CompactReply(summary=summary, context=context_usage(result, prompt))


def propose(
    repo: Path | None,
    lead: AgentChoice,
    messages: list[ChatMessage],
    *,
    workspace: Path,
    instructions: Instructions | None = None,
    templates: list[WorkTemplate] | None = None,
    skills: list[WorkerSkill] | None = None,
    invoke=None,
) -> ChatReply:
    adapter = claude if lead.kind == "claude" else codex
    model = lead.model or ("sonnet" if lead.kind == "claude" else None)
    skills = skills or []
    allowed = frozenset(item.name for item in skills)
    prompt = build_prompt(repo, messages, instructions or [], templates or [], skills)
    run = invoke or adapter.run_agent
    options = {}
    if lead.kind == "codex":
        options["skip_git_check"] = True
    elif repo is not None:
        options["add_dir"] = repo
    before = snapshot(workspace)
    status = git_status(repo)

    def request(message: str) -> AgentResult:
        try:
            return run(
                message,
                cwd=workspace,
                read_only=False,
                model=model,
                timeout=300,
                billing=BillingMode.SUBSCRIPTION,
                **options,
            )
        except (OSError, ValueError):
            return AgentResult(AgentStatus.NOT_RUN, "")

    result = request(prompt)
    if result.status == AgentStatus.SUCCESS:
        proposal, issues = parse_reply(
            result.summary, general=repo is None, allowed=allowed
        )
        if issues:
            retry = request(revision_prompt(prompt, result.summary, issues))
            if retry.status == AgentStatus.SUCCESS:
                proposal, issues = parse_reply(
                    retry.summary, allowed=allowed, previous=proposal
                )
            proposal = with_notice(proposal, issues)
    warning = None
    if status is not None:
        after = git_status(repo)
        if after is None:
            warning = "주의: 선택한 폴더의 변경 여부를 확인하지 못했습니다."
        elif after != status:
            warning = (
                "주의: 총괄이 선택한 폴더의 파일을 바꿨습니다. 변경을 확인해 주세요."
            )
    suffix = f"\n{warning}" if warning else ""
    if result.status != AgentStatus.SUCCESS:
        raise LeadError(ERRORS[result.status] + suffix)
    files = [
        ChatFile(path=name, size=info[0])
        for name, info in snapshot(workspace).items()
        if before.get(name) != info
    ]
    return ChatReply(
        context=context_usage(result, prompt),
        reply=proposal.reply + suffix,
        interview=proposal.interview,
        tasks=proposal.tasks if repo else [],
        warning=warning,
        workspace=str(workspace),
        files=files[:50],
    )
