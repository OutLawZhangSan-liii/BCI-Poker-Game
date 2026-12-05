using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal sealed class Target : NativeWindow, IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Paint {
        public IntPtr dc; public int erase; public Rect rect; public int restore, update;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst=32)] public byte[] reserved;
    }
    [DllImport("user32.dll")] private static extern IntPtr BeginPaint(IntPtr hwnd, out Paint paint);
    [DllImport("user32.dll")] private static extern bool EndPaint(IntPtr hwnd, ref Paint paint);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern int FillRect(IntPtr dc, ref Rect r, IntPtr brush);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateSolidBrush(int rgb);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr h);
    private static readonly IntPtr[] brushes = new IntPtr[256];
    private int level = 131, cross, stroke;
    private readonly IntPtr frameDc;
    public Target(IntPtr parent, int side) {
        CreateHandle(new CreateParams { Parent = parent, Caption = "DrivingTarget" + side,
            Style = 0x40000000 | 0x10000000 | 0x08000000, ExStyle = 0x08000000, Width = 1, Height = 1 });
        frameDc = GetDC(Handle);
        if (frameDc == IntPtr.Zero) throw new InvalidOperationException("No stimulus DC");
    }
    public void Move(int x, int y, int w, int h, int crossSize, int strokeWidth) {
        cross = crossSize; stroke = strokeWidth;
        SetWindowPos(Handle, IntPtr.Zero, x, y, w, h, 0x0010);
    }
    private static IntPtr Brush(int gray) {
        if (brushes[gray] == IntPtr.Zero) brushes[gray] = CreateSolidBrush(gray * 0x010101);
        return brushes[gray];
    }
    private void Draw(IntPtr dc) {
        Rect rect;
        if (!GetClientRect(Handle, out rect)) return;
        FillRect(dc, ref rect, Brush(level));
        int x = rect.right / 2, y = rect.bottom / 2;
        Rect h = new Rect { left=x-cross/2, right=x-cross/2+cross, top=y-stroke/2, bottom=y-stroke/2+stroke };
        Rect v = new Rect { left=x-stroke/2, right=x-stroke/2+stroke, top=y-cross/2, bottom=y-cross/2+cross };
        FillRect(dc, ref h, Brush(21)); FillRect(dc, ref v, Brush(21));
    }
    protected override void WndProc(ref Message msg) {
        if (msg.Msg == 0x0F) {
            Paint paint;
            IntPtr dc = BeginPaint(msg.HWnd, out paint);
            if (dc != IntPtr.Zero) { Draw(dc); EndPaint(msg.HWnd, ref paint); }
        } else if (msg.Msg == 0x0318) { Draw(msg.WParam); } // WM_PRINTCLIENT
        else if (msg.Msg == 0x14) msg.Result = (IntPtr)1;
        else if (msg.Msg == 0x84) msg.Result = (IntPtr)(-1); // pass pointer hit tests to the game
        else base.WndProc(ref msg);
    }
    public void Frame(double seconds, double hz, int[] levels) {
        double cycles = seconds * hz;
        double offset = (cycles - Math.Floor(cycles)) * (levels.Length - 1);
        int i = (int)offset;
        level = (int)Math.Floor(levels[i] + (levels[i+1] - levels[i]) * (offset-i) + .5);
        Draw(frameDc);
    }
    public void Dispose() { if (Handle != IntPtr.Zero) { ReleaseDC(Handle, frameDc); DestroyHandle(); } }
    public static void FreeBrushes() { foreach (var brush in brushes) if (brush != IntPtr.Zero) DeleteObject(brush); }
}

internal static class DrivingTargets
{
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("dwmapi.dll")] private static extern int DwmFlush();
    [DllImport("gdi32.dll")] private static extern bool GdiFlush();
    [DllImport("kernel32.dll")] private static extern void GetSystemTimePreciseAsFileTime(out long value);
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint ms);
    private static readonly ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
    private static volatile bool closed;
    private static double Number(string value) { return double.Parse(value, CultureInfo.InvariantCulture); }

    // Only geometry and lifetime arrive through stdin. Both squares use the same QPC sample.
    [STAThread] private static int Main(string[] args) {
        try {
            SetThreadDpiAwarenessContext((IntPtr)(-4)); // PER_MONITOR_AWARE_V2, client bounds in physical pixels
            IntPtr owner = new IntPtr(long.Parse(args[0], CultureInfo.InvariantCulture));
            double[] hz = { Number(args[1]), Number(args[2]) };
            int[] levels = Array.ConvertAll(args[3].Split(','), int.Parse);
            if (!IsWindow(owner)) return 2;
            var input = new Thread(() => {
                try { string line; while ((line = Console.ReadLine()) != null) commands.Enqueue(line); }
                finally { closed = true; }
            }) { IsBackground = true };
            input.Start();
            // Brief drawing bursts should preempt an overloaded game renderer. No realtime priority.
            Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal;
            Thread.CurrentThread.Priority = ThreadPriority.AboveNormal;
            using (var left = new Target(owner, 0))
            using (var right = new Target(owner, 1)) {
                var watch = Stopwatch.StartNew();
                long utc; GetSystemTimePreciseAsFileTime(out utc);
                double utcAnchor = (utc - 116444736000000000L) / 10000.0 - watch.Elapsed.TotalMilliseconds;
                double start = -1, refresh = 60;
                bool placed = false;
                timeBeginPeriod(1);
                try {
                    while (!closed && IsWindow(owner)) {
                        Application.DoEvents();
                        string line;
                        while (commands.TryDequeue(out line)) {
                            if (line == "stop") return 0;
                            var p = line.Split(' ');
                            if (p.Length != 12 || p[0] != "bounds") return 3;
                            int[] n = Array.ConvertAll(p, s => s == "bounds" ? 0 : int.Parse(s, CultureInfo.InvariantCulture));
                            left.Move(n[1], n[2], n[3], n[4], n[9], n[10]);
                            right.Move(n[5], n[6], n[7], n[8], n[9], n[10]);
                            refresh = Math.Max(24, Math.Min(500, n[11])); placed = true;
                        }
                        if (!placed) { Thread.Sleep(1); continue; }
                        double now = watch.Elapsed.TotalMilliseconds;
                        bool first = start < 0;
                        if (first) start = now;
                        double seconds = (now - start) / 1000;
                        left.Frame(seconds, hz[0], levels); right.Frame(seconds, hz[1], levels);
                        GdiFlush();
                        if (first) { Console.WriteLine((utcAnchor + start).ToString("R", CultureInfo.InvariantCulture)); Console.Out.Flush(); }
                        // DWM supplies display pacing when available. Where it returns immediately,
                        // wait on the monotonic clock instead of free-running or replaying missed frames.
                        int status = DwmFlush();
                        if (status < 0 || watch.Elapsed.TotalMilliseconds - now < 1) {
                            double period = 1000 / refresh;
                            double next = start + (Math.Floor((now-start)/period) + 1) * period;
                            while (!closed && watch.Elapsed.TotalMilliseconds < next) Thread.Sleep(1);
                        }
                    }
                } finally { timeEndPeriod(1); }
            }
            return 0;
        } catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        finally { Target.FreeBrushes(); }
    }
}
