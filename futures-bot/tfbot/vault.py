"""Windows DPAPI secret vault for sealing local API keys without plaintext leaks.

Uses 64-bit pointer-safe ctypes bindings to crypt32.CryptProtectData and
crypt32.CryptUnprotectData with CRYPTPROTECT_UI_FORBIDDEN and domain entropy.
Plaintext secrets are unsealed strictly in process memory and never logged.
"""
from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import os
import sys

DPAPI_PREFIX = "dpapi:"
SECRET_ENV_KEYS = (
    "BINANCE_LIVE_API_KEY",
    "BINANCE_LIVE_API_SECRET",
    "BINANCE_TESTNET_API_KEY",
    "BINANCE_TESTNET_API_SECRET",
)

_ENTROPY = b"tfbot.binance.secrets.v1"
_CRYPTPROTECT_UI_FORBIDDEN = 0x01


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
    ]


def _dpapi_funcs():
    if sys.platform != "win32":
        raise RuntimeError("Windows DPAPI is only supported on win32")
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        wintypes.LPCWSTR,
        ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptProtectData.restype = wintypes.BOOL

    crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DATA_BLOB),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DATA_BLOB),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DATA_BLOB),
    ]
    crypt32.CryptUnprotectData.restype = wintypes.BOOL

    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    return crypt32, kernel32


def _blob_from_bytes(data: bytes) -> tuple[_DATA_BLOB, ctypes.Array]:
    buf = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    return _DATA_BLOB(len(data), buf), buf


def is_sealed(value: str) -> bool:
    return isinstance(value, str) and value.strip().startswith(DPAPI_PREFIX)


def seal_secret(plaintext: str) -> str:
    """Seal a non-empty secret string with Windows DPAPI (CurrentUser scope)."""
    if not isinstance(plaintext, str) or not plaintext:
        raise ValueError("refusing to seal empty secret")
    crypt32, kernel32 = _dpapi_funcs()
    raw = plaintext.encode("utf-8")
    in_blob, _in_buf = _blob_from_bytes(raw)
    ent_blob, _ent_buf = _blob_from_bytes(_ENTROPY)
    out_blob = _DATA_BLOB()
    ok = crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "tfbot-secret",
        ctypes.byref(ent_blob),
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        err = ctypes.get_last_error()
        raise RuntimeError(f"CryptProtectData failed (winerr={err})")
    try:
        ct = ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(ctypes.cast(out_blob.pbData, ctypes.c_void_p))
    return DPAPI_PREFIX + base64.b64encode(ct).decode("ascii")


def unseal_secret(value: str) -> str:
    """Decrypt a 'dpapi:' secret in memory; pass non-prefixed strings through unchanged."""
    if not is_sealed(value):
        return value
    b64 = value.strip()[len(DPAPI_PREFIX):]
    try:
        ct = base64.b64decode(b64, validate=True)
    except Exception as exc:
        raise RuntimeError("corrupt DPAPI secret encoding") from exc
    if not ct:
        raise RuntimeError("empty DPAPI secret payload")
    crypt32, kernel32 = _dpapi_funcs()
    in_blob, _in_buf = _blob_from_bytes(ct)
    ent_blob, _ent_buf = _blob_from_bytes(_ENTROPY)
    out_blob = _DATA_BLOB()
    ok = crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        ctypes.byref(ent_blob),
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        err = ctypes.get_last_error()
        raise RuntimeError(f"CryptUnprotectData failed (winerr={err})")
    try:
        pt = ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(ctypes.cast(out_blob.pbData, ctypes.c_void_p))
    try:
        return pt.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RuntimeError("unsealed DPAPI payload is not valid UTF-8") from exc


def seal_env_file(path: str = ".env") -> dict:
    """Seal plaintext SECRET_ENV_KEYS values in-place inside .env; never return secret values."""
    if not os.path.exists(path):
        raise FileNotFoundError(path)
    with open(path, encoding="utf-8-sig") as fh:
        lines = fh.read().splitlines(keepends=True)

    sealed_keys: list[str] = []
    already_sealed: list[str] = []
    empty_keys: list[str] = []
    new_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            new_lines.append(line)
            continue
        k, raw_v = stripped.split("=", 1)
        key = k.strip()
        val = raw_v.strip().strip('"').strip("'")
        if key not in SECRET_ENV_KEYS:
            new_lines.append(line)
            continue
        if not val:
            empty_keys.append(key)
            new_lines.append(line)
        elif is_sealed(val):
            already_sealed.append(key)
            new_lines.append(line)
        else:
            eol = "\r\n" if line.endswith("\r\n") else ("\n" if line.endswith("\n") else "\n")
            new_lines.append(f"{key}={seal_secret(val)}{eol}")
            sealed_keys.append(key)

    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as fh:
        fh.writelines(new_lines)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)
    return {
        "sealed_keys": sealed_keys,
        "already_sealed": already_sealed,
        "empty": empty_keys,
    }
