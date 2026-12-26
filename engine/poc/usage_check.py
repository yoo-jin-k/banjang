from banjang import usage


def print_usage():
    results = (usage.claude_usage(), usage.codex_usage())
    for result in results:
        print(f"{result.agent} ok={result.ok} detail={result.detail or '-'}")
        for window in result.windows:
            reset = window.resets_at.isoformat() if window.resets_at else "-"
            print(
                f"  label={window.label} used_percent={window.used_percent:g}%"
                f" resets_at={reset}"
            )
    return any(result.ok for result in results)


if __name__ == "__main__":
    raise SystemExit(0 if print_usage() else 1)
