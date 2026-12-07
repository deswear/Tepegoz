"""Runtime, transport, file-lock, integrity-manifest, and host security hardening."""
from __future__ import annotations

import glob
import hashlib
import hmac
import ipaddress
import json
import logging
from logging.handlers import RotatingFileHandler
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlparse

import certifi

from .vault import SECRET_ENV_KEYS, is_sealed, seal_secret, unseal_secret

ALLOWED_BINANCE_HOSTS = frozenset({
    "fapi.binance.com",
    "demo-fapi.binance.com",
    "testnet.binancefuture.com",
    "api.binance.com",
    "data-api.binance.vision",
})

MANIFEST_GLOBS = ("tfbot/*.py", "run_*.py", "evo_online_eval.py")
_FORBIDDEN_ACL_PRINCIPALS = (
    "CodexSandboxUsers",
    "BUILTIN\\Users",
    "Everyone",
    "Authenticated Users",
)
_DNS_LOCK = threading.Lock()
_DNS_CACHE: dict[str, float] = {}
_SECRET_PATTERNS = (
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"BINANCE_(?:LIVE|TESTNET)_API_(?:KEY|SECRET)\s*=\s*['\"]?(?!dpapi:)[A-Za-z0-9]{32,}"),
)
_SCAN_SKIP_DIRS = frozenset({".venv", "data_cache", "state", "state_v3", "state_v3_live", "__pycache__", ".pytest_cache", ".git"})
_SCAN_EXTS = frozenset({".py", ".md", ".json", ".yml", ".yaml", ".ps1", ".bat", ".txt"})
_EXPECTED_RESEARCH_HASH = "4f346d58579143fd64fee1d79669330fcbbf544775a54e445d84199c81d7b818"
_EXPECTED_V2_HASH = "d5fe11af40b2fc3ed73c645869827eb6643b4e1b91f4fda5f193a0a34ffa8627"


def clear_dns_cache() -> None:
    with _DNS_LOCK:
        _DNS_CACHE.clear()


def assert_dns_global(host: str, ttl_seconds: float = 300.0) -> None:
    """Resolve host via system DNS and forbid loopback, RFC1918, link-local, or private IPs."""
    clean = (host or "").strip().lower()
    if not clean:
        raise ValueError("DNS check missing hostname")
    now = time.monotonic()
    with _DNS_LOCK:
        exp = _DNS_CACHE.get(clean)
        if exp is not None and exp > now:
            return
    infos = socket.getaddrinfo(clean, None)
    if not infos:
        raise ValueError(f"DNS returned no addresses for {clean!r}")
    for info in infos:
        raw_ip = info[4][0].split("%")[0]
        ip = ipaddress.ip_address(raw_ip)
        if not ip.is_global:
            raise ValueError(f"DNS resolved {clean!r} to non-global IP {ip}")
    with _DNS_LOCK:
        _DNS_CACHE[clean] = now + ttl_seconds


def validate_exchange_url(url: str, check_host: bool = True) -> None:
    """Enforce HTTPS, no embedded credentials, no non-global literal IPs, and Binance allowlist."""
    u = urlparse((url or "").strip())
    if u.scheme.lower() != "https":
        raise ValueError(f"exchange URL must use https:// (got {u.scheme!r})")
    if u.username is not None or u.password is not None:
        raise ValueError("exchange URL must not embed credentials")
    host = (u.hostname or "").strip().lower()
    if not host:
        raise ValueError("exchange URL missing hostname")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and not ip.is_global:
        raise ValueError(f"exchange URL targets non-global IP {ip}")
    if check_host and host not in ALLOWED_BINANCE_HOSTS:
        raise ValueError(f"host {host!r} is not in ALLOWED_BINANCE_HOSTS")


class InstanceLock:
    """Non-blocking OS-level file lock preventing duplicate bot instances."""

    def __init__(self, lock_path: str):
        self.lock_path = lock_path
        self._fd: int | None = None

    def acquire(self) -> "InstanceLock":
        parent = os.path.dirname(self.lock_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            if sys.platform == "win32":
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                if os.fstat(fd).st_size == 0:
                    os.write(fd, b" ")
                    os.lseek(fd, 0, os.SEEK_SET)
                try:
                    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                except OSError as exc:
                    raise RuntimeError(f"another instance holds lock {self.lock_path}") from exc
                os.lseek(fd, 1, os.SEEK_SET)
                os.write(fd, f"{os.getpid()} ".encode("ascii"))
            else:
                import fcntl
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError as exc:
                    raise RuntimeError(f"another instance holds lock {self.lock_path}") from exc
                os.ftruncate(fd, 0)
                os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        except Exception:
            os.close(fd)
            raise
        self._fd = fd
        return self

    def release(self) -> None:
        fd = self._fd
        if fd is None:
            return
        self._fd = None
        try:
            if sys.platform == "win32":
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        finally:
            os.close(fd)

    def __enter__(self) -> "InstanceLock":
        return self.acquire()

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release()


def make_rotating_handler(path: str, max_bytes: int = 5_000_000,
                          backup_count: int = 5) -> RotatingFileHandler:
    """Create a UTF-8 RotatingFileHandler, ensuring parent directory exists."""
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    return RotatingFileHandler(path, maxBytes=max_bytes, backupCount=backup_count, encoding="utf-8")


def open_bounded_console_log(path: str, max_bytes: int = 2_000_000):
    """Rotate oversized launcher console log to .1 and open UTF-8 line-buffered stream."""
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    if os.path.exists(path) and os.path.getsize(path) > max_bytes:
        os.replace(path, path + ".1")
    return open(path, "a", encoding="utf-8", buffering=1)


def _file_sha256_lf(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        h.update(fh.read().replace(b"\r\n", b"\n"))
    return h.hexdigest()


def _manifest_key_path(manifest_path: str) -> str:
    return os.path.join(os.path.dirname(manifest_path), ".manifest.key.dpapi")


def _load_or_create_manifest_key(key_path: str) -> bytes:
    if os.path.exists(key_path):
        with open(key_path, encoding="utf-8") as fh:
            return unseal_secret(fh.read().strip()).encode("utf-8")
    raw_hex = secrets.token_hex(32)
    sealed = seal_secret(raw_hex)
    parent = os.path.dirname(key_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = key_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(sealed)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, key_path)
    return raw_hex.encode("utf-8")


def _manifest_sig(files: dict[str, str], key: bytes) -> str:
    body = json.dumps(files, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hmac.new(key, body, hashlib.sha256).hexdigest()


def build_integrity_manifest(root_dir: str, out_path: str, sign: bool = True) -> dict:
    """Compute LF-normalized SHA-256 hashes for MANIFEST_GLOBS and write atomically."""
    files: dict[str, str] = {}
    for pattern in MANIFEST_GLOBS:
        for full in sorted(glob.glob(os.path.join(root_dir, pattern))):
            if os.path.isfile(full):
                rel = os.path.relpath(full, root_dir).replace("\\", "/")
                files[rel] = _file_sha256_lf(full)
    doc: dict = {"globs": list(MANIFEST_GLOBS), "files": files}
    if sign:
        key = _load_or_create_manifest_key(_manifest_key_path(out_path))
        doc["hmac_sha256"] = _manifest_sig(files, key)
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = out_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2, sort_keys=True)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, out_path)
    return doc


def verify_integrity_manifest(root_dir: str, manifest_path: str,
                              require_sig: bool = False) -> tuple[bool, list[str]]:
    """Constant-time verify all files and optional/required DPAPI-keyed HMAC in manifest_path."""
    if not os.path.exists(manifest_path):
        return False, [f"integrity manifest missing: {manifest_path}"]
    try:
        with open(manifest_path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, ValueError) as exc:
        return False, [f"integrity manifest unreadable: {exc}"]
    recorded = doc.get("files", {})
    if not recorded:
        return False, ["integrity manifest contains no files"]

    issues: list[str] = []
    if "hmac_sha256" in doc or require_sig:
        kpath = _manifest_key_path(manifest_path)
        if not os.path.exists(kpath):
            issues.append("manifest HMAC key missing")
        elif not doc.get("hmac_sha256"):
            issues.append("manifest HMAC signature missing")
        else:
            try:
                with open(kpath, encoding="utf-8") as fh:
                    key = unseal_secret(fh.read().strip()).encode("utf-8")
                expected_sig = _manifest_sig(recorded, key)
                if not hmac.compare_digest(expected_sig, str(doc.get("hmac_sha256", ""))):
                    issues.append("manifest HMAC signature invalid")
            except Exception as exc:
                issues.append(f"manifest HMAC verification error: {exc}")

    for rel, expected in sorted(recorded.items()):
        full = os.path.join(root_dir, rel)
        if not os.path.isfile(full):
            issues.append(f"missing file: {rel}")
            continue
        actual = _file_sha256_lf(full)
        if not hmac.compare_digest(actual, str(expected)):
            issues.append(f"hash mismatch: {rel}")

    # Also detect unexpected new Python files matching MANIFEST_GLOBS
    for pattern in MANIFEST_GLOBS:
        for full in sorted(glob.glob(os.path.join(root_dir, pattern))):
            if os.path.isfile(full):
                rel = os.path.relpath(full, root_dir).replace("\\", "/")
                if rel not in recorded:
                    issues.append(f"untracked file not in manifest: {rel}")

    return not issues, issues


def verify_startup_integrity(root_dir: str,
                             manifest_path: str = "artifacts/integrity_manifest.json",
                             strict: bool = False) -> bool:
    """Verify code integrity at launcher startup; strict=True requires HMAC & aborts on mismatch."""
    man_full = manifest_path if os.path.isabs(manifest_path) else os.path.join(root_dir, manifest_path)
    ok, issues = verify_integrity_manifest(root_dir, man_full, require_sig=strict)
    if not ok:
        msg = "integrity manifest verification failed: " + "; ".join(issues)
        logging.critical(msg)
        print("CRITICAL:", msg, flush=True)
        if strict:
            raise RuntimeError(msg)
    return ok


def _chain_digest(payload: dict) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def append_chained_journal(path: str, rec: dict) -> dict:
    """Append a tamper-evident SHA-256 hash-chained JSON record and fsync."""
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    prev_hash = "GENESIS"
    if os.path.exists(path):
        with open(path, encoding="utf-8", errors="replace") as fh:
            lines = [ln.strip() for ln in fh if ln.strip()]
        if lines:
            try:
                last = json.loads(lines[-1])
                if isinstance(last, dict) and isinstance(last.get("_hash"), str):
                    prev_hash = last["_hash"]
            except ValueError:
                pass
    payload = dict(rec)
    payload.pop("_hash", None)
    payload["_prev"] = prev_hash
    digest = _chain_digest(payload)
    out = dict(payload)
    out["_hash"] = digest
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(out, sort_keys=True) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    return out


def verify_journal_chain(path: str) -> tuple[bool, list[str]]:
    """Verify SHA-256 hash linkage across chained journal entries (ignores leading legacy lines)."""
    if not os.path.exists(path):
        return True, []
    issues: list[str] = []
    saw_chain = False
    expected_prev = "GENESIS"
    with open(path, encoding="utf-8", errors="replace") as fh:
        for lineno, raw in enumerate(fh, 1):
            s = raw.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except ValueError:
                if saw_chain:
                    issues.append(f"{os.path.basename(path)}:{lineno} invalid JSON")
                continue
            if not isinstance(obj, dict):
                if saw_chain:
                    issues.append(f"{os.path.basename(path)}:{lineno} non-object entry")
                continue
            if "_hash" not in obj:
                if saw_chain:
                    issues.append(f"{os.path.basename(path)}:{lineno} unchained line after chain start")
                continue
            saw_chain = True
            if str(obj.get("_prev", "")) != expected_prev:
                issues.append(f"{os.path.basename(path)}:{lineno} broken _prev link")
            payload = dict(obj)
            actual_hash = str(payload.pop("_hash", ""))
            expected_hash = _chain_digest(payload)
            if not hmac.compare_digest(actual_hash, expected_hash):
                issues.append(f"{os.path.basename(path)}:{lineno} _hash mismatch")
            expected_prev = actual_hash
    return not issues, issues


def scan_repo_for_secrets(root_dir: str) -> list[str]:
    """Scan repository text/code files for accidental plaintext keys or private PEM headers."""
    findings: list[str] = []
    for cur, dirs, files in os.walk(root_dir):
        dirs[:] = sorted(d for d in dirs if d not in _SCAN_SKIP_DIRS)
        for name in sorted(files):
            if os.path.splitext(name)[1].lower() not in _SCAN_EXTS:
                continue
            full = os.path.join(cur, name)
            rel = os.path.relpath(full, root_dir).replace("\\", "/")
            try:
                with open(full, encoding="utf-8", errors="ignore") as fh:
                    for lineno, line in enumerate(fh, 1):
                        if any(pat.search(line) for pat in _SECRET_PATTERNS):
                            findings.append(f"{rel}:{lineno}")
            except OSError:
                continue
    return findings


def _check_icacls_restricted(target_path: str) -> tuple[bool, str]:
    res = subprocess.run(["icacls", target_path], capture_output=True, text=True, check=False)
    acl_txt = (res.stdout or "") + "\n" + (res.stderr or "")
    bad_principals = [p for p in _FORBIDDEN_ACL_PRINCIPALS if p.lower() in acl_txt.lower()]
    if res.returncode != 0 or bad_principals:
        return False, f"{os.path.basename(target_path)} ACL allows broad principals: {bad_principals or res.stderr.strip()}"
    return True, ""


def audit_security(root_dir: str, env_path: str = ".env",
                   manifest_path: str = "artifacts/integrity_manifest.json") -> dict:
    """Run 7 non-destructive security posture checks on secrets, ACLs, repo, and hashes."""
    env_full = env_path if os.path.isabs(env_path) else os.path.join(root_dir, env_path)
    man_full = manifest_path if os.path.isabs(manifest_path) else os.path.join(root_dir, manifest_path)
    gi_full = os.path.join(root_dir, ".gitignore")

    issues: list[str] = []
    checks: dict[str, bool] = {}

    # 1) .env secret sealing check
    unsealed: list[str] = []
    if os.path.exists(env_full):
        with open(env_full, encoding="utf-8-sig") as fh:
            for line in fh:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, raw_v = s.split("=", 1)
                key = k.strip()
                val = raw_v.strip().strip('"').strip("'")
                if key in SECRET_ENV_KEYS and val and not is_sealed(val):
                    unsealed.append(key)
    checks["env_secrets_sealed"] = not unsealed
    if unsealed:
        issues.append("plaintext secret keys in .env: " + ", ".join(unsealed))

    # 2) .gitignore hygiene check
    required_gi = (".env", "state/", "state_v3/", "state_v3_live/", "*.log", "*.lock", "*.dpapi")
    missing_gi: list[str] = []
    if not os.path.exists(gi_full):
        missing_gi = list(required_gi)
    else:
        with open(gi_full, encoding="utf-8") as fh:
            entries = {ln.strip() for ln in fh if ln.strip() and not ln.strip().startswith("#")}
        missing_gi = [req for req in required_gi if req not in entries]
    checks["gitignore_hygiene"] = not missing_gi
    if missing_gi:
        issues.append(".gitignore missing entries: " + ", ".join(missing_gi))

    # 3) Integrity manifest check
    man_ok, man_issues = verify_integrity_manifest(root_dir, man_full)
    checks["integrity_manifest"] = man_ok
    issues.extend(man_issues)

    # 4) Windows NTFS ACL restriction check on .env
    env_acl_ok = True
    if sys.platform == "win32" and os.path.exists(env_full):
        env_acl_ok, msg = _check_icacls_restricted(env_full)
        if not env_acl_ok:
            issues.append(msg)
    checks["env_acl_restricted"] = env_acl_ok

    # 5) State & artifacts directories ACL check
    state_acl_ok = True
    if sys.platform == "win32":
        for d in ("state", "state_v3", "state_v3_live", "artifacts"):
            p = os.path.join(root_dir, d)
            if os.path.isdir(p):
                ok_d, msg_d = _check_icacls_restricted(p)
                if not ok_d:
                    state_acl_ok = False
                    issues.append(msg_d)
    checks["state_acls_restricted"] = state_acl_ok

    # 6) Repo secret-leak scan
    leaks = scan_repo_for_secrets(root_dir)
    checks["repo_secret_leak_scan"] = not leaks
    if leaks:
        issues.append("potential plaintext secrets in repo: " + ", ".join(leaks))

    # 7) Frozen research/v2 hashes intact
    from . import research, variants
    r_hash = research.code_hash()
    v_hash = variants.cand_hash()
    hashes_ok = (
        hmac.compare_digest(r_hash, _EXPECTED_RESEARCH_HASH)
        and hmac.compare_digest(v_hash, _EXPECTED_V2_HASH)
    )
    checks["frozen_hashes_intact"] = hashes_ok
    if not hashes_ok:
        issues.append("frozen research/candidate_v2 code hash mismatch")

    # 8) DPAPI-bound HMAC signature on integrity manifest
    hmac_ok, hmac_issues = verify_integrity_manifest(root_dir, man_full, require_sig=True)
    checks["manifest_hmac_valid"] = hmac_ok
    for hi in hmac_issues:
        if hi not in issues:
            issues.append(hi)

    # 9) Tamper-evident hash-chained journals in state/, state_v3/, and state_v3_live/
    chain_ok = True
    for d in ("state", "state_v3", "state_v3_live"):
        for jpath in sorted(glob.glob(os.path.join(root_dir, d, "*journal.jsonl"))):
            ok_j, j_issues = verify_journal_chain(jpath)
            if not ok_j:
                chain_ok = False
                issues.extend(j_issues)
    checks["journal_chains_valid"] = chain_ok

    # 10) Transport hardening active (trust_env=False, max_redirects=0, certifi CA bundle)
    from .exchange import BinanceFutures
    client = BinanceFutures("https://fapi.binance.com")
    tr_ok = (
        client.s.trust_env is False
        and client.s.max_redirects == 0
        and client.s.verify == certifi.where()
    )
    checks["transport_hardening_active"] = tr_ok
    if not tr_ok:
        issues.append("exchange transport defaults weakened")

    return {"ok": all(checks.values()), "checks": checks, "issues": issues}
