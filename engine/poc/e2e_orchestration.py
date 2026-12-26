# 총괄의 작업 제안부터 작업자의 변경 검토와 승인 처리까지 앱 API로 확인합니다.
# 실제 AI 사용량이 차감됩니다. approve는 원본에 병합하므로 주의해 주세요.
# engine 폴더에서 다음과 같이 실행해 주세요.
# uv run python poc/e2e_orchestration.py --repo "$(cd ../../banjang-playground && pwd)" --skip-tests --message "곱셈 함수와 테스트를 추가해 주세요."

import argparse
import json
import secrets
import tempfile
import time
from pathlib import Path
from uuid import uuid4

from starlette.testclient import TestClient

from banjang.billing import BillingMode
from banjang.server.app import create_app
from banjang.server.auth import DEFAULT_ORIGINS
from banjang.workflow import load_workflow

PLAYGROUND = Path(__file__).resolve().parents[3] / "banjang-playground"
READY = {"awaiting_approval", "succeeded"}
STOPPED = READY | {"failed", "rejected", "usage_limited"}


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("양수를 입력해 주세요.")
    return number


def feedback(value: str) -> str:
    if not value.strip() or len(value) > 4000:
        message = "의견은 1~4000자로 입력해 주세요. 공백만 입력할 수 없습니다."
        raise argparse.ArgumentTypeError(message)
    return value


def parse_args(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--message", required=True)
    parser.add_argument("--revise", action="append", type=feedback, default=[])
    for role in ("lead", "worker"):
        parser.add_argument(f"--{role}", choices=("claude", "codex"), default="claude")
        parser.add_argument(f"--{role}-model")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--workflow", type=Path)
    source.add_argument("--skip-tests", action="store_true")
    source.add_argument("--test-command")
    parser.add_argument("--db", type=Path)
    parser.add_argument("--wait-seconds", type=positive, default=900)
    parser.add_argument(
        "--decision", choices=("reject", "approve", "keep"), default="reject"
    )
    parser.add_argument("--max-tasks", type=positive, default=2)
    args = parser.parse_args(argv)
    if not args.repo.is_absolute():
        parser.error("--repo에는 절대 경로를 입력해 주세요.")
    return args


def finished(states: list[str]) -> bool:
    return bool(states) and all(state in STOPPED for state in states)


def exit_code(states: list[str]) -> int:
    # 검증 후 의도적으로 거절한 실행도 승인 대기까지 도달한 것으로 봅니다.
    return 0 if states and all(state in READY for state in states) else 1


def summarize(run: dict, detail: dict) -> dict:
    state = detail["state"]
    implementation = ""
    transition = {}
    for event in detail["events"]:
        data = event["payload"]
        if event["type"] == "step_finished" and data["step"] == "implementing":
            implementation = data["summary"][:500]
        if event["type"] == "state_changed" and data["to"] == state:
            transition = data
    summary = {
        **run,
        "state": state,
        "attempt": detail["attempt"],
        "implementation": implementation,
        "reason": "" if state in READY else transition.get("reason", ""),
    }
    if state == "awaiting_approval" and transition.get("revision_failed"):
        summary["revision_failed"] = True
        summary["reason"] = transition.get("reason", "")
    return summary


def worktree_path(detail: dict) -> str | None:
    for event in reversed(detail["events"]):
        if event["type"] == "worktree_created":
            return event["payload"].get("path")
    return None


def same_worktree(before: dict, after: dict) -> bool:
    path = worktree_path(before)
    return bool(path) and path == worktree_path(after)


def diff_summary(diff: str) -> dict:
    lines = diff.splitlines()
    files = []
    for line in lines:
        if line.startswith("diff --git "):
            paths = line.removeprefix("diff --git ")
            files.append(paths.split(" b/", 1)[-1] if " b/" in paths else paths)
    return {"files": files, "lines": len(lines), "preview": lines[:80]}


def show(label, value):
    print(label, json.dumps(value, ensure_ascii=False), flush=True)


class RequestFailed(Exception):
    pass


def request(client, path, body=None):
    response = client.get(path) if body is None else client.post(path, json=body)
    if not response.is_success:
        try:
            data = response.json()
        except ValueError:
            data = {}
        detail = data.get("detail", data.get("error", {}).get("message"))
        show(response.status_code, {"detail": detail})
        raise RequestFailed
    return response.json()


def wait_for_runs(client, runs, seconds):
    deadline = time.monotonic() + seconds
    details = {}
    while True:
        for run in runs:
            key = run["run_id"]
            previous = details.get(key, {}).get("state")
            if previous in STOPPED:
                continue
            if time.monotonic() >= deadline:
                return None
            detail = request(client, f"/api/runs/{key}")
            details[key] = detail
            if detail["state"] != previous:
                show("상태", {**run, "state": detail["state"]})
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        if finished([item["state"] for item in details.values()]):
            return details
        time.sleep(min(5, remaining))


def show_result(client, item):
    show("요약", item)
    if item["state"] == "awaiting_approval":
        diff = request(client, f"/api/runs/{item['run_id']}/diff")["diff"]
        changes = diff_summary(diff)
        preview = changes.pop("preview")
        item.update(changes)
        show("변경", changes)
        print("\n".join(preview), flush=True)


def run_plan(client, args, result):
    status = request(client, "/api/status")
    show("구독", status)
    methods = {item["agent"]: item["method"] for item in status["agents"]}
    if any(methods.get(kind) != "subscription" for kind in (args.lead, args.worker)):
        return 2

    repo = str(args.repo.resolve())
    plan = {"repo": repo}
    if args.workflow:
        workflow = load_workflow(args.workflow)
        if (
            workflow.billing != BillingMode.SUBSCRIPTION
            or workflow.repo != args.repo.resolve()
        ):
            print("연습용 저장소의 구독 순서표만 사용할 수 있습니다.")
            return 2
        plan["workflow_path"] = str(args.workflow.resolve())

    elif args.skip_tests or args.test_command:
        request(
            client,
            "/api/project-tests",
            {"repo": repo, "command": args.test_command, "setup": None},
        )
    else:
        print("--workflow, --test-command 또는 --skip-tests를 지정해 주세요.")
        return 2

    chat = request(
        client,
        "/api/chat",
        {
            "chat_id": str(uuid4()),
            "repo": repo,
            "lead": {"kind": args.lead, "model": args.lead_model},
            "messages": [{"role": "user", "text": args.message}],
        },
    )
    for field in ("reply", "tasks", "files", "context", "warning"):
        show(field, chat[field])
    if not chat["tasks"]:
        print("작업 제안 없음")
        return 3

    worker = {"kind": args.worker, "model": args.worker_model}
    tasks = chat["tasks"][: args.max_tasks]
    plan["tasks"] = [{**task, "agent": worker} for task in tasks]
    runs = request(client, "/api/plans", plan)["runs"]
    result["runs"] = runs
    show("실행", runs)
    details = wait_for_runs(client, runs, args.wait_seconds)
    if details is None:
        print("대기 시간 초과. 서버 종료를 기다립니다.", flush=True)
        return 4

    summaries = [summarize(run, details[run["run_id"]]) for run in runs]
    result["runs"] = summaries
    for item in summaries:
        show_result(client, item)

    revisions = result["revisions"] = []
    for opinion in args.revise:
        if not summaries or summaries[0]["state"] != "awaiting_approval":
            return 1
        run = runs[0]
        key = run["run_id"]
        response = request(client, f"/api/runs/{key}/revise", {"feedback": opinion})
        if response.get("state") != "implementing":
            show("의견 접수 실패", response)
            return 1
        updated = wait_for_runs(client, [run], args.wait_seconds)
        if updated is None:
            print("대기 시간 초과. 서버 종료를 기다립니다.", flush=True)
            return 4
        item = summarize(run, updated[key])
        item["same_worktree"] = same_worktree(details[key], updated[key])
        details[key] = updated[key]
        summaries[0] = item
        show_result(client, item)
        revisions.append(item.copy())
        if item.get("revision_failed"):
            break

    code = exit_code([item["state"] for item in summaries])
    if any(item.get("revision_failed") for item in summaries):
        if args.decision == "approve":
            return 1
        code = 1
    for item in summaries:
        if item["state"] != "awaiting_approval" or args.decision == "keep":
            continue
        path = f"/api/runs/{item['run_id']}/{args.decision}"
        body = {"reason": "검증 스크립트"} if args.decision == "reject" else {}
        state = request(client, path, body)["state"]
        item["decision_state"] = state
        show(args.decision, {"run_id": item["run_id"], "state": state})
        if state != ("rejected" if args.decision == "reject" else "succeeded"):
            code = 1
    return code


def main():
    args = parse_args()
    repo = args.repo.resolve()
    if repo != PLAYGROUND.resolve() or not (repo / ".git").exists():
        print("형제 Git 저장소 banjang-playground에서만 검증할 수 있습니다.")
        return 2
    db = args.db or Path(tempfile.mkdtemp()) / "events.db"
    result = {"db": str(db.resolve()), "decision": args.decision, "runs": []}
    token = secrets.token_urlsafe(32)
    headers = {"Authorization": f"Bearer {token}", "Origin": DEFAULT_ORIGINS[0]}
    try:
        with TestClient(
            create_app(db, token), headers=headers, raise_server_exceptions=False
        ) as client:
            code = run_plan(client, args, result)
    except RequestFailed:
        code = 1
    except (OSError, ValueError):
        print("순서표와 실행 경로를 확인해 주세요.")
        code = 1
    show("SUMMARY", {**result, "exit_code": code})
    return code


if __name__ == "__main__":
    raise SystemExit(main())
