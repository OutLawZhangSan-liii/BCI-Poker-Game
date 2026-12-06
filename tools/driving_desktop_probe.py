"""Read both stimulus pixels from the same composed frame with Windows Desktop Duplication.

Only the test reader uses D3D11. LastPresentTime and AccumulatedFrames distinguish
desktop presentation from slow polling of a screen DC.
"""
import ctypes as ct
from ctypes import wintypes as wt
from contextlib import ExitStack
import sys
import time
from uuid import UUID

PTR, UINT = ct.c_void_p, wt.UINT
OUT = ct.POINTER(PTR)
NOT_FOUND = 0x887A0002
WAIT_TIMEOUT = 0x887A0027


class OutputDesc(ct.Structure):
    _fields_ = [("name", ct.c_wchar * 32), ("area", wt.RECT), ("attached", wt.BOOL),
                ("rotation", UINT), ("monitor", wt.HMONITOR)]


class FrameInfo(ct.Structure):
    _fields_ = [("present", ct.c_int64), ("pointer_time", ct.c_int64),
                ("frames", UINT), ("coalesced", wt.BOOL), ("protected", wt.BOOL),
                ("position", wt.POINT), ("visible", wt.BOOL), ("metadata_size", UINT),
                ("pointer_shape_size", UINT)]


class TextureDesc(ct.Structure):
    _fields_ = [(key, UINT) for key in ("width", "height", "mips", "array_size", "format",
                 "sample_count", "quality", "usage", "bind", "cpu_access", "misc")]


class Box(ct.Structure):
    _fields_ = [(key, UINT) for key in ("left", "top", "front", "right", "bottom", "back")]


class Mapped(ct.Structure):
    _fields_ = [("data", PTR), ("pitch", UINT), ("depth_pitch", UINT)]


def guid(value):
    return (ct.c_ubyte * 16).from_buffer_copy(UUID(value).bytes_le)


def method(obj, index, result, *argtypes):
    table = ct.cast(obj, ct.POINTER(ct.POINTER(PTR))).contents
    return ct.WINFUNCTYPE(result, PTR, *argtypes)(table[index])


def check(status, operation):
    if status:
        raise OSError(f"{operation} failed (0x{status & 0xffffffff:08X})")


def own(stack, obj):
    stack.callback(method(obj, 2, UINT), obj)  # IUnknown::Release


def query(stack, obj, iid):
    result = PTR()
    check(method(obj, 0, wt.LONG, PTR, OUT)(obj, guid(iid), ct.byref(result)), "QueryInterface")
    own(stack, result)
    return result


def open_output(stack, points):
    factory = PTR()
    check(ct.windll.dxgi.CreateDXGIFactory1(guid("770aae78-f26f-4dba-a829-253c83d1b387"),
          ct.byref(factory)), "CreateDXGIFactory1")
    own(stack, factory)
    enum_adapter = method(factory, 12, wt.LONG, UINT, OUT)
    index = 0
    while True:
        adapter = PTR()
        status = enum_adapter(factory, index, ct.byref(adapter))
        if status & 0xffffffff == NOT_FOUND:
            raise RuntimeError("No single display output contains all stimulus pixels")
        check(status, "EnumAdapters1")
        own(stack, adapter)
        enum_output = method(adapter, 7, wt.LONG, UINT, OUT)
        index += 1
        output_index = 0
        while True:
            output = PTR()
            status = enum_output(adapter, output_index, ct.byref(output))
            if status & 0xffffffff == NOT_FOUND:
                break
            check(status, "EnumOutputs")
            own(stack, output)
            desc = OutputDesc()
            check(method(output, 7, wt.LONG, PTR)(output, ct.byref(desc)), "GetDesc")
            rect = desc.area
            if desc.attached and all(rect.left <= x < rect.right and rect.top <= y < rect.bottom for x, y in points):
                return adapter, query(stack, output, "00cddea8-939b-4b83-a340-a685226666cc"), desc
            output_index += 1


def collect_desktop(points, samples):
    with ExitStack() as stack:
        adapter, output, desc = open_output(stack, points)
        # The captured texture is in the monitor's unrotated orientation.
        boxes = []
        for x, y in points:
            x, y = x - desc.area.left, y - desc.area.top
            width, height = desc.area.right - desc.area.left, desc.area.bottom - desc.area.top
            if desc.rotation == 2:  # undo 90 degrees clockwise
                x, y = y, width - 1 - x
            elif desc.rotation == 3:
                x, y = width - 1 - x, height - 1 - y
            elif desc.rotation == 4:
                x, y = height - 1 - y, x
            boxes.append(Box(x, y, 0, x + 1, y + 1, 1))

        device, context, level = PTR(), PTR(), UINT()
        check(ct.windll.d3d11.D3D11CreateDevice(adapter, 0, None, 0, None, 0, 7, ct.byref(device),
              ct.byref(level), ct.byref(context)), "D3D11CreateDevice (capture probe)")
        own(stack, device)
        own(stack, context)
        duplication = PTR()
        check(method(output, 22, wt.LONG, PTR, OUT)(output, device, ct.byref(duplication)), "DuplicateOutput")
        own(stack, duplication)
        texture = PTR()
        # One BGRA pixel per target in a CPU-readable staging texture.
        staging = TextureDesc(len(points), 1, 1, 1, 87, 1, 0, 3, 0, 0x20000, 0)
        check(method(device, 5, wt.LONG, PTR, PTR, OUT)(device, ct.byref(staging), None, ct.byref(texture)),
              "CreateTexture2D")
        own(stack, texture)
        acquire = method(duplication, 8, wt.LONG, UINT, PTR, OUT)
        release_frame = method(duplication, 14, wt.LONG)
        copy_region = method(context, 46, None, PTR, UINT, UINT, UINT, UINT, PTR, UINT, PTR)
        map_read = method(context, 14, wt.LONG, PTR, UINT, UINT, UINT, PTR)
        unmap = method(context, 15, None, PTR, UINT)
        counter, frequency = ct.c_int64(), ct.c_int64()
        ct.windll.kernel32.QueryPerformanceFrequency(ct.byref(frequency))
        ct.windll.kernel32.QueryPerformanceCounter(ct.byref(counter))
        utc_offset = time.time_ns() / 1e6 - counter.value * 1000 / frequency.value
        total_frames = 0
        end = time.monotonic() + 7
        while time.monotonic() < end:
            info, resource = FrameInfo(), PTR()
            status = acquire(duplication, 250, ct.byref(info), ct.byref(resource))
            if status & 0xffffffff == WAIT_TIMEOUT:
                continue
            check(status, "AcquireNextFrame")
            with ExitStack() as frame:
                frame.callback(lambda: check(release_frame(duplication), "ReleaseFrame"))
                own(frame, resource)
                if not info.present:  # only the cursor changed
                    continue
                surface = query(frame, resource, "6f15aaf2-d208-4e89-9ab4-489535d34f9c")
                for i, box in enumerate(boxes):
                    copy_region(context, texture, 0, i, 0, 0, surface, 0, ct.byref(box))
                mapped = Mapped()
                check(map_read(context, texture, 0, 1, 0, ct.byref(mapped)), "Map")
                frame.callback(unmap, context, texture, 0)
                colors = (UINT * len(points)).from_address(mapped.data)
                samples.append([utc_offset + info.present * 1000 / frequency.value,
                                *(color & 255 for color in colors)])
                total_frames += info.frames
        print(f"{desc.name}: sampled {len(samples)} of {total_frames} presented frames", file=sys.stderr)

