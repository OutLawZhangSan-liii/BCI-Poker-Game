"""Windows-only companion for driving-stimulus-smoke.cjs. Sample the native window DCs."""
import ctypes as ct
from ctypes import wintypes as wt
import json
import sys
import time


def bind(dll, name, result, *args):
    function = getattr(dll, name)
    function.restype, function.argtypes = result, args
    return function


user, gdi, kernel = ct.windll.user32, ct.windll.gdi32, ct.windll.kernel32
enum_callback = ct.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
enum_children = bind(user, "EnumChildWindows", wt.BOOL, wt.HWND, enum_callback, wt.LPARAM)
get_name = bind(user, "GetWindowTextW", ct.c_int, wt.HWND, wt.LPWSTR, ct.c_int)
get_pid = bind(user, "GetWindowThreadProcessId", wt.DWORD, wt.HWND, ct.POINTER(wt.DWORD))
get_dc = bind(user, "GetDC", wt.HDC, wt.HWND)
release_dc = bind(user, "ReleaseDC", ct.c_int, wt.HWND, wt.HDC)
get_pixel = bind(gdi, "GetPixel", wt.DWORD, wt.HDC, ct.c_int, ct.c_int)


def share_core(pids):
    open_process = bind(kernel, "OpenProcess", wt.HANDLE, wt.DWORD, wt.BOOL, wt.DWORD)
    get_mask = bind(kernel, "GetProcessAffinityMask", wt.BOOL, wt.HANDLE,
                    ct.POINTER(ct.c_size_t), ct.POINTER(ct.c_size_t))
    set_mask = bind(kernel, "SetProcessAffinityMask", wt.BOOL, wt.HANDLE, ct.c_size_t)
    close = bind(kernel, "CloseHandle", wt.BOOL, wt.HANDLE)
    common = None
    for pid in pids:
        handle = open_process(0x600, False, pid)
        if not handle:
            raise ct.WinError()
        try:
            mask, system = ct.c_size_t(), ct.c_size_t()
            if not get_mask(handle, ct.byref(mask), ct.byref(system)):
                raise ct.WinError()
            if common is None:
                common = mask.value & -mask.value
            if not set_mask(handle, common):
                raise ct.WinError()
        finally:
            close(handle)


def sample(owner, renderer_pid):
    windows = {}

    @enum_callback
    def visit(window, _):
        name = ct.create_unicode_buffer(64)
        get_name(window, name, len(name))
        if name.value in ("DrivingTarget0", "DrivingTarget1"):
            windows[name.value] = window
        return True

    enum_children(owner, visit, 0)
    targets = [windows["DrivingTarget0"], windows["DrivingTarget1"]]
    pids = [wt.DWORD(), wt.DWORD()]
    for window, pid in zip(targets, pids):
        get_pid(window, ct.byref(pid))
    assert pids[0].value == pids[1].value and pids[0].value != renderer_pid
    share_core([renderer_pid, pids[0].value])
    dcs = [get_dc(window) for window in targets]
    samples = []
    ct.windll.winmm.timeBeginPeriod(1)
    try:
        print(json.dumps({"stimulusPid": pids[0].value}), flush=True)
        end = time.monotonic() + 7
        while time.monotonic() < end:
            levels = [get_pixel(dc, 20, 20) for dc in dcs]
            if 0xffffffff in levels:
                raise RuntimeError("GDI readback failed")
            samples.append([time.time_ns() / 1e6, *(color & 255 for color in levels)])
            time.sleep(.002)
    finally:
        ct.windll.winmm.timeEndPeriod(1)
        for window, dc in zip(targets, dcs):
            release_dc(window, dc)
    print(json.dumps(samples, separators=(",", ":")))


if __name__ == "__main__":
    sample(int(sys.argv[1]), int(sys.argv[2]))

