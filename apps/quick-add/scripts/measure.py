#!/usr/bin/env python3
"""Measures the running time of the box on the current Wayland session.

Starts the app itself, so stop a running one first, or set T3_QUICK_ADD_HOME to use a separate copy.
The clock starts before `t3-quick-add toggle` does, as with a compositor shortcut.

    python3 scripts/measure.py target/release/t3-quick-add [rounds] [seconds between them]
"""

import os
import re
import statistics
import subprocess
import sys
import threading
import time

program = sys.argv[1]
rounds = int(sys.argv[2]) if len(sys.argv) > 2 else 30
pause = float(sys.argv[3]) if len(sys.argv) > 3 else 0.25
steps: list[tuple[str, int]] = []
news = threading.Condition()

app = subprocess.Popen(
    [program],
    env={**os.environ, "T3_QUICK_ADD_TRACE": "1"},
    stderr=subprocess.PIPE,
    text=True,
)


def follow():
    for line in app.stderr:
        found = re.match(r"trace (\w+) (\d+)", line)
        with news:
            if found:
                steps.append((found[1], int(found[2])))
            else:
                print(line, end="", file=sys.stderr)
            news.notify_all()


def wait(names, since, timeout=5):
    """The time of each step after `since`, in milliseconds."""
    end = time.monotonic() + timeout
    with news:
        while True:
            seen = {}
            for name, at in steps:
                if at >= since and name in names:
                    seen.setdefault(name, (at - since) / 1000)
            if len(seen) == len(names):
                return seen
            if not news.wait(end - time.monotonic()):
                raise SystemExit(f"waited for {names}, saw {seen}")


def now():
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC) // 1000


def memory():
    with open(f"/proc/{app.pid}/smaps_rollup") as file:
        found = dict(re.findall(r"^(\w+):\s+(\d+) kB", file.read(), re.M))
    private = int(found["Private_Clean"]) + int(found["Private_Dirty"])
    return f"{int(found['Rss']) / 1024:.0f} MB resident, {private / 1024:.0f} MB of it its own"


def show(name, values):
    values = sorted(values)
    high = values[min(len(values) - 1, int(len(values) * 0.95))]
    print(f"{name:34}{statistics.median(values):7.1f}{high:7.1f}{values[-1]:7.1f}")


started = now()
threading.Thread(target=follow, daemon=True).start()
print(f"start to ready: {wait(['ready'], started, 30)['ready']:.0f} ms")
time.sleep(2)
print(f"idle before the first box: {memory()}")
opened: list[dict[str, float]] = []
closed: list[float] = []
try:
    for _ in range(rounds):
        since = now()
        subprocess.run([program, "toggle"], check=True)
        opened.append(wait(["show", "drawn", "focused", "visible"], since))
        time.sleep(0.25)
        since = now()
        subprocess.run([program, "toggle"], check=True)
        closed.append(wait(["hidden"], since)["hidden"])
        time.sleep(pause)
    print(f"{'ms after the shortcut':34}{'median':>7}{'p95':>7}{'max':>7}")
    show("command reached the app", [r["show"] for r in opened])
    show("drawn and handed over", [r["drawn"] for r in opened])
    show("keyboard is in the box", [r["focused"] for r in opened])
    show("on the screen", [r["visible"] for r in opened])
    show("close", closed)
    print("on the screen, by round:", *(round(r["visible"]) for r in opened))
    time.sleep(2)
    print(f"idle afterwards: {memory()}")
    ticks = lambda: sum(map(int, open(f"/proc/{app.pid}/stat").read().split()[13:15]))
    before = ticks()
    time.sleep(5)
    print(f"processor ticks in 5 idle seconds: {ticks() - before}")
finally:
    subprocess.run([program, "quit"], check=False)
    app.wait(5)
