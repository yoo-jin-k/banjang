from pathlib import Path

import pytest

from banjang.brief import render_brief

BRIEF = {
    "requirement": "목록 정렬",
    "reason": "찾기 쉽게",
    "steps": ["이름을 읽는다.", "이름순으로 정렬한다."],
    "files": ["list.py"],
    "references": ["model.py"],
    "forbidden": ["원본 변경"],
    "done": ["가가 나보다 앞에 보인다."],
    "test_files": ["test_list.py"],
    "test_cases": ["역순 목록"],
    "docs": ["README.md"],
}


def test_render():
    text, issues = render_brief("목록 정렬", BRIEF)
    assert not issues
    assert text.splitlines()[0] == "목록 정렬"
    assert "1. 이름을 읽는다.\n2. 이름순으로 정렬한다." in text
    assert "- [ ] 가가 나보다 앞에 보인다." in text
    assert "AGENTS.md, CLAUDE.md" in text and "주변 코드의 구조와 이름 방식" in text
    assert "안내가 없으면 실행하지 않고 보고에 밝힌다." in text
    assert "변경한 내용과 파일, 테스트 결과, 못 한 것과 남은 위험" in text
    for value in BRIEF.values():
        for item in value if isinstance(value, list) else [value]:
            assert item in text
    custom = dict(BRIEF, code_rules=["기존 비교 함수 사용"])
    updated, issues = render_brief("목록 정렬", custom)
    assert not issues
    assert updated == text.replace("따른다.", "따른다.\n- 기존 비교 함수 사용")


def test_template_headings():
    path = Path(__file__).resolve().parents[2] / "docs/templates/work_order.md"
    template = path.read_text(encoding="utf-8")
    text, _ = render_brief("목록 정렬", BRIEF)

    def headings(body):
        return [line for line in body.splitlines() if line.startswith("## ")]

    assert headings(template)[0] == "## 1. 제목"
    assert len(headings(text)) == 9
    assert headings(text) == headings(template)[1:]


@pytest.mark.parametrize("key", BRIEF)
def test_missing(key):
    brief = BRIEF.copy()
    del brief[key]
    text, issues = render_brief("목록 정렬", brief)
    assert not text and len(issues) == 1


@pytest.mark.parametrize("key", [*BRIEF, "code_rules"])
@pytest.mark.parametrize("value", [None, 1, {}, "", " ", [], [""], ["x", " "], [1]])
def test_invalid_field(key, value):
    text, issues = render_brief("목록 정렬", {**BRIEF, key: value})
    assert not text and len(issues) == 1


@pytest.mark.parametrize("key", [*BRIEF, "code_rules"])
def test_field_type_and_absence(key):
    scalar = key in ("requirement", "reason")
    wrong = ["내용"] if scalar else "내용"
    assert render_brief("제목", {**BRIEF, key: wrong})[1]
    absent = " 없음 " if scalar else [" 없음 "]
    text, issues = render_brief("제목", {**BRIEF, key: absent})
    if key in ("requirement", "steps", "done"):
        assert issues and not text
    else:
        assert not issues and "없음" in text


def test_length_limit():
    text, _ = render_brief("제목", BRIEF)
    brief = dict(BRIEF, reason=BRIEF["reason"] + "가" * (4000 - len(text)))
    text, issues = render_brief("제목", brief)
    assert not issues and len(text) == 4000
    brief["reason"] += "가"
    text, issues = render_brief("제목", brief)
    assert not text and "4000자 초과" in issues[0]


@pytest.mark.parametrize("tc", [True, False])
@pytest.mark.parametrize("docs", [True, False])
def test_completion_rules(tc, docs):
    brief = {
        **BRIEF,
        "test_files": ["docs/test-cases/list.md" if tc else " 없음 "],
        "docs": ["README.md" if docs else "없음"],
    }
    text, issues = render_brief("정렬", brief)
    assert not issues
    tests, documents = text.split("## 8. 테스트")[1].split("## 9. 문서화")
    assert "통과시키려고 기대 결과를 바꾸거나 테스트를 지우지 않는다." in tests
    rule = "코드를 고치기 전에 완료 기준을 보고 위 파일에 TC를 표로 먼저 적는다."
    assert (rule in tests) == tc
    assert ("표 칸: TC 번호" in tests) == tc
    assert ("상태는 미실행, 통과, 실패, 보류" in tests) == tc
    section = documents.split("## 10. 보고")[0]
    assert ("문서까지 고쳐야 완료다." in section) == docs
