from pathlib import Path
from typing import Annotated, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from .billing import BillingMode

Text = Annotated[str, StringConstraints(min_length=1, pattern=r"\S")]
Seconds = Annotated[int, Field(strict=True, gt=0)]


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Agent(Settings):
    kind: Literal["claude"] = "claude"
    model: Text = "sonnet"
    timeout_seconds: Seconds = 300


class Tests(Settings):
    command: list[Text] = Field(default=["uvx", "pytest", "-q"], min_length=1)
    timeout_seconds: Seconds = 120


class Review(Settings):
    kind: Literal["none", "agent"] = "none"


class Limits(Settings):
    max_retries: int = Field(default=2, strict=True, ge=0)
    run_timeout_seconds: Seconds = 1800


class Workflow(Settings):
    name: Text
    repo: Path
    base: Text = Field(default="HEAD", pattern="^[^-]")
    task: Text
    billing: BillingMode = BillingMode.SUBSCRIPTION
    agent: Agent = Agent()
    tests: Tests = Tests()
    review: Review = Review()
    limits: Limits = Limits()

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
