from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, RootModel

from ..billing import Status
from ..state import RunState


class Message(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Ready(Message):
    type: Literal["ready"]
    port: int = Field(ge=1, le=65535)
    token: str


class StartRequest(Message):
    workflow_path: str = Field(pattern=r"\S")


class RejectRequest(Message):
    reason: str = Field(pattern=r"\S")


class Run(Message):
    id: str
    task: str
    repo: str
    status: str
    created_at: datetime
    finished_at: datetime | None


class RunList(RootModel[list[Run]]):
    pass


class Event(Message):
    seq: int = Field(ge=1)
    type: str
    payload: dict[str, Any]
    created_at: datetime


class Detail(Message):
    run: Run
    state: RunState
    attempt: int
    events: list[Event]


class Diff(Message):
    diff: str


class Result(Message):
    id: str
    state: RunState


class Error(Message):
    code: Literal["not_found", "conflict", "invalid", "unauthorized", "forbidden"]
    message: str


class Failure(Message):
    error: Error


class Auth(Message):
    type: Literal["auth"]
    token: str


class Subscribe(Message):
    type: Literal["subscribe"]
    run_id: str | None
    after_seq: int | None = Field(default=None, strict=True, ge=0)


class Notification(Message):
    type: Literal["event"]
    run_id: str
    event: Event


SCHEMAS = (
    Status,
    Ready,
    StartRequest,
    RejectRequest,
    RunList,
    Detail,
    Diff,
    Result,
    Failure,
    Auth,
    Subscribe,
    Notification,
)
