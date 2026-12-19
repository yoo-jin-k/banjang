"""PoC 1단계: 명령 하나 실행하고 결과 받기

목표: banjang-playground 저장소에서 `git status`를 실행하고
      종료 코드와 출력 글자를 화면에 찍는다.

힌트
- subprocess.run(...)을 찾아보세요.
- 어느 폴더에서 실행할지(cwd), 출력을 글자로 받을지(capture_output, text)를 정해야 합니다.
- 종료 코드 0 = 성공, 그 외 = 실패

실행: (engine 폴더에서) uv run python poc/step1_run.py
"""

from pathlib import Path

PLAYGROUND = Path(__file__).resolve().parents[3] / "banjang-playground"


def main() -> None:
    print(f"대상 저장소: {PLAYGROUND}")
    # TODO: 여기에 직접 작성해 보세요.


if __name__ == "__main__":
    main()
