"""Read the native windows for CPU stress, or the composed desktop for visibility."""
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
enum_windows = bind(user, "EnumWindows", wt.BOOL, enum_callback, wt.LPARAM)
get_owner = bind(user, "GetWindow", wt.HWND, wt.HWND, wt.UINT)
get_name = bind(user, "GetWindowTextW", ct.c_int, wt.HWND, wt.LPWSTR, ct.c_int)
get_pid = bind(user, "GetWindowThreadProcessId", wt.DWORD, wt.HWND, ct.POINTER(wt.DWORD))
get_dc = bind(user, "GetDC", wt.HDC, wt.HWND)
release_dc = bind(user, "ReleaseDC", ct.c_int, wt.HWND, wt.HDC)
get_pixel = bind(gdi, "GetPixel", wt.DWORD, wt.HDC, ct.c_int, ct.c_int)


client_to_screen = bind(user, "ClientToScreen", wt.BOOL, wt.HWND, ct.POINTER(wt.POINT))


def screen_point(window, xy):
    point = wt.POINT(*xy)
    assert client_to_screen(window, ct.byref(point))
    return point.x, point.y


get_bounds = bind(user, "GetClientRect", wt.BOOL, wt.HWND, ct.POINTER(wt.RECT))
get_region = bind(user, "GetWindowRgn", ct.c_int, wt.HWND, wt.HRGN)
new_region = bind(gdi, "CreateRectRgn", wt.HRGN, ct.c_int, ct.c_int, ct.c_int, ct.c_int)
contains = bind(gdi, "PtInRegion", wt.BOOL, wt.HRGN, ct.c_int, ct.c_int)
free_region = bind(gdi, "DeleteObject", wt.BOOL, wt.HRGN)


def check_outline(window, target, expected_size):
    bounds = wt.RECT()
    assert get_bounds(window, ct.byref(bounds))
    width, height = bounds.right, bounds.bottom
    assert (width, height) == (expected_size, expected_size), (width, height)
    region = new_region(0, 0, 0, 0)
    try:
        assert get_region(window, region) > 1
        for x, y, arrow_inside in [(.03, .50, True), (.38, .17, True), (.62, .17, False),
                             (.85, .50, True), (.02, .02, False), (.02, .98, False)]:
            px = round((1-x if target == 1 else x) * width)
            inside = target == 2 or arrow_inside
            assert bool(contains(region, px, round(y*height))) == inside, (target, x, y)
    finally:
        free_region(region)
    dc = get_dc(window)
    try:
        assert get_pixel(dc, width//2, height//2) == 0x151515, "Fixation must remain dark"
    finally:
        release_dc(window, dc)
    return round((.62 if target == 1 else .38) * width), round(.17 * height)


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


def sample(owner, renderer_pid, expected_size, geometry_only):
    set_dpi = bind(user, "SetThreadDpiAwarenessContext", wt.HANDLE, wt.HANDLE)
    set_dpi(ct.c_void_p(-4))  # Match the native target's physical-pixel coordinates.
    windows = {}

    @enum_callback
    def visit(window, _):
        name = ct.create_unicode_buffer(64)
        get_name(window, name, len(name))
        tag = name.value.removesuffix("-" + str(owner))
        if tag != name.value and tag in ("DrivingTarget0", "DrivingTarget1", "DrivingTarget2"):
            assert not get_owner(window, 4), "Arrow must not require cross-process window ownership"
            windows[tag] = window
        return True

    enum_windows(visit, 0)
    targets = [windows[f"DrivingTarget{i}"] for i in range(3)]
    if "--pid-only" in sys.argv:
        pids = [wt.DWORD() for _ in targets]
        for window, pid in zip(targets, pids):
            get_pid(window, ct.byref(pid))
        assert len({pid.value for pid in pids}) == 1 and pids[0].value != renderer_pid
        print(pids[0].value)
        return
    points = [check_outline(window, i, expected_size) for i, window in enumerate(targets)]
    if geometry_only:
        assert screen_point(targets[0], (0, 0)) == screen_point(owner, tuple(map(int, sys.argv[-2:])))
        return
    pids = [wt.DWORD() for _ in targets]
    for window, pid in zip(targets, pids):
        get_pid(window, ct.byref(pid))
    assert len({pid.value for pid in pids}) == 1 and pids[0].value != renderer_pid
    share_core([renderer_pid, pids[0].value])
    desktop = "--desktop" in sys.argv
    if desktop:
        points = [screen_point(window, point) for window, point in zip(targets, points)]
    samples = []
    def collect(read):
        end = time.monotonic() + 7
        while time.monotonic() < end:
            levels = read()
            assert 0xffffffff not in levels, "GDI readback failed"
            samples.append([time.time_ns() / 1e6, *(color & 255 for color in levels)])
            time.sleep(.002)
    ct.windll.winmm.timeBeginPeriod(1)
    try:
        print(json.dumps({"stimulusPid": pids[0].value}), flush=True)
        if desktop:
            from driving_desktop_probe import collect_desktop
            collect_desktop(points, samples)
        else:
            get_alpha = bind(user, "GetLayeredWindowAttributes", wt.BOOL, wt.HWND,
                             ct.POINTER(wt.DWORD), ct.POINTER(ct.c_ubyte), ct.POINTER(wt.DWORD))
            alpha = ct.c_ubyte()
            def read():
                levels = []
                for window in targets:
                    assert get_alpha(window, None, ct.byref(alpha), None), "Missing composition opacity"
                    levels.append(alpha.value)
                return levels
            if "--vsync" in sys.argv:
                from driving_vsync_probe import collect_vsync
                collect_vsync(owner, read, samples)
            else:
                collect(read)
    finally:
        ct.windll.winmm.timeEndPeriod(1)
    print(json.dumps(samples, separators=(",", ":")))


if __name__ == "__main__":
    sample(int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), "--geometry-only" in sys.argv)

