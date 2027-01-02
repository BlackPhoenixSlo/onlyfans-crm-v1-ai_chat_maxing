"""Host-side launcher and parent-side key resolution for isolated sandbox workers."""
from __future__ import annotations

import asyncio
import contextlib
import fcntl
import json
import os
import re
import shutil
import signal
import sys
import time
from collections.abc import AsyncIterator, Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import guards, meta

SERVICE_DIR = Path(__file__).resolve().parents[1]

SANDBOX_DB_ENV_VARS: tuple[str, ...] = (
    "DATABASE_URL",
    "CHATTERLY_DB_URL",
    "FAN_SANDBOX_SOURCE_DB",
)
PROVIDER_KEY_ENV_VARS: tuple[str, ...] = guards.ALL_PROVIDER_KEY_ENVS
ENGINE_FLAG_ENV_VARS: tuple[str, ...] = (
    "STYLE_FORCE_OFF",
    "PINS_OFF",
    "VAULT_POOL_CACHE_TTL_S",
    "VAULT_MEANING_DIR",
    "VAULT_IMAGE_DIR",
    "LLM_RESP_TEXT_CAP",
)
WORKER_SLOTS = 2
WORKER_TIMEOUT_S = 120.0


class SandboxBusyError(RuntimeError):
    """Another sandbox action is already running for this account."""


class SandboxSlotsBusyError(RuntimeError):
    """Every worker slot of this host stayed taken for the whole wait."""


class SandboxWorkerError(RuntimeError):
    """The sandbox worker exited with an error or returned invalid output."""


class SandboxTimeoutError(SandboxWorkerError):
    """The sandbox worker was killed because it ran out of time."""


@dataclass(frozen=True)
class ResolvedSandboxKeys:
    env_keys: dict[str, str]
    allowed_hosts: tuple[str, ...]
    twin_base_url: str = ""


def _validate_account_id(account_id: str) -> str:
    aid = str(account_id or "").strip()
    if (
        not aid
        or aid in (".", "..")
        or "/" in aid
        or "\\" in aid
        or "\x00" in aid
        or aid.startswith(".")
    ):
        raise ValueError(f"invalid account_id for sandbox: {account_id!r}")
    return aid


async def resolve_provider_keys(
    account_id: str,
    *,
    engine: str,
    writer_model: str | None = None,
    purpose: str = "",
) -> ResolvedSandboxKeys:
    """Resolve provider API keys on the parent side using live `llm_client._tenant_api_key`
    for the writer model's provider and `typesafe` only."""
    import llm_client
    import llm_providers
    from automations import _common

    aid = _validate_account_id(account_id)
    if engine not in meta.ENGINE_PURPOSES:
        raise ValueError(f"engine must be 'script_chatter' or 'ai_chatter', got {engine!r}")

    call_purpose = purpose or meta.ENGINE_PURPOSES[engine][0]
    model_id = writer_model or await _common.resolve_model(aid, call_purpose)
    mdl = llm_client.MODELS.get(model_id)
    if mdl is None:
        raise llm_client.LLMConfigError(f"unknown model {model_id!r}")

    required_providers: list[str] = []
    for pname in (mdl.provider, "typesafe"):
        if pname not in required_providers:
            required_providers.append(pname)

    env_keys: dict[str, str] = {}
    hosts: list[str] = []
    twin_base_url = ""

    for pname in required_providers:
        prov = llm_providers.PROVIDERS.get(pname)
        if prov is None:
            raise llm_client.LLMConfigError(f"unknown provider {pname!r}")
        try:
            key = await llm_client._tenant_api_key(aid, prov, call_purpose)
        except llm_client.LLMConfigError as exc:
            exc.provider = pname  # type: ignore[attr-defined]
            raise
        env_keys[prov.api_key_env] = key
        base = prov.resolved_base_url()
        if prov.name == "twin" and base:
            twin_base_url = base
        host = guards.hostname_from_url(base)
        if host and host not in hosts:
            hosts.append(host)

    return ResolvedSandboxKeys(
        env_keys=env_keys,
        allowed_hosts=tuple(hosts),
        twin_base_url=twin_base_url,
    )


def _normalize_provider_keys(provider_keys: Mapping[str, str] | None) -> dict[str, str]:
    out = {env_name: "" for env_name in PROVIDER_KEY_ENV_VARS}
    if not provider_keys:
        return out
    known_envs = set(PROVIDER_KEY_ENV_VARS)
    for k, raw in provider_keys.items():
        key_name = str(k or "").strip()
        if key_name in guards.PROVIDER_KEY_ENVS:
            env_name = guards.PROVIDER_KEY_ENVS[key_name]
        elif key_name in known_envs:
            env_name = key_name
        else:
            raise ValueError(f"unknown provider key name: {k!r}")
        out[env_name] = str(raw or "").strip()
    return out


def _build_env(
    *,
    sandbox_db: Path,
    source_db: Path,
    service_dir: Path = SERVICE_DIR,
    provider_keys: Mapping[str, str] | None = None,
    allowed_hosts: Iterable[str] | None = None,
    twin_base_url: str = "",
    extra_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Explicit child environment: base OS names, DB URLs, source path, all
    provider key names (blank when unset), and non-secret engine flags only."""
    tmp_dir = sandbox_db.parent / ".tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "TMPDIR": str(tmp_dir),
        "PYTHONUTF8": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(service_dir.resolve()),
        "DATABASE_URL": f"sqlite+aiosqlite:///{sandbox_db}",
        "CHATTERLY_DB_URL": f"sqlite:///{sandbox_db}",
        "FAN_SANDBOX_SOURCE_DB": str(source_db),
        "TWIN_LLM_BASE_URL": str(twin_base_url or "").strip(),
    }
    for k in ("LANG", "LC_ALL"):
        value = os.environ.get(k)
        if value:
            env[k] = value

    env.update(_normalize_provider_keys(provider_keys))

    if allowed_hosts is not None:
        cleaned_hosts = [str(h).strip().lower().rstrip(".") for h in allowed_hosts if str(h).strip()]
        if cleaned_hosts:
            env["FAN_SANDBOX_ALLOWED_HOSTS"] = ",".join(cleaned_hosts)

    for flag in ENGINE_FLAG_ENV_VARS:
        value = os.environ.get(flag)
        if value is not None and value != "":
            env[flag] = value

    if extra_env:
        for k, value in extra_env.items():
            key_s = str(k)
            if not key_s.startswith("TEST_4T_"):
                raise ValueError(f"extra_env only accepts TEST_4T_* keys, got {key_s!r}")
            env[key_s] = str(value)
    return env


def lock_path(sandboxes_dir: Path, account_id: str) -> Path:
    return sandboxes_dir / f"{_validate_account_id(account_id)}.lock"


def _try_lock(path: Path) -> int | None:
    fd = os.open(str(path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise
    return fd


# Both locks are released by closing the descriptor, never with LOCK_UN: the worker
# holds a copy of it, and LOCK_UN would free the lock while the worker still runs.
@contextlib.contextmanager
def account_lock(sandboxes_dir: Path, account_id: str) -> Iterator[int]:
    path = lock_path(sandboxes_dir, account_id)
    sandboxes_dir.mkdir(parents=True, exist_ok=True)
    fd = _try_lock(path)
    if fd is None:
        raise SandboxBusyError(f"sandbox for account {account_id!r} is busy")
    try:
        yield fd
    finally:
        os.close(fd)


@contextlib.asynccontextmanager
async def worker_slot(
    sandboxes_dir: Path, *, wait_s: float = 20.0, poll_s: float = 0.2
) -> AsyncIterator[int]:
    give_up_at = time.monotonic() + wait_s
    while True:
        for n in range(1, WORKER_SLOTS + 1):
            fd = _try_lock(sandboxes_dir / f".slot-{n}.lock")
            if fd is not None:
                break
        if fd is not None:
            break
        if time.monotonic() >= give_up_at:
            raise SandboxSlotsBusyError(f"no free worker slot within {wait_s}s")
        await asyncio.sleep(poll_s)
    try:
        yield fd
    finally:
        os.close(fd)


_TRACEBACK_FRAME = re.compile(r'\s+(File "[^"]+", line \d+(?:, in \S+)?)')
_EXCEPTION_TYPE = re.compile(r"[A-Za-z_][\w.]*")


def _safe_stderr(stderr: str) -> str:
    """Exception messages and source lines can quote the chat (SQL parameters, prompts), and
    the relay logs this text. Only our own refusals, frames and exception types are kept."""
    kept: list[str] = []
    in_traceback = False
    for line in stderr.splitlines():
        if line.startswith("fan_sandbox.worker: "):
            kept.append(line)
        elif line == "Traceback (most recent call last):":
            in_traceback = True
        elif in_traceback and (frame := _TRACEBACK_FRAME.match(line)):
            kept.append(frame[1])
        elif in_traceback and line and not line[0].isspace():
            kept.extend(_EXCEPTION_TYPE.findall(line)[:1])
            in_traceback = False
    return "\n".join(kept)


def _parse_output(
    returncode: int, stdout: str, stderr: str, *,
    secrets: Iterable[str], started_mono: float, wall_ms: float,
) -> dict[str, Any]:
    def _failed(what: str) -> SandboxWorkerError:
        detail = guards.scrub_text(_safe_stderr(stderr), extra_secrets=secrets)[-1500:]
        return SandboxWorkerError(
            f"worker exited {returncode}: {what} ({len(stdout)} chars of stdout): {detail}")

    if returncode != 0:
        raise _failed("no result")

    lines = [ln for ln in stdout.splitlines() if ln.strip()]
    if not lines:
        raise _failed("empty stdout")
    scrubbed_last = guards.scrub_text(lines[-1], extra_secrets=secrets)
    try:
        result = json.loads(scrubbed_last)
    except ValueError:
        raise _failed("non-JSON stdout") from None
    if not isinstance(result, dict):
        raise SandboxWorkerError("worker result is not an object")

    metrics = result.setdefault("metrics", {})
    if isinstance(metrics, dict):
        ready_mono = metrics.pop("ready_mono", None)
        if isinstance(ready_mono, (int, float)) and ready_mono >= started_mono:
            metrics["startup_ms"] = (ready_mono - started_mono) * 1000.0
        else:
            metrics["startup_ms"] = wall_ms
        metrics["wall_ms"] = wall_ms
    return result


def _kill_group(pid: int) -> None:
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)


def _remove_worker_leftovers(sandboxes_dir: Path, account_id: str, pid: int) -> None:
    for path in sandboxes_dir.glob(f".{account_id}.{pid}.*.tmp.db*"):
        path.unlink(missing_ok=True)
    shutil.rmtree(sandboxes_dir / f".sandbox_empty_{pid}", ignore_errors=True)


async def run_worker(
    account_id: str,
    action: dict[str, Any],
    *,
    source_db: Path,
    sandboxes_dir: Path,
    lock_fds: tuple[int, ...],
    service_dir: Path = SERVICE_DIR,
    module: str = "fan_sandbox.worker",
    provider_keys: Mapping[str, str] | None = None,
    allowed_hosts: Iterable[str] | None = None,
    twin_base_url: str = "",
    extra_env: dict[str, str] | None = None,
    timeout_s: float = WORKER_TIMEOUT_S,
) -> dict[str, Any]:
    """Run one action without blocking the event loop. The caller holds the account
    lock and a slot; the child inherits both, so they outlive a dead relay."""
    aid = _validate_account_id(account_id)
    sb_dir = sandboxes_dir.resolve()
    env = _build_env(
        sandbox_db=sb_dir / f"{aid}.db",
        source_db=source_db.resolve(),
        service_dir=service_dir,
        provider_keys=provider_keys,
        allowed_hosts=allowed_hosts,
        twin_base_url=twin_base_url,
        extra_env=extra_env,
    )
    secrets = guards.collect_secret_values(env)
    started_mono = time.monotonic()
    spawn = asyncio.ensure_future(asyncio.create_subprocess_exec(
        sys.executable, "-m", module,
        cwd=str(service_dir), env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        pass_fds=lock_fds, start_new_session=True,
    ))
    try:
        proc = await asyncio.shield(spawn)
    except asyncio.CancelledError:
        proc = await spawn
        _kill_group(proc.pid)
        await proc.wait()
        raise
    try:
        payload = json.dumps({**action, "account_id": aid}).encode()
        stdout, stderr = await asyncio.wait_for(proc.communicate(payload), timeout_s)
    except BaseException as exc:
        _kill_group(proc.pid)
        await asyncio.shield(proc.wait())
        _remove_worker_leftovers(sb_dir, aid, proc.pid)
        if isinstance(exc, TimeoutError):
            raise SandboxTimeoutError(f"worker timed out after {timeout_s}s") from None
        raise
    wall_ms = (time.monotonic() - started_mono) * 1000.0
    if proc.returncode != 0:
        _remove_worker_leftovers(sb_dir, aid, proc.pid)
    return _parse_output(
        proc.returncode, stdout.decode("utf-8", "replace"), stderr.decode("utf-8", "replace"),
        secrets=secrets, started_mono=started_mono, wall_ms=wall_ms,
    )


def run_action(
    account_id: str,
    action: dict[str, Any],
    *,
    source_db: Path,
    sandboxes_dir: Path,
    **worker_options: Any,
) -> dict[str, Any]:
    """`run_worker` under the account lock, for callers without an event loop."""
    with account_lock(sandboxes_dir, account_id) as lock_fd:
        return asyncio.run(run_worker(
            account_id, action, source_db=source_db, sandboxes_dir=sandboxes_dir,
            lock_fds=(lock_fd,), **worker_options,
        ))
