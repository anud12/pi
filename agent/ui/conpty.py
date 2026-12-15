"""ConPTY helper: spawn a child on a real Windows pseudo-console."""
import ctypes
from ctypes import wintypes, byref, create_string_buffer
import threading
import time

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

class COORD(ctypes.Structure):
    _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

class STARTUPINFO(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXBufSize", wintypes.DWORD), ("dwYBufSize", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]

class STARTUPINFOEX(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFO), ("lpAttributeList", ctypes.c_void_p)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]

CreatePseudoConsole = kernel32.CreatePseudoConsole
CreatePseudoConsole.restype = ctypes.c_int  # HRESULT
CreatePseudoConsole.argtypes = [COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]

ClosePseudoConsole = kernel32.ClosePseudoConsole
ClosePseudoConsole.argtypes = [wintypes.HANDLE]
ClosePseudoConsole.restype = None

ResizePseudoConsole = kernel32.ResizePseudoConsole
ResizePseudoConsole.argtypes = [wintypes.HANDLE, COORD]
ResizePseudoConsole.restype = ctypes.c_int

kernel32.PeekNamedPipe.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD)]
kernel32.PeekNamedPipe.restype = wintypes.BOOL
kernel32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
kernel32.ReadFile.restype = wintypes.BOOL
kernel32.WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
kernel32.WriteFile.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL
kernel32.CreateProcessW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(STARTUPINFO), ctypes.POINTER(PROCESS_INFORMATION)]
kernel32.CreateProcessW.restype = wintypes.BOOL
kernel32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)]
kernel32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
kernel32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]

def _create_pipe():
    r = wintypes.HANDLE(); w = wintypes.HANDLE()
    ok = kernel32.CreatePipe(byref(r), byref(w), None, 0)
    if not ok: raise OSError(ctypes.get_last_error())
    return r, w

class ConPty:
    def __init__(self, cmdline, cols=100, rows=30, cwd=None):
        # Pipes the pty uses (parent writes keys to hin_w, reads render from hout_r).
        self.hin_r, self.hin_w = _create_pipe()
        self.hout_r, self.hout_w = _create_pipe()
        size = COORD(X=cols, Y=rows)
        self.hpc = wintypes.HANDLE()
        hr = CreatePseudoConsole(size, self.hin_r, self.hout_w, 0, byref(self.hpc))
        kernel32.CloseHandle(self.hin_r)
        kernel32.CloseHandle(self.hout_w)
        self.hproc = None
        try:
            if hr != 0:
                raise OSError(f"CreatePseudoConsole hr={hr}")
            self._spawn(cmdline, cwd)
        except BaseException:
            self.close()
            raise

    def _spawn(self, cmdline, cwd):
        size = ctypes.c_size_t()
        kernel32.InitializeProcThreadAttributeList(None, 1, 0, byref(size))
        attrs = ctypes.create_string_buffer(size.value)
        if not kernel32.InitializeProcThreadAttributeList(attrs, 1, 0, byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not kernel32.UpdateProcThreadAttribute(attrs, 0, 0x20016, self.hpc, ctypes.sizeof(self.hpc), None, None):
                raise ctypes.WinError(ctypes.get_last_error())
            startup = STARTUPINFOEX()
            startup.StartupInfo.cb = ctypes.sizeof(startup)
            startup.lpAttributeList = ctypes.addressof(attrs)
            proc = PROCESS_INFORMATION()
            cmd = ctypes.create_unicode_buffer(cmdline)
            if not kernel32.CreateProcessW(None, cmd, None, None, False, 0x80000, None, cwd, byref(startup.StartupInfo), byref(proc)):
                raise ctypes.WinError(ctypes.get_last_error())
            self.hproc = proc.hProcess
            kernel32.CloseHandle(proc.hThread)
        finally:
            kernel32.DeleteProcThreadAttributeList(attrs)

    def write(self, data: bytes):
        written = wintypes.DWORD()
        if not kernel32.WriteFile(self.hin_w, data, len(data), byref(written), None):
            raise ctypes.WinError(ctypes.get_last_error())
        if written.value != len(data):
            raise OSError("short ConPTY input write")

    def read(self, n=65536):
        avail = wintypes.DWORD()
        kernel32.PeekNamedPipe(self.hout_r, None, 0, None, byref(avail), None)
        if avail.value == 0:
            return b""
        buf = create_string_buffer(min(n, avail.value))
        got = wintypes.DWORD()
        kernel32.ReadFile(self.hout_r, buf, len(buf), byref(got), None)
        return buf.raw[: got.value]

    def poll(self):
        if kernel32.WaitForSingleObject(self.hproc, 0) == 258:
            return None
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(self.hproc, byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return code.value

    def close(self):
        if self.hproc:
            if self.poll() is None:
                kernel32.TerminateProcess(self.hproc, 1)
            kernel32.CloseHandle(self.hproc)
        kernel32.CloseHandle(self.hin_w)
        if self.hpc:
            # Older ConPTY versions can block in close while writing final output.
            closing = threading.Thread(target=ClosePseudoConsole, args=(self.hpc,), daemon=True)
            closing.start()
            while closing.is_alive():
                self.read()
                time.sleep(0.01)
        kernel32.CloseHandle(self.hout_r)