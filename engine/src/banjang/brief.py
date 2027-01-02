from .workflow import normalize_title

FIELDS = {
    "requirement": "요구사항",
    "reason": "필요한 이유",
    "steps": "작업 목록",
    "files": "수정할 파일",
    "references": "참고만 할 파일",
    "forbidden": "하면 안 되는 것",
    "done": "완료 기준",
    "test_files": "TC 파일 위치",
    "test_cases": "확인할 상황",
    "docs": "문서화",
    "code_rules": "코드 작성 방식",
}


def render_brief(title: object, brief: object) -> tuple[str, list[str]]:
    heading = normalize_title(title)
    issues = [] if heading else ["제목"]
    fields = brief if isinstance(brief, dict) else {}
    values = {}
    for key, label in FIELDS.items():
        if key == "code_rules" and key not in fields:
            continue
        raw = fields.get(key)
        items = [raw] if key in ("requirement", "reason") else raw
        required = key in ("requirement", "steps", "done")
        if (
            not isinstance(items, list)
            or not items
            or any(
                not isinstance(item, str)
                or not item.strip()
                or (required and item.strip() == "없음")
                for item in items
            )
        ):
            issues.append(label)
            continue
        values[key] = [item.strip() for item in items]
    if issues:
        return "", issues

    def bullets(key: str, prefix: str = "- ") -> str:
        return "\n".join(prefix + item for item in values[key])

    steps = "\n".join(f"{i}. {step}" for i, step in enumerate(values["steps"], 1))
    rules = "\n" + bullets("code_rules") if "code_rules" in values else ""
    tc_rules = ""
    if values["test_files"] != ["없음"]:
        tc_rules = """
코드를 고치기 전에 완료 기준을 보고 위 파일에 TC를 표로 먼저 적는다.
표 칸: TC 번호, 확인할 기능, 사전 조건, 실행 순서, 기대 결과, 실제 결과, 상태, 근거
상태는 미실행, 통과, 실패, 보류 중 하나이며 실제로 실행한 것만 통과나 실패로 적는다."""
    docs_rule = "\n문서까지 고쳐야 완료다." if values["docs"] != ["없음"] else ""
    text = f"""{heading}

## 2. 요구사항과 의도
요구사항: {values["requirement"][0]}
필요한 이유: {values["reason"][0]}

## 3. 작업 목록
{steps}

## 4. 수정 범위
### 수정할 파일
{bullets("files")}

### 참고만 할 파일
{bullets("references")}

## 5. 하면 안 되는 것
{bullets("forbidden")}

## 6. 코드 작성 방식
프로젝트 지침 파일(AGENTS.md, CLAUDE.md)이 있으면 읽고 따르며 주변 코드의 구조와 이름 방식을 따른다.{rules}

## 7. 완료 기준
{bullets("done", "- [ ] ")}

## 8. 테스트
### TC 파일 위치
{bullets("test_files")}{tc_rules}

### 확인할 상황
{bullets("test_cases")}

### 실행 방법
안내된 테스트 명령으로 확인한다. 안내가 없으면 실행하지 않고 보고에 밝힌다.
통과시키려고 기대 결과를 바꾸거나 테스트를 지우지 않는다.

## 9. 문서화
{bullets("docs")}{docs_rule}

## 10. 보고
변경한 내용과 파일, 테스트 결과, 못 한 것과 남은 위험을 보고한다."""
    if len(text) > 4000:
        return "", ["작업계획서 4000자 초과"]
    return text, []
