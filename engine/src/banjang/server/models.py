from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    RootModel,
    field_validator,
    model_validator,
)

from ..billing import AgentName, Status
from ..state import RunState
from ..workflow import AgentChoice, Instructions, TaskBranch, TaskTitle, Text


class Message(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Ready(Message):
    type: Literal["ready"]
    port: int = Field(ge=1, le=65535)
    token: str


class RunSource(Message):
    model_config = ConfigDict(
        json_schema_extra={
            "anyOf": [
                {
                    "required": ["workflow_path"],
                    "properties": {"workflow_path": {"type": "string"}},
                },
                {"required": ["repo"], "properties": {"repo": {"type": "string"}}},
            ]
        }
    )

    workflow_path: str | None = Field(default=None, pattern=r"\S")
    repo: str | None = None

    @model_validator(mode="after")
    def require_source(self):
        if self.workflow_path is None and not self.repo:
            raise ValueError("순서표나 작업 폴더가 필요합니다.")
        return self


class StartRequest(RunSource):
    instructions: Instructions = Field(default_factory=list)
    reviewer: AgentChoice | None = None
    title: TaskTitle = None
    branch: TaskBranch = None
    agent: AgentChoice | None = None
    task: str | None = Field(default=None, pattern=r"\S", max_length=4000)


class ChatMessage(Message):
    role: Literal["user", "assistant"]
    text: str = Field(pattern=r"\S", max_length=8000)


CHAT_ID = r"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"


SkillName = Annotated[Text, Field(max_length=40)]
MAX_TASK_SKILLS = 3


class WorkerSkill(Message):
    name: SkillName
    when: Text = Field(max_length=200)


class WorkTemplate(WorkerSkill):
    body: Text = Field(max_length=2000)


class ChatRequest(Message):
    templates: list[WorkTemplate] = Field(default_factory=list, max_length=20)
    skills: list[WorkerSkill] = Field(default_factory=list, max_length=20)
    instructions: Instructions = Field(default_factory=list)
    chat_id: str = Field(pattern=CHAT_ID)
    repo: str | None = None
    lead: AgentChoice
    messages: list[ChatMessage] = Field(min_length=1, max_length=40)

    @field_validator("messages")
    @classmethod
    def last_user(cls, messages):
        if messages[-1].role != "user":
            raise ValueError("마지막 메시지는 사용자 메시지여야 합니다.")
        return messages


class ProposedTask(Message):
    id: str
    title: TaskTitle = None
    branch: TaskBranch = None
    task: str = Field(pattern=r"\S", max_length=4000)
    depends_on: list[str] = Field(default_factory=list)
    skills: list[SkillName] = Field(
        default_factory=list,
        max_length=MAX_TASK_SKILLS,
        json_schema_extra={"uniqueItems": True},
    )

    @field_validator("skills")
    @classmethod
    def distinct_skills(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values):
            raise ValueError("스킬이 중복됩니다.")
        return values

    @field_validator("depends_on")
    @classmethod
    def distinct_dependencies(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values):
            raise ValueError("선행 작업이 중복됩니다.")
        return values


class PlanTask(ProposedTask):
    instructions: Instructions = Field(default_factory=list)
    reviewer: AgentChoice | None = None
    agent: AgentChoice


class PlanRequest(RunSource):
    tasks: list[PlanTask] = Field(min_length=1, max_length=5)


class PlanRun(Message):
    id: str
    run_id: str


class PlanStarted(Message):
    runs: list[PlanRun]


InterviewText = Annotated[Text, Field(max_length=500)]


class InterviewQuestion(Message):
    text: InterviewText
    suggestion: InterviewText


class Interview(Message):
    understood: Text = Field(max_length=1000)
    todo: list[InterviewText] = Field(max_length=10)
    questions: list[InterviewQuestion] = Field(max_length=3)
    assumptions: list[InterviewText] = Field(max_length=8)


class LeadProposal(Message):
    interview: Interview | None = None
    reply: str
    tasks: list[ProposedTask] = Field(max_length=5)


class ChatFile(Message):
    path: str
    size: int = Field(ge=0)


class ContextUsage(Message):
    used: int | None
    window: int | None
    source: Literal["reported", "estimated"]


class CompactReply(Message):
    summary: str = Field(min_length=1, max_length=6000)
    context: ContextUsage


class ChatReply(LeadProposal):
    context: ContextUsage
    workspace: str
    files: list[ChatFile] = Field(max_length=50)
    warning: str | None = None


class ReviseRequest(Message):
    feedback: str = Field(pattern=r"\S", max_length=4000)


class RejectRequest(Message):
    reason: str = Field(pattern=r"\S")


class Run(Message):
    id: str
    task: str
    repo: str
    status: str
    created_at: datetime
    finished_at: datetime | None
    stopped: bool = False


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


class UsageWindow(Message):
    label: str
    used_percent: float = Field(ge=0, le=100)
    resets_at: datetime | None


class AgentUsage(Message):
    agent: Literal["claude", "codex"]
    ok: bool
    detail: str | None
    windows: list[UsageWindow]
    checked_at: datetime


class Usage(Message):
    agents: list[AgentUsage]


class ProjectTestsRequest(Message):
    repo: str
    command: str | None
    setup: str | None


class Suggestion(Message):
    command: str
    setup: str | None = None


class ProjectTests(ProjectTestsRequest):
    configured: bool
    suggestion: Suggestion | None


LoginState = Literal["idle", "running", "succeeded", "failed", "timed_out", "cancelled"]


class Login(Message):
    agent: AgentName
    state: LoginState
    message: str


class WorkspaceFiles(Message):
    branch: str
    files: list[str]
    truncated: bool


class FileChange(Message):
    path: str
    old_path: str | None
    status: Literal["added", "modified", "deleted", "renamed", "conflicted"]
    additions: int | None
    deletions: int | None


class WorkspaceChanges(Message):
    branch: str
    changes: list[FileChange]
    truncated: bool


class WorkspaceText(Message):
    branch: str
    content: str | None
    reason: Literal["too_large", "binary", "invalid_utf8"] | None


SCHEMAS = (
    WorkspaceFiles,
    WorkspaceChanges,
    WorkspaceText,
    Login,
    ProjectTestsRequest,
    ProjectTests,
    Usage,
    Status,
    Ready,
    StartRequest,
    PlanRequest,
    PlanStarted,
    ChatRequest,
    ChatReply,
    CompactReply,
    RejectRequest,
    ReviseRequest,
    RunList,
    Detail,
    Diff,
    Result,
    Failure,
    Auth,
    Subscribe,
    Notification,
)
