"""Protect personal backups for the current Windows user, without a key file."""

import ctypes
import os
from ctypes import POINTER, Structure, byref, c_uint32, c_void_p

from tests.personal_storage import StorageError


class _Blob(Structure):
    _fields_ = [("size", c_uint32), ("data", c_void_p)]


def protect(data: bytes, *, decrypt: bool = False) -> bytes:
    if os.name != "nt":
        raise StorageError("个人备份需在原 Windows 用户环境中操作。")
    library = ctypes.WinDLL("crypt32", use_last_error=True)
    operation = library.CryptUnprotectData if decrypt else library.CryptProtectData
    operation.argtypes = [POINTER(_Blob), c_void_p, POINTER(_Blob), c_void_p, c_void_p,
                          c_uint32, POINTER(_Blob)]
    operation.restype = ctypes.c_int
    free = ctypes.WinDLL("kernel32").LocalFree
    free.argtypes, free.restype = [c_void_p], c_void_p
    # Keep these immutable bytes alive until the call returns. A DPAPI blob
    # created for another application is not a workspace backup.
    scope = b"shicai-personal-backup-v1"
    source = _Blob(len(data), ctypes.cast(ctypes.c_char_p(data), c_void_p))
    entropy = _Blob(len(scope), ctypes.cast(ctypes.c_char_p(scope), c_void_p))
    out = _Blob()
    # CRYPTPROTECT_UI_FORBIDDEN only. Never request machine-wide access.
    if not operation(byref(source), None, byref(entropy), None, None, 1, byref(out)):
        raise StorageError("无法保护或解开备份。请在原 Windows 账户下使用完整的备份文件。")
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        free(out.data)
