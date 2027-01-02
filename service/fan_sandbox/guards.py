"""Three-layer leak guards, secret-store isolation, and output scrubbing for fan_sandbox workers.

Zero service imports at module load time so `install()` runs right after
`validate_env()` and before the first service import (`db.engine`, etc.).
"""
from __future__ import annotations

import _sqlite3
import fcntl
import json
import logging
import os
import socket
import sqlite3
import sys
import tempfile
import threading
import urllib.parse
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import clock


class SandboxLeak(RuntimeError):
    """Raised when code inside a sandbox worker tries to touch the platform,
    the source DB for writing, forbidden disk paths, forbidden hosts, or subprocesses."""


PROVIDER_HOSTS: dict[str, str] = {
    "grok": "api.x.ai",
    "deepseek": "api.deepseek.com",
    "deepinfra": "api.deepinfra.com",
    "zai": "api.z.ai",
    "typesafe": "api.typesafe.ai",
}

PROVIDER_KEY_ENVS: dict[str, str] = {
    "grok": "GROK_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "deepinfra": "DEEPINFRA_API_KEY",
    "zai": "ZAI_API_KEY",
    "typesafe": "TYPESAFE_API_KEY",
    "twin": "TWIN_LLM_API_KEY",
}

EXTRA_SECRET_ENVS: tuple[str, ...] = (
    "HELP_ASSISTANT_DEEPSEEK_KEY",
)

ALL_PROVIDER_KEY_ENVS: tuple[str, ...] = (
    *PROVIDER_KEY_ENVS.values(),
    *EXTRA_SECRET_ENVS,
)

_SECRET_ENV_SUFFIXES = ("_API_KEY", "_SECRET", "_TOKEN", "_PASSWORD")

_REAL_GETADDRINFO = socket.getaddrinfo
_REAL_GETHOSTBYNAME = socket.gethostbyname
_REAL_GETHOSTBYNAME_EX = socket.gethostbyname_ex
_REAL_SQLITE_CONNECT = sqlite3.connect
_REAL_SQLITE_CONNECTION = sqlite3.Connection
_REAL_STDERR = sys.stderr

_LOCK = threading.Lock()
_TLS = threading.local()
_AUDIT_HOOK_INSTALLED = False
_STDERR_WRAPPED = False


@dataclass
class GuardState:
    sandbox_real: Path
    source_real: Path
    sandboxes_real: Path
    temp_real: Path
    service_real: Path
    repo_real: Path
    account_id: str
    empty_root: Path
    leak_log_path: Path
    allowed_hosts: frozenset[str]
    allowed_ips: set[str] = field(default_factory=set)
    secret_values: tuple[str, ...] = ()
    forbidden_read_files: frozenset[Path] = field(default_factory=frozenset)
    forbidden_read_dirs: frozenset[Path] = field(default_factory=frozenset)
    leaks: list[dict[str, Any]] = field(default_factory=list)
    key_errors: list[dict[str, str]] = field(default_factory=list)
    guard_errors: list[dict[str, str]] = field(default_factory=list)


_ACTIVE_STATE: GuardState | None = None
_EARLY_SECRETS: tuple[str, ...] = ()


def _norm_host(raw: Any) -> str:
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", "replace")
    else:
        text = str(raw or "")
    return text.strip().lower().rstrip(".")


def hostname_from_url(url: str) -> str:
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parsed = urllib.parse.urlsplit(raw)
        if parsed.scheme in ("http", "https", "ws", "wss") and parsed.hostname:
            return parsed.hostname.strip().lower().rstrip(".")
    except Exception:
        pass
    return ""


def collect_secret_values(env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    src = os.environ if env is None else env
    found: set[str] = set()
    known = set(ALL_PROVIDER_KEY_ENVS)
    for k, raw in src.items():
        if k in known or any(k.endswith(suf) for suf in _SECRET_ENV_SUFFIXES):
            cleaned = str(raw or "").strip()
            if len(cleaned) >= 4:
                found.add(cleaned)
    return tuple(sorted(found, key=len, reverse=True))


def scrub_text(text: str, *, extra_secrets: Iterable[str] = ()) -> str:
    if not text:
        return text
    state = _ACTIVE_STATE
    secrets: list[str] = []
    if state is not None and state.secret_values:
        secrets.extend(state.secret_values)
    elif _EARLY_SECRETS:
        secrets.extend(_EARLY_SECRETS)
    for item in extra_secrets:
        cleaned = str(item or "").strip()
        if len(cleaned) >= 4:
            secrets.append(cleaned)
    if not secrets:
        return text
    out = text
    for secret in sorted(set(secrets), key=len, reverse=True):
        if secret in out:
            out = out.replace(secret, "[REDACTED]")
    return out


def _rebind_stderr_handlers(wrapped: Any) -> None:
    """Rebind any logging.StreamHandler that captured the raw stderr before
    `guards.install()` ran so every log line and traceback is scrubbed."""
    loggers: list[Any] = [logging.getLogger()]
    loggers.extend(
        lg for lg in logging.Logger.manager.loggerDict.values()
        if isinstance(lg, logging.Logger)
    )
    for lg in loggers:
        for handler in getattr(lg, "handlers", ()):
            if isinstance(handler, logging.StreamHandler) and getattr(handler, "stream", None) is _REAL_STDERR:
                handler.setStream(wrapped)


def install_stderr_scrubber(env: Mapping[str, str] | None = None) -> None:
    global _STDERR_WRAPPED, _EARLY_SECRETS
    _EARLY_SECRETS = collect_secret_values(env)
    if not _STDERR_WRAPPED:
        sys.stderr = _ScrubbingStream(_REAL_STDERR)  # type: ignore[assignment]
        _STDERR_WRAPPED = True
    _rebind_stderr_handlers(sys.stderr)


class _ScrubbingStream:
    def __init__(self, underlying: Any) -> None:
        self._underlying = underlying

    def write(self, data: str) -> int:
        if isinstance(data, str):
            return self._underlying.write(scrub_text(data))
        return self._underlying.write(data)

    def writelines(self, lines: Iterable[str]) -> None:
        self._underlying.writelines(
            scrub_text(ln) if isinstance(ln, str) else ln for ln in lines
        )

    def __getattr__(self, name: str) -> Any:
        return getattr(self._underlying, name)


def _known_provider_hosts(env: Mapping[str, str]) -> set[str]:
    hosts = set(PROVIDER_HOSTS.values())
    twin_host = hostname_from_url(env.get("TWIN_LLM_BASE_URL", ""))
    if twin_host:
        hosts.add(twin_host)
    return hosts


def compute_allowed_hosts(env: Mapping[str, str] | None = None) -> frozenset[str]:
    src = os.environ if env is None else env
    known = _known_provider_hosts(src)

    raw_env_hosts = (src.get("FAN_SANDBOX_ALLOWED_HOSTS") or "").strip()
    if raw_env_hosts:
        req = {_norm_host(h) for h in raw_env_hosts.split(",") if _norm_host(h)}
        return frozenset(req & known)

    hosts: set[str] = set()
    for prov_name, env_name in PROVIDER_KEY_ENVS.items():
        if (src.get(env_name) or "").strip():
            if prov_name == "twin":
                th = hostname_from_url(src.get("TWIN_LLM_BASE_URL", ""))
                if th:
                    hosts.add(th)
            else:
                hosts.add(PROVIDER_HOSTS[prov_name])
    return frozenset(hosts)


def allowed_hosts() -> frozenset[str]:
    state = _ACTIVE_STATE
    return state.allowed_hosts if state is not None else frozenset()


def get_leaks() -> list[dict[str, Any]]:
    state = _ACTIVE_STATE
    if state is None:
        return []
    with _LOCK:
        return [dict(item) for item in state.leaks]


def get_key_errors() -> list[dict[str, str]]:
    state = _ACTIVE_STATE
    if state is None:
        return []
    with _LOCK:
        return [dict(item) for item in state.key_errors]


def get_guard_errors() -> list[dict[str, str]]:
    state = _ACTIVE_STATE
    if state is None:
        return []
    with _LOCK:
        return [dict(item) for item in state.guard_errors]


def _safe_path_label(raw_path: str) -> str:
    return scrub_text(str(raw_path))[:240]


def record_leak(kind: str, target: str, detail: str = "") -> dict[str, Any]:
    state = _ACTIVE_STATE
    entry = {
        "at": clock.real_utcnow().isoformat(timespec="milliseconds") + "Z",
        "sandbox_at": clock.utcnow().isoformat(timespec="milliseconds") + "Z",
        "kind": str(kind),
        "target": scrub_text(str(target))[:240],
        "detail": scrub_text(str(detail))[:300],
    }
    if state is None:
        return entry
    line = json.dumps(entry, ensure_ascii=False) + "\n"
    with _LOCK:
        state.leaks.append(entry)
        prev_flag = getattr(_TLS, "in_leak_write", False)
        _TLS.in_leak_write = True
        try:
            with open(state.leak_log_path, "a", encoding="utf-8") as fh:
                fh.write(line)
                fh.flush()
        except OSError as exc:
            err_entry = {"where": "leak_log", "type": type(exc).__name__}
            if err_entry not in state.guard_errors:
                state.guard_errors.append(err_entry)
        finally:
            _TLS.in_leak_write = prev_flag
    return entry


def _trip(kind: str, target: str, detail: str = "") -> Any:
    record_leak(kind, target, detail)
    raise SandboxLeak(f"fan_sandbox leak blocked [{kind}] {scrub_text(str(target))}: {scrub_text(detail)}")


_WATCHED_AUDIT_EVENTS = frozenset(
    {
        "sqlite3.connect",
        "open",
        "os.remove",
        "os.rmdir",
        "os.truncate",
        "os.mkdir",
        "os.rename",
        "os.link",
        "os.symlink",
        "os.chmod",
        "os.chown",
        "os.utime",
        "subprocess.Popen",
        "os.system",
        "os.posix_spawn",
        "os.exec",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.connect",
        "socket.sendto",
        "socket.sendmsg",
    }
)


def _is_under(path_str: str, root: Path) -> bool:
    root_s = str(root)
    return path_str == root_s or path_str.startswith(root_s + os.sep)


def _is_forbidden_secret_real(state: GuardState, real_s: str) -> bool:
    parent, name = os.path.split(real_s)
    if name.startswith(".env") and parent in (str(state.service_real), str(state.repo_real)):
        return True
    for fp in state.forbidden_read_files:
        if real_s == str(fp):
            return True
    for dp in state.forbidden_read_dirs:
        if _is_under(real_s, dp):
            return True
    return False


def _write_real_ok(state: GuardState, real_s: str) -> bool:
    if not real_s:
        return False
    if real_s == "/dev/null":
        return True
    src_s = str(state.source_real)
    if real_s == src_s or real_s.startswith(src_s + "-"):
        return False
    if _is_forbidden_secret_real(state, real_s):
        return False
    if _is_under(real_s, state.sandboxes_real):
        return True
    if _is_under(real_s, state.temp_real):
        return True
    return False


def _resolve_fd_path(fd: int) -> str | None:
    if fd < 0:
        return None
    proc_fd = f"/proc/self/fd/{fd}"
    try:
        return os.readlink(proc_fd)
    except OSError:
        pass
    if hasattr(fcntl, "F_GETPATH"):
        try:
            raw = fcntl.fcntl(fd, fcntl.F_GETPATH, b"\x00" * 1024)
            return raw.split(b"\x00", 1)[0].decode("utf-8", "surrogateescape")
        except OSError:
            return None
    return None


def _resolve_audit_path(target: Any, dir_fd: Any = None) -> str:
    if isinstance(target, int):
        fd_path = _resolve_fd_path(target)
        return os.path.realpath(fd_path) if fd_path else ""
    if not isinstance(target, (str, bytes)):
        return ""
    raw_p = os.fsdecode(target)
    if isinstance(dir_fd, int) and dir_fd >= 0 and not os.path.isabs(raw_p):
        base = _resolve_fd_path(dir_fd)
        if not base:
            return ""
        return os.path.realpath(os.path.join(base, raw_p))
    return os.path.realpath(raw_p)


def _is_sandbox_sqlite_file(state: GuardState, resolved_s: str) -> bool:
    if resolved_s == str(state.sandbox_real):
        return True
    p = Path(resolved_s)
    if (
        p.parent == state.sandboxes_real
        and p.name.startswith(f".{state.account_id}.")
        and p.name.endswith(".tmp.db")
    ):
        return True
    return False


def _sqlite_connect_ok(state: GuardState, raw_db: str) -> bool:
    if not raw_db:
        return False
    if raw_db.startswith("file:"):
        parts = urllib.parse.urlsplit(raw_db)
        if parts.scheme != "file":
            return False
        decoded_path = urllib.parse.unquote(parts.path)
        if not decoded_path:
            return False
        resolved_s = os.path.realpath(decoded_path)
        if _is_sandbox_sqlite_file(state, resolved_s):
            return True
        if resolved_s == str(state.source_real):
            qs = urllib.parse.parse_qs(parts.query, keep_blank_values=True)
            return qs.get("mode") == ["ro"]
        return False
    resolved_s = os.path.realpath(raw_db)
    return _is_sandbox_sqlite_file(state, resolved_s)


def _check_attach_error(exc: sqlite3.OperationalError, sql: Any) -> None:
    if "too many attached databases" in str(exc).lower():
        _trip("audit_sqlite_attach", _safe_path_label(str(sql or "")), "SQLITE_LIMIT_ATTACHED blocked")


class _GuardedSQLiteCursor(sqlite3.Cursor):
    def execute(self, sql: str, *args: Any) -> Any:
        try:
            return super().execute(sql, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql)
            raise

    def executemany(self, sql: str, *args: Any) -> Any:
        try:
            return super().executemany(sql, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql)
            raise

    def executescript(self, sql_script: str, *args: Any) -> Any:
        try:
            return super().executescript(sql_script, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql_script)
            raise


class _GuardedSQLiteConnection(_REAL_SQLITE_CONNECTION):
    """Sets `SQLITE_LIMIT_ATTACHED = 0` in C right after Connection.__init__
    (blocks both ATTACH DATABASE and VACUUM INTO with zero per-statement overhead;
    CPython's `sqlite3.connect/handle` audit hook runs before `self->initialized=1`)."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        _REAL_SQLITE_CONNECTION.setlimit(self, sqlite3.SQLITE_LIMIT_ATTACHED, 0)

    def setlimit(self, category: int, limit: int) -> int:
        if category == sqlite3.SQLITE_LIMIT_ATTACHED and limit not in (0, -1):
            _trip("audit_sqlite", "Connection.setlimit", "raising SQLITE_LIMIT_ATTACHED is forbidden")
        return super().setlimit(category, limit)

    def cursor(self, factory: Any = None) -> Any:
        return super().cursor(_GuardedSQLiteCursor if factory is None else factory)

    def execute(self, sql: str, *args: Any) -> Any:
        try:
            return super().execute(sql, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql)
            raise

    def executemany(self, sql: str, *args: Any) -> Any:
        try:
            return super().executemany(sql, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql)
            raise

    def executescript(self, sql_script: str, *args: Any) -> Any:
        try:
            return super().executescript(sql_script, *args)
        except sqlite3.OperationalError as exc:
            _check_attach_error(exc, sql_script)
            raise


def _guarded_sqlite_connect(*args: Any, **kwargs: Any) -> Any:
    if kwargs.get("factory") is None:
        kwargs["factory"] = _GuardedSQLiteConnection
        return _REAL_SQLITE_CONNECT(*args, **kwargs)
    conn = _REAL_SQLITE_CONNECT(*args, **kwargs)
    _REAL_SQLITE_CONNECTION.setlimit(conn, sqlite3.SQLITE_LIMIT_ATTACHED, 0)
    return conn


def _audit_hook(event: str, args: tuple[Any, ...]) -> None:
    if event not in _WATCHED_AUDIT_EVENTS:
        return
    state = _ACTIVE_STATE
    if state is None or getattr(_TLS, "in_leak_write", False):
        return

    if event == "sqlite3.connect":
        raw_db = os.fsdecode(args[0]) if isinstance(args[0], (str, bytes)) else str(args[0])
        if not _sqlite_connect_ok(state, raw_db):
            _trip("audit_sqlite", _safe_path_label(raw_db), "sqlite3.connect outside sandbox or writable source")
        return

    if event == "open":
        path_arg, mode, flags = args
        if not isinstance(path_arg, (str, bytes)):
            return
        raw_path = os.fsdecode(path_arg)
        in_sec_imp = getattr(_TLS, "in_secrets_store_import", False)
        in_auth_imp = getattr(_TLS, "in_ephemeral_auth_import", False)
        real_s = os.path.realpath(raw_path)
        is_auth_secret_file = real_s in (
            str(state.service_real / ".session_secret"),
            str(state.service_real / ".chatter_secret"),
        )
        if _is_forbidden_secret_real(state, real_s):
            if in_sec_imp or (in_auth_imp and is_auth_secret_file):
                raise PermissionError("sandbox blocked import-time disk secret access")
            _trip("audit_secret_read", _safe_path_label(raw_path), "reading secret file is forbidden")
        writes = (
            any(c in mode for c in "wax+")
            if isinstance(mode, str)
            else bool((flags or 0) & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
        )
        if writes and not _write_real_ok(state, real_s):
            if in_sec_imp or (in_auth_imp and is_auth_secret_file):
                raise PermissionError("sandbox blocked import-time disk secret write")
            _trip("audit_file_write", _safe_path_label(raw_path), "file write outside sandboxes/tmp")
        return

    if event in ("os.remove", "os.rmdir"):
        real_s = _resolve_audit_path(args[0], args[1] if len(args) > 1 else None)
        if not _write_real_ok(state, real_s):
            _trip("audit_file_write", _safe_path_label(real_s or str(args[0])), f"{event} outside sandboxes/tmp")
        return

    if event == "os.mkdir":
        real_s = _resolve_audit_path(args[0], args[2] if len(args) > 2 else None)
        if not _write_real_ok(state, real_s):
            _trip("audit_file_write", _safe_path_label(real_s or str(args[0])), "os.mkdir outside sandboxes/tmp")
        return

    if event in ("os.truncate", "os.chmod", "os.chown", "os.utime"):
        dir_fd = None if event == "os.truncate" else args[-1]
        real_s = _resolve_audit_path(args[0], dir_fd)
        if not _write_real_ok(state, real_s):
            _trip("audit_file_write", _safe_path_label(real_s or str(args[0])), f"{event} outside sandboxes/tmp")
        return

    if event in ("os.rename", "os.link"):
        src_real = _resolve_audit_path(args[0], args[2] if len(args) > 2 else None)
        dst_real = _resolve_audit_path(args[1], args[3] if len(args) > 3 else None)
        if not _write_real_ok(state, src_real):
            _trip("audit_file_write", _safe_path_label(src_real or str(args[0])), f"{event} src outside sandboxes/tmp")
        if not _write_real_ok(state, dst_real):
            _trip("audit_file_write", _safe_path_label(dst_real or str(args[1])), f"{event} dst outside sandboxes/tmp")
        return

    if event == "os.symlink":
        dst_real = _resolve_audit_path(args[1], args[2] if len(args) > 2 else None)
        if not _write_real_ok(state, dst_real):
            _trip("audit_file_write", _safe_path_label(dst_real or str(args[1])), "os.symlink dst outside sandboxes/tmp")
        if isinstance(args[0], (str, bytes)):
            raw_src = os.fsdecode(args[0])
            if os.path.isabs(raw_src):
                src_real = os.path.realpath(raw_src)
            else:
                src_real = os.path.realpath(os.path.join(os.path.dirname(dst_real), raw_src))
            if not _write_real_ok(state, src_real):
                _trip("audit_file_write", _safe_path_label(src_real or raw_src), "os.symlink target outside sandboxes/tmp")
        return

    if event in ("subprocess.Popen", "os.system", "os.posix_spawn", "os.exec"):
        _trip("audit_subprocess", event, f"{event} is forbidden")
        return

    if event in ("socket.getaddrinfo", "socket.gethostbyname"):
        name = _norm_host(args[0])
        if name not in state.allowed_hosts and name not in state.allowed_ips:
            _trip("network_dns", name or "<empty>", f"{event} blocked")
        return

    if event in ("socket.connect", "socket.sendto", "socket.sendmsg"):
        address = args[1]
        if isinstance(address, tuple) and len(address) >= 1:
            peer = str(address[0])
            if peer not in state.allowed_ips and _norm_host(peer) not in state.allowed_hosts:
                _trip("network_socket", peer, f"{event} to non-allowed IP")
        elif isinstance(address, (str, bytes)):
            sock_path = os.path.realpath(os.fsdecode(address))
            if not _write_real_ok(state, sock_path):
                _trip("network_socket", _safe_path_label(sock_path), f"unix {event} outside sandboxes/tmp")
        return


def _noop_load_dotenv(*_args: Any, **_kwargs: Any) -> bool:
    return False


def _noop_dotenv_values(*_args: Any, **_kwargs: Any) -> dict[str, str]:
    return {}


def _blocked_process_spawn(*_args: Any, **_kwargs: Any) -> Any:
    _trip("audit_subprocess", "multiprocessing", "multiprocessing spawn is forbidden")


def _install_network_guard() -> None:
    # The audit hook makes the allow/deny decision (CPython fires socket.getaddrinfo
    # and socket.gethostbyname — including for gethostbyname_ex — before libc resolves);
    # these wrappers only record the resolved IPs of allowed hosts into state.allowed_ips.
    def _recording_getaddrinfo(host: Any, *args: Any, **kwargs: Any) -> Any:
        out = _REAL_GETADDRINFO(host, *args, **kwargs)
        state = _ACTIVE_STATE
        if state is not None:
            with _LOCK:
                for row in out:
                    if row and len(row) >= 5 and isinstance(row[4], tuple) and row[4]:
                        state.allowed_ips.add(str(row[4][0]))
        return out

    def _recording_gethostbyname(hostname: str) -> str:
        ip = _REAL_GETHOSTBYNAME(hostname)
        state = _ACTIVE_STATE
        if state is not None and ip:
            with _LOCK:
                state.allowed_ips.add(str(ip))
        return ip

    def _recording_gethostbyname_ex(hostname: str) -> tuple[str, list[str], list[str]]:
        res = _REAL_GETHOSTBYNAME_EX(hostname)
        state = _ACTIVE_STATE
        if state is not None and len(res) >= 3:
            with _LOCK:
                for ip in res[2]:
                    state.allowed_ips.add(str(ip))
        return res

    socket.getaddrinfo = _recording_getaddrinfo  # type: ignore[assignment]
    socket.gethostbyname = _recording_gethostbyname  # type: ignore[assignment]
    socket.gethostbyname_ex = _recording_gethostbyname_ex  # type: ignore[assignment]

    # libcurl resolves DNS and connects in C, outside Python's audit hook.
    # Block at the C choke points AND keep the high-level request/ws_connect guards
    # so leak entries carry the destination hostname.
    from curl_cffi import aio as curl_aio
    from curl_cffi import curl as curl_core
    from curl_cffi import requests as curl_requests

    def _refuse_curl_perform(self: Any, *_a: Any, **_kw: Any) -> Any:
        _trip("network_curl_cffi", "Curl.perform", "curl_cffi Curl.perform blocked")

    def _refuse_async_curl_add_handle(self: Any, *_a: Any, **_kw: Any) -> Any:
        _trip("network_curl_cffi", "AsyncCurl.add_handle", "curl_cffi AsyncCurl.add_handle blocked")

    def _refuse_curl_request(self: Any, method: Any = "", url: Any = "", *_a: Any, **_kw: Any) -> Any:
        host = hostname_from_url(str(url)) or str(method or "curl_cffi")
        _trip("network_curl_cffi", host, "curl_cffi request blocked")

    def _refuse_curl_ws(self: Any, url: Any = "", *_a: Any, **_kw: Any) -> Any:
        host = hostname_from_url(str(url)) or "ws_connect"
        _trip("network_curl_cffi", host, "curl_cffi ws_connect blocked")

    curl_core.Curl.perform = _refuse_curl_perform  # type: ignore[assignment]
    curl_aio.AsyncCurl.add_handle = _refuse_async_curl_add_handle  # type: ignore[assignment]
    curl_requests.Session.request = _refuse_curl_request  # type: ignore[assignment]
    curl_requests.AsyncSession.request = _refuse_curl_request  # type: ignore[assignment]
    curl_requests.Session.ws_connect = _refuse_curl_ws  # type: ignore[assignment]
    curl_requests.AsyncSession.ws_connect = _refuse_curl_ws  # type: ignore[assignment]


def _install_secret_store_isolation(state: GuardState) -> None:
    import accounts
    import proxies

    sess_dir = state.empty_root / "sessions"
    accounts.SESSIONS_DIR = sess_dir
    accounts.ACCOUNTS_DIR = sess_dir / "accounts"
    accounts.ACTIVE_FILE = sess_dir / "active.json"
    accounts.MIGRATED_MARKER = sess_dir / ".migrated"
    accounts._META_CACHE.clear()
    accounts._IDS_CACHE = None

    proxies.REGISTRY_PATH = state.empty_root / "proxies.json"

    # secrets_store runs _adopt_legacy_file() at import time; block disk reads/writes
    # during import without logging a spurious startup leak if a legacy file exists.
    prev_imp = getattr(_TLS, "in_secrets_store_import", False)
    _TLS.in_secrets_store_import = True
    try:
        import secrets_store
    finally:
        _TLS.in_secrets_store_import = prev_imp

    sec_dir = state.empty_root / "secrets"
    secrets_store._DIR = sec_dir
    secrets_store._PATH = sec_dir / "secrets.json"
    secrets_store._LEGACY_PATH = state.empty_root / "legacy_secrets.json"
    secrets_store._CACHE = None

    import llm_providers

    llm_providers._ENV_FILE = state.empty_root / ".env.disabled"
    llm_providers.load_dotenv = _noop_load_dotenv  # type: ignore[assignment]
    llm_providers.dotenv_values = _noop_dotenv_values  # type: ignore[assignment]


def _install_named_route_guards(state: GuardState) -> None:
    import client_pool
    import fansly_backend
    import of_client
    import of_ws

    client_pool._POOL.clear()

    def _forbid_pool(account_id: str) -> Any:
        _trip("named_route", "client_pool.get", f"account_id={account_id!r}")

    def _forbid_from_account(cls: Any, account_id: str, *a: Any, **kw: Any) -> Any:
        _trip("named_route", "OFClient.from_account", f"account_id={account_id!r}")

    def _forbid_from_session_file(cls: Any, path: Any, *a: Any, **kw: Any) -> Any:
        _trip("named_route", "OFClient.from_session_file", _safe_path_label(str(path)))

    def _forbid_from_latest_session(cls: Any, *a: Any, **kw: Any) -> Any:
        _trip("named_route", "OFClient.from_latest_session", "latest session requested")

    def _forbid_of_init(self: Any, *a: Any, **kw: Any) -> None:
        _trip("named_route", "OFClient.__init__", "direct OFClient instantiation")

    async def _forbid_emit_typing(account_id: str, fan_id: int) -> bool:
        _trip("named_route", "of_ws.emit_typing", f"account_id={account_id!r} fan_id={fan_id}")
        return False

    def _forbid_ws_from_latest(cls: Any, *a: Any, **kw: Any) -> Any:
        _trip("named_route", "OFWebSocket.from_latest_session", "latest session WS requested")

    def _forbid_ws_init(self: Any, *a: Any, **kw: Any) -> None:
        _trip("named_route", "OFWebSocket.__init__", "direct OFWebSocket instantiation")

    async def _forbid_ws_send_typing(self: Any, fan_id: int) -> bool:
        _trip("named_route", "OFWebSocket.send_typing", f"fan_id={fan_id}")
        return False

    def _forbid_fansly(account_id: str) -> Any:
        _trip("named_route", "fansly_backend.get_client", f"account_id={account_id!r}")

    client_pool.get = _forbid_pool  # type: ignore[assignment]
    of_client.SESSIONS_DIR = state.empty_root / "sessions"
    of_client.OFClient.from_account = classmethod(_forbid_from_account)  # type: ignore[assignment]
    of_client.OFClient.from_session_file = classmethod(_forbid_from_session_file)  # type: ignore[assignment]
    of_client.OFClient.from_latest_session = classmethod(_forbid_from_latest_session)  # type: ignore[assignment]
    of_client.OFClient.__init__ = _forbid_of_init  # type: ignore[assignment]

    of_ws._LIVE_PUMPS.clear()
    of_ws.emit_typing = _forbid_emit_typing  # type: ignore[assignment]
    of_ws.OFWebSocket.from_latest_session = classmethod(_forbid_ws_from_latest)  # type: ignore[assignment]
    of_ws.OFWebSocket.__init__ = _forbid_ws_init  # type: ignore[assignment]
    of_ws.OFWebSocket.send_typing = _forbid_ws_send_typing  # type: ignore[assignment]

    fansly_backend._pool.clear()
    fansly_backend.get_client = _forbid_fansly  # type: ignore[assignment]


def install(
    *,
    sandbox_path: Path,
    source_path: Path,
    account_id: str,
) -> GuardState:
    """Install all three guard layers and secret-store isolation BEFORE any
    service database or automation module is imported."""
    global _ACTIVE_STATE, _AUDIT_HOOK_INSTALLED

    # Stop Python's import machinery from writing __pycache__/*.pyc outside sandboxes/.
    sys.dont_write_bytecode = True

    sandbox_real = Path(os.path.realpath(sandbox_path))
    source_real = Path(os.path.realpath(source_path))
    sandboxes_real = sandbox_real.parent
    raw_tmp = (os.environ.get("TMPDIR") or "").strip() or tempfile.gettempdir()
    temp_real = Path(os.path.realpath(raw_tmp))
    service_real = Path(os.path.realpath(Path(__file__).resolve().parents[1]))
    repo_real = service_real.parent
    empty_root = sandboxes_real / f".sandbox_empty_{os.getpid()}"
    leak_log_path = sandboxes_real / f"{account_id}.leaks.jsonl"

    claude_secrets = Path(os.path.realpath(os.path.expanduser("~/.claude/secrets")))
    forbidden_files = frozenset(
        {
            service_real / "secrets.json",
            service_real / "proxies.json",
            service_real / ".session_secret",
            service_real / ".chatter_secret",
            repo_real / "credentials.json",
            repo_real / "token.json",
        }
    )
    forbidden_dirs = frozenset(
        {
            service_real / "secrets",
            service_real / "sessions",
            claude_secrets,
        }
    )

    state = GuardState(
        sandbox_real=sandbox_real,
        source_real=source_real,
        sandboxes_real=sandboxes_real,
        temp_real=temp_real,
        service_real=service_real,
        repo_real=repo_real,
        account_id=str(account_id),
        empty_root=empty_root,
        leak_log_path=leak_log_path,
        allowed_hosts=compute_allowed_hosts(),
        secret_values=collect_secret_values(),
        forbidden_read_files=forbidden_files,
        forbidden_read_dirs=forbidden_dirs,
    )
    _ACTIVE_STATE = state
    install_stderr_scrubber()

    import dotenv

    dotenv.load_dotenv = _noop_load_dotenv  # type: ignore[assignment]
    dotenv.dotenv_values = _noop_dotenv_values  # type: ignore[assignment]

    # SQLAlchemy's sync engine takes `connect` from sqlite3.dbapi2, not from sqlite3.
    for module in (sqlite3, sqlite3.dbapi2, _sqlite3):
        module.connect = _guarded_sqlite_connect  # type: ignore[attr-defined]
        module.Connection = _GuardedSQLiteConnection  # type: ignore[attr-defined]

    # multiprocessing starts its spawn and forkserver children without an audit event.
    import multiprocessing.util

    multiprocessing.util.spawnv_passfds = _blocked_process_spawn  # type: ignore[attr-defined]

    _install_network_guard()

    if not _AUDIT_HOOK_INSTALLED:
        sys.addaudithook(_audit_hook)
        _AUDIT_HOOK_INSTALLED = True

    _install_secret_store_isolation(state)
    _install_named_route_guards(state)
    return state


@contextmanager
def ephemeral_auth_import_scope() -> Iterator[None]:
    """Allow `auth` / `chatters` import-time `_load_session_secret()` to hit
    PermissionError on `service/.session_secret` / `.chatter_secret` so they
    fall back to ephemeral in-memory secrets without reading or writing disk."""
    prev = getattr(_TLS, "in_ephemeral_auth_import", False)
    _TLS.in_ephemeral_auth_import = True
    try:
        yield
    finally:
        _TLS.in_ephemeral_auth_import = prev


def _scrub_nested(obj: Any) -> Any:
    if isinstance(obj, str):
        return scrub_text(obj)
    if isinstance(obj, dict):
        return {k: _scrub_nested(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_scrub_nested(item) for item in obj]
    return obj


def guard_post_imports() -> None:
    """Guard modules loaded after db.engine / plugin discovery:
    - vault_meaning.maybe_refresh_bg becomes a no-op (index reads still allowed)
    - push_to_sheets._ENV_FILE / auth._ENV_FILE / auth._SECRET_FILE / chatters._SECRET_FILE point at nothing
    - llm_client / llm_external surface readable 'no key' errors and scrub any
      error_text/stats persisted to sandbox DB tables."""
    state = _ACTIVE_STATE
    if state is None:
        return

    from automations import vault_meaning

    def _noop_maybe_refresh_bg(
        account_id: str,
        *,
        provider: str | None = None,
        model: str | None = None,
    ) -> bool:
        return False

    vault_meaning.maybe_refresh_bg = _noop_maybe_refresh_bg  # type: ignore[assignment]

    disabled_env = state.empty_root / ".env.disabled"
    for mod_name in ("automations.push_to_sheets", "auth"):
        mod = sys.modules.get(mod_name)
        if mod is not None and hasattr(mod, "_ENV_FILE"):
            setattr(mod, "_ENV_FILE", disabled_env)

    auth_mod = sys.modules.get("auth")
    if auth_mod is not None:
        if hasattr(auth_mod, "_SECRET_FILE"):
            auth_mod._SECRET_FILE = state.empty_root / ".session_secret"
        if hasattr(auth_mod, "dotenv_values"):
            auth_mod.dotenv_values = _noop_dotenv_values  # type: ignore[assignment]
        # employees.py lazily imports chatters; neutralize it now while fastapi is already loaded.
        if "chatters" not in sys.modules:
            with ephemeral_auth_import_scope():
                try:
                    import chatters  # noqa: F401
                except Exception:
                    pass
    chatters_mod = sys.modules.get("chatters")
    if chatters_mod is not None and hasattr(chatters_mod, "_SECRET_FILE"):
        chatters_mod._SECRET_FILE = state.empty_root / ".chatter_secret"

    import automation_executor as ax
    import llm_client
    import llm_external

    if not getattr(llm_client._finalize_call, "_fan_sandbox_wrapped", False):
        orig_finalize_call = llm_client._finalize_call

        async def _scrubbed_finalize_call(call_id: int | None, **values: Any) -> None:
            clean = {k: scrub_text(v) if isinstance(v, str) else v for k, v in values.items()}
            await orig_finalize_call(call_id, **clean)

        _scrubbed_finalize_call._fan_sandbox_wrapped = True  # type: ignore[attr-defined]
        llm_client._finalize_call = _scrubbed_finalize_call  # type: ignore[assignment]

    if not getattr(ax._finalize_run, "_fan_sandbox_wrapped", False):
        orig_finalize_run = ax._finalize_run

        async def _scrubbed_finalize_run(
            run_id: int,
            status: str,
            stats: dict | None,
            error_text: str | None,
        ) -> None:
            clean_stats = _scrub_nested(stats) if stats is not None else None
            clean_err = scrub_text(error_text) if isinstance(error_text, str) else error_text
            await orig_finalize_run(run_id, status, clean_stats, clean_err)

        _scrubbed_finalize_run._fan_sandbox_wrapped = True  # type: ignore[attr-defined]
        ax._finalize_run = _scrubbed_finalize_run  # type: ignore[assignment]

    if not getattr(llm_client._tenant_api_key, "_fan_sandbox_wrapped", False):
        orig_tenant_key = llm_client._tenant_api_key

        async def _sandbox_tenant_key(account_id: str, prov: Any, purpose: str = "") -> str:
            try:
                return await orig_tenant_key(account_id, prov, purpose)
            except llm_client.LLMProviderUnavailable as exc:
                prov_name = getattr(prov, "name", str(prov))
                env_name = getattr(prov, "api_key_env", "")
                raise llm_client.LLMProviderUnavailable(
                    f"no key for provider {prov_name!r} ({env_name} is unset in sandbox environment)"
                ) from exc

        _sandbox_tenant_key._fan_sandbox_wrapped = True  # type: ignore[attr-defined]
        llm_client._tenant_api_key = _sandbox_tenant_key  # type: ignore[assignment]

    def _record_llm_error(where: str, exc: BaseException, message: str | None = None) -> None:
        cur = _ACTIVE_STATE
        if cur is None:
            return
        entry = {
            "where": where,
            "type": type(exc).__name__,
            "message": scrub_text(str(exc) if message is None else message)[:300],
        }
        with _LOCK:
            if entry not in cur.key_errors:
                cur.key_errors.append(entry)

    if not getattr(llm_client.chat, "_fan_sandbox_wrapped", False):
        orig_chat = llm_client.chat

        async def _guarded_chat(*args: Any, **kwargs: Any) -> Any:
            try:
                return await orig_chat(*args, **kwargs)
            except (llm_client.LLMProviderUnavailable, llm_client.LLMConfigError) as exc:
                model_arg = kwargs.get("model") or (args[0] if args else "llm")
                _record_llm_error(f"llm_key:{model_arg}", exc)
                raise
            except llm_client.LLMCapExceeded:
                raise
            except Exception as exc:
                # A provider's error body can quote the prompt, so the exception's text stays out.
                model_arg = kwargs.get("model") or (args[0] if args else "llm")
                status = getattr(exc, "status", None)
                _record_llm_error(
                    f"llm_call:{model_arg}", exc, f"HTTP {status}" if status else "request failed")
                raise

        _guarded_chat._fan_sandbox_wrapped = True  # type: ignore[attr-defined]
        llm_client.chat = _guarded_chat  # type: ignore[assignment]

    if not getattr(llm_external.post_external_json, "_fan_sandbox_wrapped", False):
        orig_post_ext = llm_external.post_external_json

        async def _guarded_post_ext(*args: Any, **kwargs: Any) -> Any:
            try:
                return await orig_post_ext(*args, **kwargs)
            except (llm_client.LLMProviderUnavailable, llm_client.LLMConfigError) as exc:
                prov_arg = kwargs.get("provider") or "external"
                _record_llm_error(f"llm_key:{prov_arg}", exc)
                raise

        _guarded_post_ext._fan_sandbox_wrapped = True  # type: ignore[attr-defined]
        llm_external.post_external_json = _guarded_post_ext  # type: ignore[assignment]
