#!/usr/bin/env python3
"""Run plain-assert service/tests/test_*.py scripts in parallel.

Schedules largest files first so long suites (e.g. test_ai_chatter.py) start at
t=0 instead of forming a tail. Captures stdout/stderr to temp files (not pipes)
and decodes as UTF-8 with replacement so non-UTF-8 bytes never crash the runner
and lingering grandchildren never block a worker. Every test runs in its own
process group (`start_new_session=True`) which is killed on completion, timeout,
SIGINT, or SIGTERM (SIGTERM first, then SIGKILL after a short grace).
"""
from __future__ import annotations

import argparse
import concurrent.futures
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


class _StopSignal(BaseException):
    def __init__(self, signum: int) -> None:
        super().__init__(signum)
        self.signum = signum


def _available_cpus() -> int:
    if hasattr(os, "sched_getaffinity"):
        try:
            n = len(os.sched_getaffinity(0))
            if n > 0:
                return n
        except OSError:
            pass
    return os.cpu_count() or 4


def _default_jobs() -> int:
    env = os.environ.get("RUN_TESTS_JOBS", "").strip()
    if env.isdigit() and int(env) > 0:
        return int(env)
    return min(8, max(1, _available_cpus()))


_TERM_GRACE_S = 2.0
_STATUS_PREFIXES = ("[skip]", "[xfail]", "[xpass]", "SKIP", "(skip")


def _discover(tests_dir: Path) -> list[Path]:
    files = list(tests_dir.glob("test_*.py"))
    # Largest files first minimizes tail latency; name breaks ties deterministically.
    files.sort(key=lambda p: (-p.stat().st_size, p.name))
    return files


def _kill_group(pgid: int, sig: int = signal.SIGKILL) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError, OSError):
        pass


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Parallel runner for service/tests/test_*.py")
    ap.add_argument("tests_dir", type=Path, help="Directory containing test_*.py scripts")
    ap.add_argument("-j", "--jobs", type=int, default=_default_jobs(), help="Parallel worker count")
    ap.add_argument("--timeout", type=float, default=600.0, help="Per-file timeout in seconds")
    ap.add_argument("--python", default=sys.executable, help="Python interpreter for test scripts")
    args = ap.parse_args(argv)

    tests = _discover(args.tests_dir)
    if not tests:
        print(f"No test_*.py files found in {args.tests_dir}", file=sys.stderr)
        return 1

    stop_event = threading.Event()
    live_lock = threading.Lock()
    live_procs: set[subprocess.Popen[bytes]] = set()

    def _kill_all_live() -> None:
        with live_lock:
            procs = list(live_procs)
        for p in procs:
            _kill_group(p.pid, signal.SIGTERM)
        deadline = time.monotonic() + 0.2
        for p in procs:
            rem = max(0.0, deadline - time.monotonic())
            try:
                p.wait(timeout=rem)
            except subprocess.TimeoutExpired:
                pass
        for p in procs:
            _kill_group(p.pid, signal.SIGKILL)
            try:
                p.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                pass

    def _handle_sig(signum: int, _frame) -> None:
        if stop_event.is_set():
            return
        stop_event.set()
        raise _StopSignal(signum)

    prev_int = signal.signal(signal.SIGINT, _handle_sig)
    prev_term = signal.signal(signal.SIGTERM, _handle_sig)

    def _run_one(path: Path) -> tuple[str, int, float, str, str, bool] | None:
        t0 = time.monotonic()
        with tempfile.TemporaryFile() as out_f, tempfile.TemporaryFile() as err_f:
            with live_lock:
                if stop_event.is_set():
                    return None
                proc = subprocess.Popen(
                    [args.python, str(path)],
                    stdout=out_f,
                    stderr=err_f,
                    start_new_session=True,
                )
                live_procs.add(proc)

            timed_out = False
            rc = 1
            try:
                try:
                    rc = proc.wait(timeout=args.timeout)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    rc = 124
                    # SIGTERM first so a harness test runs atexit and removes its DB.
                    _kill_group(proc.pid, signal.SIGTERM)
                    try:
                        proc.wait(timeout=_TERM_GRACE_S)
                    except subprocess.TimeoutExpired:
                        pass
            finally:
                # Kill a test that ignored SIGTERM plus any lingering grandchildren.
                _kill_group(proc.pid, signal.SIGKILL)
                with live_lock:
                    live_procs.discard(proc)
            if proc.returncode is None:
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    pass

            if stop_event.is_set():
                return None

            out_f.seek(0)
            err_f.seek(0)
            out = out_f.read().decode("utf-8", "replace")
            err = err_f.read().decode("utf-8", "replace")
            return (path.name, rc, time.monotonic() - t0, out, err, timed_out)

    jobs = max(1, min(args.jobs, len(tests)))
    t_all = time.monotonic()
    failed: list[str] = []
    passed = 0

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=jobs)
    try:
        fut_to_path = {pool.submit(_run_one, p): p for p in tests}
        for fut in concurrent.futures.as_completed(fut_to_path):
            try:
                res = fut.result()
            except Exception as exc:  # noqa: BLE001 — report it against the file, keep going
                name = fut_to_path[fut].name
                failed.append(name)
                print(f"▶ {name}  ✗ RUNNER ERROR ({exc!r})", flush=True)
                continue
            if res is None:
                continue
            name, rc, dt, out, err, timed_out = res
            if rc == 0:
                passed += 1
                print(f"▶ {name}  ok ({dt:.2f}s)", flush=True)
                for line in out.splitlines():
                    if line.lstrip().startswith(_STATUS_PREFIXES):
                        print(f"    {line.strip()}", flush=True)
            else:
                failed.append(name)
                tag = f"TIMEOUT (>{args.timeout:.0f}s)" if timed_out else f"FAILED (rc={rc})"
                print(f"▶ {name}  ✗ {tag} ({dt:.2f}s)", flush=True)
                if out:
                    sys.stdout.write(out if out.endswith("\n") else out + "\n")
                if err:
                    sys.stderr.write(err if err.endswith("\n") else err + "\n")
                sys.stdout.flush()
                sys.stderr.flush()
    except BaseException as exc:
        stop_event.set()
        pool.shutdown(wait=False, cancel_futures=True)
        _kill_all_live()
        if not isinstance(exc, _StopSignal):
            raise
        signal.signal(exc.signum, signal.SIG_DFL)
        os.kill(os.getpid(), exc.signum)
    else:
        pool.shutdown(wait=True)
    finally:
        signal.signal(signal.SIGINT, prev_int)
        signal.signal(signal.SIGTERM, prev_term)

    wall = time.monotonic() - t_all
    print(
        f"Backend: {passed}/{len(tests)} passed, {len(failed)} failed in {wall:.2f}s (jobs={jobs})",
        flush=True,
    )
    if failed:
        print("Failed files:", ", ".join(sorted(failed)), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
