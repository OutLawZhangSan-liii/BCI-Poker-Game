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
    private struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Paint {
        public IntPtr dc; public int erase; public Rect rect; public int restore, update;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst=32)] public byte[] reserved;
    }
    [DllImport("user32.dll")] private static extern IntPtr BeginPaint(IntPtr hwnd, out Paint paint);
    [DllImport("user32.dll")] private static extern bool EndPaint(IntPtr hwnd, ref Paint paint);
    [DllImport("user32.dll")] private static extern bool FillRect(IntPtr dc, ref Rect r, IntPtr brush);
    [DllImport("gdi32.dll")] private static extern bool FillRgn(IntPtr dc, IntPtr region, IntPtr brush);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(IntPtr hwnd, IntPtr region, bool redraw);
    [DllImport("gdi32.dll")] private static extern IntPtr CreatePolygonRgn(Point[] points, int count, int fillMode);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);
    [DllImport("gdi32.dll")] private static extern int CombineRgn(IntPtr dest, IntPtr first, IntPtr second, int mode);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateSolidBrush(int rgb);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr h);

    private static readonly Point[] outline = LoadOutline();
    private static readonly IntPtr[] brushes = new IntPtr[256];
    private readonly IntPtr frameDc;
    private readonly bool pointsRight;
    private IntPtr ink;
    private int width, height, cross, stroke, level = 131;
    private Rect horizontal, vertical;

    private static Point[] LoadOutline() {
        using (var reader = new System.IO.StreamReader(typeof(Target).Assembly.GetManifestResourceStream("DrivingArrow"))) {
            return Array.ConvertAll(reader.ReadToEnd().Split((char[])null, StringSplitOptions.RemoveEmptyEntries), token => {
                string[] pair = token.Split(',');
                return new Point { x = int.Parse(pair[0], CultureInfo.InvariantCulture), y = int.Parse(pair[1], CultureInfo.InvariantCulture) };
            });
        }
    }
    public Target(IntPtr parent, int side) {
        pointsRight = side == 1;
        CreateHandle(new CreateParams { Parent = parent, Caption = "DrivingTarget" + side,
            Style = 0x40000000 | 0x10000000 | 0x08000000, ExStyle = 0x08000000, Width = 1, Height = 1 });
        frameDc = GetDC(Handle);
        if (frameDc == IntPtr.Zero) throw new InvalidOperationException("No stimulus DC");
    }
    private static void CutOut(IntPtr region, Rect rect) {
        IntPtr cut = CreateRectRgn(rect.left, rect.top, rect.right, rect.bottom);
        try {
            if (cut == IntPtr.Zero || CombineRgn(region, region, cut, 4) == 0) throw new InvalidOperationException("Cannot mask fixation");
        } finally { if (cut != IntPtr.Zero) DeleteObject(cut); }
    }
    private void CacheShape(int w, int h, int crossSize, int strokeWidth) {
        var points = Array.ConvertAll(outline, p => new Point {
            x = ((pointsRight ? 100-p.x : p.x) * w + 50) / 100, y = (p.y * h + 50) / 100
        });
        int x = w/2, y = h/2;
        horizontal = new Rect { left=x-crossSize/2, right=x-crossSize/2+crossSize, top=y-strokeWidth/2, bottom=y-strokeWidth/2+strokeWidth };
        vertical = new Rect { left=x-strokeWidth/2, right=x-strokeWidth/2+strokeWidth, top=y-crossSize/2, bottom=y-crossSize/2+crossSize };
        IntPtr shape = CreatePolygonRgn(points, points.Length, 1);
        IntPtr next = CreateRectRgn(0, 0, 0, 0);
        try {
            if (shape == IntPtr.Zero || next == IntPtr.Zero || CombineRgn(next, shape, IntPtr.Zero, 5) == 0)
                throw new InvalidOperationException("Cannot create driving arrow");
            CutOut(next, horizontal); CutOut(next, vertical);
            if (SetWindowRgn(Handle, shape, true) == 0) throw new InvalidOperationException("Cannot place driving arrow");
            shape = IntPtr.Zero; // Windows now owns the window region.
            if (ink != IntPtr.Zero) DeleteObject(ink);
            ink = next;
            next = IntPtr.Zero;
            width = w; height = h; cross = crossSize; stroke = strokeWidth;
        } finally {
            if (shape != IntPtr.Zero) DeleteObject(shape);
            if (next != IntPtr.Zero) DeleteObject(next);
        }
    }
    public void Move(int x, int y, int w, int h, int crossSize, int strokeWidth) {
        if (w != width || h != height || cross != crossSize || stroke != strokeWidth)
            CacheShape(w, h, crossSize, strokeWidth);
        SetWindowPos(Handle, IntPtr.Zero, x, y, w, h, 0x0010);
        Draw(frameDc);
    }
    private static IntPtr Brush(int gray) {
        if (brushes[gray] == IntPtr.Zero) {
            brushes[gray] = CreateSolidBrush(gray * 0x010101);
            if (brushes[gray] == IntPtr.Zero) throw new InvalidOperationException("No stimulus brush");
        }
        return brushes[gray];
    }
    public static void PrepareBrushes(int[] levels) {
        int min = 255, max = 0;
        foreach (int gray in levels) { min = Math.Min(min, gray); max = Math.Max(max, gray); }
        for (int gray = min; gray <= max; gray++) Brush(gray);
        Brush(21); Brush(131);
    }
    private void Draw(IntPtr dc) {
        if (ink == IntPtr.Zero) return;
        FillRgn(dc, ink, Brush(level));
        FillRect(dc, ref horizontal, Brush(21)); FillRect(dc, ref vertical, Brush(21));
    }
    protected override void WndProc(ref Message msg) {
        if (msg.Msg == 0x0F) {
            Paint paint;
            IntPtr dc = BeginPaint(msg.HWnd, out paint);
            if (dc != IntPtr.Zero) { Draw(dc); EndPaint(msg.HWnd, ref paint); }
        } else if (msg.Msg == 0x0318) { Draw(msg.WParam); }
        else if (msg.Msg == 0x14) msg.Result = (IntPtr)1;
        else if (msg.Msg == 0x84) msg.Result = (IntPtr)(-1);
        else base.WndProc(ref msg);
    }
    public void Frame(double seconds, double hz, int[] levels) {
        double cycles = seconds * hz;
        double offset = (cycles - Math.Floor(cycles)) * (levels.Length - 1);
        int i = (int)offset;
        int gray = (int)Math.Floor(levels[i] + (levels[i+1] - levels[i]) * (offset-i) + .5);
        if (gray == level) return;
        level = gray;
        FillRgn(frameDc, ink, brushes[gray]);
    }
    public void Dispose() {
        if (Handle != IntPtr.Zero) { ReleaseDC(Handle, frameDc); DestroyHandle(); }
        if (ink != IntPtr.Zero) DeleteObject(ink);
    }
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

    // Only geometry and lifetime arrive through stdin. Both arrows use the same QPC sample.
    [STAThread] private static int Main(string[] args) {
        try {
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            SetThreadDpiAwarenessContext((IntPtr)(-4)); // PER_MONITOR_AWARE_V2, client bounds in physical pixels
            IntPtr owner = new IntPtr(long.Parse(args[0], CultureInfo.InvariantCulture));
            double[] hz = { Number(args[1]), Number(args[2]) };
            int[] levels = Array.ConvertAll(args[3].Split(','), int.Parse);
            if (!IsWindow(owner)) return 2;
            var input = new Thread(() => {
                try { string line; while ((line = Console.ReadLine()) != null) commands.Enqueue(line); }
                finally { closed = true; }
            }) { IsBackground = true };
            Target.PrepareBrushes(levels);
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
