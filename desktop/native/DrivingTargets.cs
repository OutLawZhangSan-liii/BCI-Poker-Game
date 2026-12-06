using System;
using System.Collections.Concurrent;
using System.ComponentModel;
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
    [DllImport("user32.dll", SetLastError=true)] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(IntPtr hwnd, IntPtr region, bool redraw);
    [DllImport("gdi32.dll")] private static extern IntPtr CreatePolygonRgn(Point[] points, int count, int fillMode);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);
    [DllImport("gdi32.dll")] private static extern int CombineRgn(IntPtr dest, IntPtr first, IntPtr second, int mode);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateSolidBrush(int rgb);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr h);

    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", SetLastError=true)] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern bool GetLayeredWindowAttributes(IntPtr window, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")] private static extern bool SetLayeredWindowAttributes(IntPtr window, uint key, byte alpha, uint flags);

    private readonly IntPtr owner;
    private static readonly Point[] outline = LoadOutline();
    private static readonly IntPtr[] brushes = new IntPtr[256];
    private readonly IntPtr frameDc;
    private readonly int targetIndex;
    private readonly byte ownerAlpha;
    private readonly IntPtr inkBrush;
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
    public Target(IntPtr parent, int side, bool light) {
        owner = parent;
        targetIndex = side;
        // Cross-process ownership can be refused by Windows (ERROR_ACCESS_DENIED).
        // Create only our own windows. The game HWND is a read-only placement reference.
        CreateHandle(new CreateParams { Caption = (light ? "DrivingTarget" : "DrivingBase") + side + "-" + parent.ToInt64().ToString(CultureInfo.InvariantCulture),
            // NOACTIVATE | TOOLWINDOW | LAYERED | TRANSPARENT keeps focus and input with the game.
            Style = unchecked((int)0x80000000), ExStyle = 0x080800A0, Width = 1, Height = 1 });
        byte alpha; uint key, flags;
        if (!GetLayeredWindowAttributes(parent, out key, out alpha, out flags) || (flags & 2) == 0) alpha = 255;
        ownerAlpha = alpha;
        inkBrush = Brush(light ? 255 : 0);
        SetAlpha(light ? LightAlpha(level) : BaseAlpha(level));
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
        IntPtr shape = targetIndex == 2 ? CreateRectRgn(0, 0, w, h) :
            CreatePolygonRgn(Array.ConvertAll(outline, p => new Point {
                x = ((targetIndex == 1 ? 100-p.x : p.x) * w + 50) / 100, y = (p.y * h + 50) / 100
            }), outline.Length, 1);
        int x = w/2, y = h/2;
        horizontal = new Rect { left=x-crossSize/2, right=x-crossSize/2+crossSize, top=y-strokeWidth/2, bottom=y-strokeWidth/2+strokeWidth };
        vertical = new Rect { left=x-strokeWidth/2, right=x-strokeWidth/2+strokeWidth, top=y-crossSize/2, bottom=y-crossSize/2+crossSize };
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
        var origin = new Point { x = x, y = y };
        if (!ClientToScreen(owner, ref origin) ||
            !SetWindowPos(Handle, IntPtr.Zero, origin.x, origin.y, w, h, 0x0010 | 0x0040 | 0x0200 | 0x0004))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot position driving arrow");
        Draw(frameDc);
    }
    public static void PlaceAboveGame(IntPtr game, Target[] frontToBack, bool first) {
        // Keep the white surfaces in front of their black backings. A different
        // foreground application stays in front if the renderer stalls on blur.
        if (!first && GetForegroundWindow() != game) return;
        const uint previous = 3; // GW_HWNDPREV
        var above = GetWindow(game, previous);
        int index = frontToBack.Length - 1;
        while (index >= 0 && above == frontToBack[index].Handle) {
            above = GetWindow(above, previous);
            index--;
        }
        if (index < 0) return;
        const uint flags = 0x0001 | 0x0002 | 0x0010 | 0x0200;
        IntPtr after = IntPtr.Zero;
        foreach (var layer in frontToBack) {
            if (!SetWindowPos(layer.Handle, after, 0, 0, 0, 0, flags))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Cannot stack driving arrow");
            after = layer.Handle;
        }
    }
    private static IntPtr Brush(int gray) {
        if (brushes[gray] == IntPtr.Zero) {
            brushes[gray] = CreateSolidBrush(gray * 0x010101);
            if (brushes[gray] == IntPtr.Zero) throw new InvalidOperationException("No stimulus brush");
        }
        return brushes[gray];
    }
    private byte LightAlpha(int gray) { return (byte)((gray * ownerAlpha + 127) / 255); }
    private byte BaseAlpha(int gray) {
        if (ownerAlpha == 255) return 255;
        // With a translucent owner the total opacity of the stacked pair must be
        // ownerAlpha. Solve a = white + black * (1 - white) in normalized units.
        return (byte)Math.Round(255.0 * ownerAlpha * (255 - gray) / (255 * 255 - ownerAlpha * gray));
    }
    private void SetAlpha(byte alpha) {
        if (!SetLayeredWindowAttributes(Handle, 0, alpha, 2))
            throw new InvalidOperationException("Cannot compose driving arrow");
    }
    private void Draw(IntPtr dc) {
        if (ink == IntPtr.Zero) return;
        FillRgn(dc, ink, inkBrush);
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
    public void Frame(double seconds, double hz, int[] levels, Target backing) {
        double cycles = seconds * hz;
        double offset = (cycles - Math.Floor(cycles)) * (levels.Length - 1);
        int i = (int)offset;
        int gray = (int)Math.Floor(levels[i] + (levels[i+1] - levels[i]) * (offset-i) + .5);
        if (gray == level) return;
        level = gray;
        if (ownerAlpha == 0) return;
        if (ownerAlpha < 255) backing.SetAlpha(BaseAlpha(gray));
        SetAlpha(LightAlpha(gray));
    }
    public void Dispose() {
        if (Handle != IntPtr.Zero) { ReleaseDC(Handle, frameDc); DestroyHandle(); }
        if (ink != IntPtr.Zero) DeleteObject(ink);
    }
    public static void FreeBrushes() { foreach (var brush in brushes) if (brush != IntPtr.Zero) DeleteObject(brush); }
}

// Wait on the display output that contains the game. No Direct3D device or swap chain.
internal sealed class DisplayVBlank : IDisposable
{
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct OpenOutput {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string deviceName;
        public uint adapter, luidLow;
        public int luidHigh;
        public uint source;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct WaitRequest { public uint adapter, device, source; }
    [DllImport("gdi32.dll", ExactSpelling=true)]
    private static extern int D3DKMTOpenAdapterFromGdiDisplayName(ref OpenOutput output);
    [DllImport("gdi32.dll")] private static extern int D3DKMTWaitForVerticalBlankEvent(ref WaitRequest request);
    [DllImport("gdi32.dll")] private static extern int D3DKMTCloseAdapter(ref uint adapter);

    private long waitStarted;
    private readonly System.Threading.Timer watchdog;
    public DisplayVBlank() {
        watchdog = new System.Threading.Timer(CheckWait, null, 1000, 1000);
    }
    private void CheckWait(object unused) {
        long since = Interlocked.Read(ref waitStarted);
        if (since != 0 && Stopwatch.GetTimestamp() - since > 2 * Stopwatch.Frequency &&
            Interlocked.Read(ref waitStarted) == since) {
            // A display can go to sleep inside the blocking driver call. Exiting the
            // helper releases the windows and lets the game pause even with live EEG.
            Console.Error.WriteLine("显示器垂直同步超时");
            Environment.Exit(1);
        }
    }
    private string deviceName;
    private WaitRequest request;
    public void SelectOutput(IntPtr owner) {
        string name = Screen.FromHandle(owner).DeviceName;
        if (name == deviceName) return;
        var output = new OpenOutput { deviceName = name };
        int status = D3DKMTOpenAdapterFromGdiDisplayName(ref output);
        if (status != 0) throw Error("无法打开显示输出", name, status);
        CloseOutput();
        request = new WaitRequest { adapter = output.adapter, source = output.source };
        deviceName = name;
    }
    public void Wait() {
        Interlocked.Exchange(ref waitStarted, Stopwatch.GetTimestamp());
        int status = D3DKMTWaitForVerticalBlankEvent(ref request);
        Interlocked.Exchange(ref waitStarted, 0);
        if (status != 0) throw Error("等待垂直同步失败", deviceName, status);
    }
    private static InvalidOperationException Error(string message, string name, int status) {
        return new InvalidOperationException(message + " " + name + " (0x" + status.ToString("X8") + ")");
    }
    private void CloseOutput() {
        if (request.adapter != 0) D3DKMTCloseAdapter(ref request.adapter);
        request = new WaitRequest();
        deviceName = null;
    }
    public void Dispose() { watchdog.Dispose(); CloseOutput(); }
}


internal static class DrivingTargets
{
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hwnd);
    [DllImport("gdi32.dll")] private static extern bool GdiFlush();
    [DllImport("kernel32.dll")] private static extern void GetSystemTimePreciseAsFileTime(out long value);
    private static readonly ConcurrentQueue<string> commands = new ConcurrentQueue<string>();
    private static volatile bool closed;
    private static double Number(string value) { return double.Parse(value, CultureInfo.InvariantCulture); }

    // Only geometry and lifetime arrive through stdin. All targets use the same QPC sample.
    [STAThread] private static int Main(string[] args) {
        try {
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            SetThreadDpiAwarenessContext((IntPtr)(-4)); // PER_MONITOR_AWARE_V2, client bounds in physical pixels
            IntPtr owner = new IntPtr(long.Parse(args[0], CultureInfo.InvariantCulture));
            double[] hz = { Number(args[1]), Number(args[2]), Number(args[3]) };
            int[] levels = Array.ConvertAll(args[4].Split(','), int.Parse);
            if (!IsWindow(owner)) return 2;
            var input = new Thread(() => {
                try { string line; while ((line = Console.ReadLine()) != null) commands.Enqueue(line); }
                finally { closed = true; }
            }) { IsBackground = true };
            input.Start();
            // Brief drawing bursts should preempt an overloaded game renderer. No realtime priority.
            Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal;
            Thread.CurrentThread.Priority = ThreadPriority.AboveNormal;
            using (var display = new DisplayVBlank())
            using (var leftBase = new Target(owner, 0, false))
            using (var rightBase = new Target(owner, 1, false))
            using (var centerBase = new Target(owner, 2, false))
            using (var left = new Target(owner, 0, true))
            using (var right = new Target(owner, 1, true))
            using (var center = new Target(owner, 2, true)) {
                var lights = new[] { left, right, center };
                var bases = new[] { leftBase, rightBase, centerBase };
                var layers = new[] { left, right, center, leftBase, rightBase, centerBase };
                var watch = Stopwatch.StartNew();
                long utc; GetSystemTimePreciseAsFileTime(out utc);
                double utcAnchor = (utc - 116444736000000000L) / 10000.0 - watch.Elapsed.TotalMilliseconds;
                double start = -1, nextStackCheck = 0;
                bool placed = false;
                while (!closed && IsWindow(owner)) {
                    Application.DoEvents();
                    string line;
                    while (commands.TryDequeue(out line)) {
                        if (line == "stop") return 0;
                        var p = line.Split(' ');
                        int crossIndex = 1 + 4 * hz.Length;
                        if (p.Length != crossIndex + 3 || p[0] != "bounds") return 3;
                        int[] n = Array.ConvertAll(p, s => s == "bounds" ? 0 : int.Parse(s, CultureInfo.InvariantCulture));
                        for (int layer = 0; layer < layers.Length; layer++) {
                            int i = 1 + 4 * (layer % hz.Length);
                            layers[layer].Move(n[i], n[i+1], n[i+2], n[i+3], n[crossIndex], n[crossIndex+1]);
                        }
                        display.SelectOutput(owner);
                        placed = true; nextStackCheck = 0;
                    }
                    if (!placed) { Thread.Sleep(1); continue; }
                    double now = watch.Elapsed.TotalMilliseconds;
                    if (now >= nextStackCheck) {
                        Target.PlaceAboveGame(owner, layers, start < 0);
                        nextStackCheck = now + 100;
                    }
                    // One hardware refresh event drives all targets. Use elapsed time so
                    // a delayed draw advances to the current phase without replaying old frames.
                    display.Wait();
                    now = watch.Elapsed.TotalMilliseconds;
                    bool first = start < 0;
                    if (first) start = now;
                    double seconds = (now - start) / 1000;
                    for (int i = 0; i < lights.Length; i++) lights[i].Frame(seconds, hz[i], levels, bases[i]);
                    GdiFlush();
                    if (first) { Console.WriteLine((utcAnchor + start).ToString("R", CultureInfo.InvariantCulture)); Console.Out.Flush(); }
                }
            }
            return 0;
        } catch (Win32Exception e) { Console.Error.WriteLine("Win32 " + e.NativeErrorCode + ": " + e.Message); return 1; }
        catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        finally { Target.FreeBrushes(); }
    }
}
