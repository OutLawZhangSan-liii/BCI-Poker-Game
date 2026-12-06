"""Measure submitted arrow opacity changes against a separately opened VBlank event on the same output."""
from bisect import bisect_left
import ctypes as ct
from ctypes import wintypes as wt
from statistics import median
import sys
import threading
import time


class MonitorInfo(ct.Structure):
    _fields_ = [("size", wt.DWORD), ("monitor", wt.RECT), ("work", wt.RECT),
                ("flags", wt.DWORD), ("name", ct.c_wchar * 32)]


class Output(ct.Structure):
    _fields_ = [("name", ct.c_wchar * 32), ("adapter", wt.UINT), ("low", wt.DWORD),
                ("high", wt.LONG), ("source", wt.UINT)]


class VBlank(ct.Structure):
    _fields_ = [("adapter", wt.UINT), ("device", wt.UINT), ("source", wt.UINT)]


def record_vblanks(owner, ticks, stop):
    user, gdi = ct.windll.user32, ct.windll.gdi32
    monitor = user.MonitorFromWindow
    monitor.argtypes, monitor.restype = (wt.HWND, wt.DWORD), wt.HANDLE
    user.GetMonitorInfoW.argtypes = (wt.HANDLE, ct.POINTER(MonitorInfo))
    info = MonitorInfo(ct.sizeof(MonitorInfo))
    assert user.GetMonitorInfoW(monitor(owner, 2), ct.byref(info))
    output = Output(name=info.name)
    assert gdi.D3DKMTOpenAdapterFromGdiDisplayName(ct.byref(output)) == 0
    request = VBlank(output.adapter, 0, output.source)
    try:
        while not stop.is_set():
            assert gdi.D3DKMTWaitForVerticalBlankEvent(ct.byref(request)) == 0
            ticks.append(time.perf_counter_ns() / 1e6)
    finally:
        gdi.D3DKMTCloseAdapter(ct.byref(wt.UINT(output.adapter)))


def collect_vsync(owner, read, samples):
    labels = ("left", "right", "center")
    ticks, edges, errors = [], [[] for _ in labels], []
    stop = threading.Event()

    def reference():
        try:
            record_vblanks(owner, ticks, stop)
        except Exception as error:
            errors.append(error)

    worker = threading.Thread(target=reference, daemon=True)
    worker.start()
    previous = None
    try:
        end = time.monotonic() + 7
        while time.monotonic() < end:
            before = time.perf_counter_ns() / 1e6
            colors = read()
            after = time.perf_counter_ns() / 1e6
            assert 0xffffffff not in colors
            levels = [c & 255 for c in colors]
            samples.append([time.time_ns() / 1e6, *levels])
            if previous is not None:
                for i, level in enumerate(levels):
                    if previous[1][i] != level:
                        edges[i].append((previous[0], after))
            previous = (before, levels)
            time.sleep(.001)
    finally:
        stop.set()
        worker.join(timeout=1)
    if errors:
        raise errors[0]
    assert len(ticks) > 50 and not worker.is_alive(), "Missing monitor VBlank reference"
    period = median(b-a for a, b in zip(ticks, ticks[1:]))
    for side, intervals in zip(labels, edges):
        # A transition is only localized to the time *between* two readbacks.
        # Report coverage and exclude intervals wider than a quarter-refresh.
        offsets = []
        for lo, hi in intervals:
            middle = (lo + hi) / 2
            i = bisect_left(ticks, middle)
            if 0 < i < len(ticks) and hi - lo <= period / 4:
                offsets.append(min(middle - ticks[i-1], ticks[i] - middle))
        assert len(offsets) > max(40, len(intervals) / 2), "Insufficient phase sampling resolution"
        offsets.sort()
        p90 = offsets[int(.9 * (len(offsets) - 1))]
        print(f"{side} VBlank period {period:.2f} ms; transition offset median {median(offsets):.2f} ms, "
              f"p90 {p90:.2f} ms ({len(offsets)}/{len(intervals)} transitions)", file=sys.stderr)
        assert p90 < .20 * period, f"{side} brightness transitions missed the VBlank phase"

