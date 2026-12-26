import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Annotated

import typer

from .billing import status as billing_status
from .git import GitError
from .replay import replay
from .state import RunState, is_terminal
from .store import DEFAULT_DB_PATH, EventStore
from .wiring import WorkflowRun
from .workflow import AgentChoice, load_workflow

app = typer.Typer(no_args_is_help=True, pretty_exceptions_enable=False)
Database = Annotated[Path, typer.Option("--db")]


@contextmanager
def session(db: Path):
    try:
        with closing(EventStore(db)) as store:
            yield store
    except (ValueError, FileNotFoundError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(2) from exc
    except (GitError, OSError, sqlite3.Error, RuntimeError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(1) from exc


def report(run_id: str, state: RunState, store: EventStore | None = None):
    typer.echo(f"{run_id} {state.value}")
    if store is not None and state is RunState.AWAITING_APPROVAL:
        change = next(
            e["payload"]
            for e in reversed(store.events(run_id))
            if e["type"] == "state_changed"
        )
        if change["from"] == RunState.MERGING.value:
            typer.echo(f"병합 실패: {change['reason']}", err=True)
            raise typer.Exit(1)
    if is_terminal(state) and state is not RunState.SUCCEEDED:
        raise typer.Exit(1)


@app.command()
def doctor():
    typer.echo(billing_status().model_dump_json())


@app.command()
def run(
    workflow: Path,
    db: Database = DEFAULT_DB_PATH,
    agent: str | None = None,
    model: str | None = None,
):
    with session(db) as store:
        plan = load_workflow(workflow)
        if agent is not None or model is not None:
            kind = plan.agent.kind if agent is None else agent
            plan = plan.with_agent(AgentChoice(kind=kind, model=model))
        job = WorkflowRun.start(store, plan)
        report(job.run_id, job.execute().state)


@app.command()
def resume(run_id: str, db: Database = DEFAULT_DB_PATH):
    with session(db) as store:
        job = WorkflowRun.resume_job(store, run_id)
        report(run_id, job.execute().state, store)


@app.command()
def approve(run_id: str, db: Database = DEFAULT_DB_PATH):
    with session(db) as store:
        report(run_id, WorkflowRun.open(store, run_id).execute("approve").state, store)


@app.command()
def reject(
    run_id: str,
    reason: Annotated[str, typer.Option("--reason")],
    db: Database = DEFAULT_DB_PATH,
):
    with session(db) as store:
        report(run_id, WorkflowRun.open(store, run_id).execute("reject", reason).state)


@app.command()
def status(
    run_id: Annotated[str | None, typer.Argument()] = None,
    db: Database = DEFAULT_DB_PATH,
):
    with session(db) as store:
        if run_id is None:
            for row in store.unfinished_runs():
                key = row["id"]
                typer.echo(f"{key} {replay(store.events(key)).state.value}")
            return
        events = store.events(run_id)
        if not events:
            raise ValueError("실행 ID를 찾을 수 없습니다.")
        for event in events:
            data = event["payload"]
            summary = (
                data.get("summary")
                or data.get("detail")
                or data.get("reason")
                or data.get("branch")
                or data.get("status", "")
            )
            typer.echo(
                f"{event['seq']} {event['type']} {data.get('step', data.get('to', ''))} {summary}"
            )
        report(run_id, replay(events).state)


@app.command()
def diff(run_id: str, db: Database = DEFAULT_DB_PATH):
    with session(db) as store:
        typer.echo(WorkflowRun.open(store, run_id).diff(), nl=False)


@app.command()
def serve(
    port: Annotated[int, typer.Option(min=0, max=65535)] = 0,
    db: Database = DEFAULT_DB_PATH,
):
    from .server.main import serve as run_server

    run_server(db, port)
