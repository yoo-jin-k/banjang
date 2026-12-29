import re
from pathlib import Path
from typing import Annotated, Literal

import yaml
from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
)

from .billing import BillingMode

Text = Annotated[str, StringConstraints(min_length=1, pattern=r"\S")]
Seconds = Annotated[int, Field(strict=True, gt=0)]


def normalize_title(value: object) -> str | None:
    # 선택 제목이 잘못되어도 유효한 작업 목록은 유지합니다.
    if not isinstance(value, str) or len(value) > 60 or "\0" in value:
        return None
    if value.splitlines() != [value]:
        return None
    return value.strip() or None


TitleText = Annotated[
    str, StringConstraints(min_length=1, max_length=60, pattern=r"^[^\r\n]+$")
]
TaskTitle = Annotated[TitleText | None, BeforeValidator(normalize_title)]


BRANCH_PATTERN = r"^(feature|fix|refactor|docs)/[a-z][a-z0-9]*(_[a-z0-9]+)*$"
RESERVED_WORDS = {"claude", "codex", "gpt", "openai", "anthropic"}


def normalize_branch(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    branch = value.replace("-", "_")
    if not re.fullmatch(BRANCH_PATTERN, branch):
        return None
    name = branch.split("/")[1]
    if len(name) > 40 or RESERVED_WORDS.intersection(name.split("_")):
        return None
    return branch


BranchText = Annotated[str, StringConstraints(pattern=BRANCH_PATTERN)]
TaskBranch = Annotated[BranchText | None, BeforeValidator(normalize_branch)]


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")


AgentKind = Literal["claude", "codex"]
ModelName = Annotated[
    str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
]


class AgentChoice(Settings):
    kind: AgentKind
    model: ModelName | None = None


class Agent(AgentChoice):
    kind: AgentKind = "claude"
    timeout_seconds: Seconds = 300


class Tests(Settings):
    command: list[Text] = Field(default=["uvx", "pytest", "-q"], min_length=1)
    timeout_seconds: Seconds = 120
    setup: list[Text] | None = Field(default=None, min_length=1)
    setup_timeout_seconds: Seconds = 600


class Review(Settings):
    agent: AgentChoice | None = None
    kind: Literal["none", "agent"] = "none"


class Limits(Settings):
    max_retries: int = Field(default=2, strict=True, ge=0)
    run_timeout_seconds: Seconds = 1800


class Workflow(Settings):
    name: Text
    repo: Path
    base: Text = Field(default="HEAD", pattern="^[^-]")
    task: Text
    title: TaskTitle = None
    branch: TaskBranch = None
    billing: BillingMode = BillingMode.SUBSCRIPTION
    agent: Agent = Agent()
    tests: Tests | None = Tests()
    review: Review = Review()
    limits: Limits = Limits()

    def with_agent(self, choice: AgentChoice) -> "Workflow":
        data = self.model_dump()
        data["agent"].update(choice.model_dump())
        return Workflow.model_validate(data)

    @field_validator("repo", mode="before")
    @classmethod
    def check_repo(cls, value):
        if isinstance(value, str) and not value.strip():
            raise ValueError("저장소 경로가 비어 있습니다.")
        return value


def load_workflow(path: Path) -> Workflow:
    path = Path(path).resolve()
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except yaml.YAMLError as exc:
        raise ValueError(f"YAML 형식 오류: {exc}") from exc
    workflow = Workflow.model_validate(data)
    workflow.repo = (path.parent / workflow.repo).resolve()
    return workflow
