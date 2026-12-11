// Sammy's drawing hand. A picture is turned into brush strokes (outline each colour area, then colour it in) and the strokes
// are sent to Paint as a synthetic PEN, which Windows tracks separately from the mouse: the user's cursor does not move.
// Sammy's own light-blue pointer is a click-through window that follows the pen. Compiled by penDraw.ps1 (C# 5 only).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// ── what to draw (pure: needs no screen) ────────────────────────────────────
public class Pass { public int Size; public List<Point[]> Strokes = new List<Point[]>(); }
public class Layer { public string Name; public Color Rgb; public int Pixels; public List<Pass> Passes = new List<Pass>(); }

public class Plan {
  public int Width, Height;
  public List<Layer> Layers = new List<Layer>();
  public int[] Target;                       // per pixel: layer index, or -1 for blank canvas
  public long Length;                        // total pen travel on the canvas, in pixels
  public int Strokes;

  static readonly string[] Names = { "Black", "Grey", "Dark red", "Red", "Orange", "Yellow", "Green", "Turquoise", "Indigo", "Purple",
    "White", "Light grey", "Brown", "Rose", "Gold", "Light yellow", "Lime", "Light turquoise", "Blue-grey", "Lavender" };
  static readonly int[] Rgbs = { 0x000000, 0x7F7F7F, 0x880015, 0xED1C24, 0xFF7F27, 0xFFF200, 0x22B14C, 0x00A2E8, 0x3F48CC, 0xA349A4,
    0xFFFFFF, 0xC3C3C3, 0xB97A57, 0xFFAEC9, 0xFFC90E, 0xEFE4B0, 0xB5E61D, 0x99D9EA, 0x7092BE, 0xC8BFE7 };
  const int White = 10;

  static double[] Lab(int r, int g, int b) {
    double R = Lin(r), G = Lin(g), B = Lin(b);
    double x = F((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047), y = F(R * 0.2126 + G * 0.7152 + B * 0.0722), z = F((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
    return new double[] { 116 * y - 16, 500 * (x - y), 200 * (y - z) };
  }
  static double Lin(int c) { double v = c / 255.0; return v <= 0.04045 ? v / 12.92 : Math.Pow((v + 0.055) / 1.055, 2.4); }
  static double F(double t) { return t > 0.008856 ? Math.Pow(t, 1.0 / 3) : 7.787 * t + 16.0 / 116; }

  static int Nearest(double[] c, double[][] labs) {
    if (c[0] > 93 && Math.Abs(c[1]) < 8 && Math.Abs(c[2]) < 8) return White;     // pale backgrounds stay blank paper
    int best = 0; double bd = double.MaxValue;
    for (int i = 0; i < labs.Length; i++) {
      double dl = c[0] - labs[i][0], da = c[1] - labs[i][1], db = c[2] - labs[i][2];
      double d = dl * dl + da * da + db * db;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  public static Plan From(string file, int maxSide) {
    var plan = new Plan();
    Bitmap art;
    using (var src = new Bitmap(file)) {
      double k = (double)maxSide / Math.Max(src.Width, src.Height);
      plan.Width = Math.Max(40, (int)Math.Round(src.Width * k)); plan.Height = Math.Max(40, (int)Math.Round(src.Height * k));
      art = new Bitmap(plan.Width, plan.Height, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(art)) { g.Clear(Color.White); g.InterpolationMode = InterpolationMode.HighQualityBicubic; g.PixelOffsetMode = PixelOffsetMode.HighQuality; g.DrawImage(src, 0, 0, plan.Width, plan.Height); }
    }
    int W = plan.Width, H = plan.Height;
    var labs = new double[Rgbs.Length][];
    for (int i = 0; i < Rgbs.Length; i++) labs[i] = Lab(Rgbs[i] >> 16 & 255, Rgbs[i] >> 8 & 255, Rgbs[i] & 255);
    var idx = new int[W * H];
    var seen = new Dictionary<int, int>();
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) {
      Color c = art.GetPixel(x, y); int key = (c.R >> 2) << 12 | (c.G >> 2) << 6 | (c.B >> 2); int n;
      if (!seen.TryGetValue(key, out n)) { n = Nearest(Lab(c.R, c.G, c.B), labs); seen[key] = n; }
      idx[y * W + x] = n;
    }
    art.Dispose();
    idx = Smooth(Smooth(idx, W, H), W, H);                       // removes the 1 px blends along every edge

    var count = new int[Rgbs.Length];
    foreach (int v in idx) count[v]++;
    var order = new List<int>();
    for (int i = 0; i < Rgbs.Length; i++) if (i != White && count[i] >= Math.Max(60, W * H / 1000)) order.Add(i);
    // big areas first; black last so that its edges stay crisp
    order.Sort(delegate(int a, int b) { if (a == 0) return 1; if (b == 0) return -1; return count[b].CompareTo(count[a]); });

    plan.Target = new int[W * H];
    for (int p = 0; p < W * H; p++) plan.Target[p] = order.IndexOf(idx[p]);
    for (int li = 0; li < order.Count; li++) {
      int color = order[li];
      var mask = new bool[W * H];
      for (int p = 0; p < W * H; p++) mask[p] = idx[p] == color;
      var layer = new Layer { Name = Names[color], Rgb = Color.FromArgb(255, Rgbs[color] >> 16 & 255, Rgbs[color] >> 8 & 255, Rgbs[color] & 255), Pixels = count[color] };
      var dist = Distance(mask, W, H);
      var done = new bool[W * H];

      var outline = new Pass { Size = 4 };                       // 5 px line
      foreach (int depth in new int[] { 3, 7 }) outline.Strokes.AddRange(Contours(dist, W, H, depth));
      foreach (var s in outline.Strokes) Cover(done, W, H, s, 2.5);
      var fill = new Pass { Size = 16 };                         // 17 px brush
      fill.Strokes.AddRange(Rows(delegate(int p) { return dist[p] >= 9; }, W, H, 13, 1));
      foreach (var s in fill.Strokes) Cover(done, W, H, s, 8.5);
      var fine = new Pass { Size = 2 };                          // 3 px: thin lines and slivers the others cannot reach
      fine.Strokes.AddRange(Rows(delegate(int p) { return mask[p] && !done[p] && dist[p] >= 1; }, W, H, 2, 4));
      foreach (var pass in new Pass[] { outline, fill, fine }) if (pass.Strokes.Count > 0) layer.Passes.Add(pass);
      foreach (var pass in layer.Passes) foreach (var s in pass.Strokes) {
        plan.Strokes++;
        for (int i = 1; i < s.Length; i++) plan.Length += (long)Math.Sqrt(Math.Pow(s[i].X - s[i - 1].X, 2) + Math.Pow(s[i].Y - s[i - 1].Y, 2));
      }
      plan.Layers.Add(layer);
    }
    return plan;
  }

  static int[] Smooth(int[] a, int W, int H) {
    var o = (int[])a.Clone(); var n = new int[Rgbs.Length];
    for (int y = 1; y < H - 1; y++) for (int x = 1; x < W - 1; x++) {
      int p = y * W + x, same = 0;
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) if (a[p + dy * W + dx] == a[p]) same++;
      if (same >= 4) continue;
      Array.Clear(n, 0, n.Length); int best = a[p];
      for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) { int v = a[p + dy * W + dx]; if (++n[v] > n[best]) best = v; }
      o[p] = best;
    }
    return o;
  }

  // distance (in pixels, roughly) from each pixel of the area to its edge; 0 outside
  static double[] Distance(bool[] mask, int W, int H) {
    var d = new double[W * H];
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) { int p = y * W + x; d[p] = !mask[p] ? 0 : (x == 0 || y == 0 || x == W - 1 || y == H - 1) ? 1 : 1e9; }
    for (int y = 1; y < H - 1; y++) for (int x = 1; x < W - 1; x++) { int p = y * W + x; if (d[p] > 0) d[p] = Math.Min(d[p], Math.Min(Math.Min(d[p - 1] + 1, d[p - W] + 1), Math.Min(d[p - W - 1] + 1.4, d[p - W + 1] + 1.4))); }
    for (int y = H - 2; y > 0; y--) for (int x = W - 2; x > 0; x--) { int p = y * W + x; if (d[p] > 0) d[p] = Math.Min(d[p], Math.Min(Math.Min(d[p + 1] + 1, d[p + W] + 1), Math.Min(d[p + W + 1] + 1.4, d[p + W - 1] + 1.4))); }
    return d;
  }

  // the line running `depth` pixels inside the edge, followed as continuous strokes
  static List<Point[]> Contours(double[] dist, int W, int H, int depth) {
    var edge = new bool[W * H];
    for (int y = 1; y < H - 1; y++) for (int x = 1; x < W - 1; x++) {
      int p = y * W + x;
      edge[p] = dist[p] >= depth && (dist[p - 1] < depth || dist[p + 1] < depth || dist[p - W] < depth || dist[p + W] < depth);
    }
    int[] dx = { 1, 0, -1, 0, 1, -1, -1, 1 }, dy = { 0, 1, 0, -1, 1, 1, -1, -1 };
    var outList = new List<Point[]>();
    for (int y0 = 1; y0 < H - 1; y0++) for (int x0 = 1; x0 < W - 1; x0++) {
      if (!edge[y0 * W + x0]) continue;
      var path = new List<Point>(); int x = x0, y = y0;
      while (true) {
        path.Add(new Point(x, y)); edge[y * W + x] = false;
        bool moved = false;
        for (int k = 0; k < 8 && !moved; k++) { int nx = x + dx[k], ny = y + dy[k]; if (edge[ny * W + nx]) { x = nx; y = ny; moved = true; } }
        if (!moved) break;
      }
      if (path.Count < 6) continue;
      var first = path[0]; var last = path[path.Count - 1];
      if (Math.Abs(first.X - last.X) <= 2 && Math.Abs(first.Y - last.Y) <= 2) path.Add(first);
      var thin = new List<Point>();
      for (int i = 0; i < path.Count; i += 4) thin.Add(path[i]);
      if (thin[thin.Count - 1] != path[path.Count - 1]) thin.Add(path[path.Count - 1]);
      outList.Add(thin.ToArray());
    }
    return outList;
  }

  // back-and-forth colouring: horizontal runs of the wanted pixels
  static List<Point[]> Rows(Predicate<int> want, int W, int H, int step, int minRun) {
    var list = new List<Point[]>(); bool back = false;
    int first = -1;
    for (int y = 0; y < H && first < 0; y++) for (int x = 0; x < W; x++) if (want(y * W + x)) { first = y; break; }
    if (first < 0) return list;
    for (int y = first; y < H; y += step) {
      var row = new List<Point[]>(); int start = -1;
      for (int x = 0; x <= W; x++) {
        bool on = x < W && want(y * W + x);
        if (on && start < 0) start = x;
        if (!on && start >= 0) { if (x - start >= minRun) row.Add(new Point[] { new Point(start, y), new Point(x - 1, y) }); start = -1; }
      }
      if (back) { row.Reverse(); for (int i = 0; i < row.Count; i++) Array.Reverse(row[i]); }
      list.AddRange(row); back = !back;
    }
    return list;
  }

  static void Cover(bool[] done, int W, int H, Point[] s, double r) {
    int R = (int)Math.Ceiling(r);
    for (int i = 0; i < s.Length; i++) {
      Point a = s[i], b = i + 1 < s.Length ? s[i + 1] : s[i];
      int steps = Math.Max(1, Math.Max(Math.Abs(b.X - a.X), Math.Abs(b.Y - a.Y)));
      for (int t = 0; t <= steps; t++) {
        int cx = a.X + (b.X - a.X) * t / steps, cy = a.Y + (b.Y - a.Y) * t / steps;
        for (int dy = -R; dy <= R; dy++) for (int dx = -R; dx <= R; dx++) {
          int x = cx + dx, y = cy + dy;
          if (x >= 0 && y >= 0 && x < W && y < H && dx * dx + dy * dy <= r * r) done[y * W + x] = true;
        }
      }
    }
  }

  /// The plan painted with GDI+, to see it (and test it) without a screen.
  public void Preview(string file) {
    using (var b = new Bitmap(Width, Height, PixelFormat.Format32bppArgb))
    using (var g = Graphics.FromImage(b)) {
      g.Clear(Color.White);
      foreach (var l in Layers) foreach (var pass in l.Passes)
        using (var pen = new Pen(l.Rgb, pass.Size + 1)) {
          pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round; pen.LineJoin = LineJoin.Round;
          foreach (var s in pass.Strokes) { if (s.Length > 1) g.DrawLines(pen, s); else g.DrawLine(pen, s[0], new Point(s[0].X + 1, s[0].Y)); }
        }
      b.Save(file, ImageFormat.Png);
    }
  }

  /// How much of a saved canvas looks like the plan: share of the coloured pixels that have the right colour, and of the
  /// blank pixels that stayed blank. A 2 px slack covers the brush edge.
  public double[] Compare(string file) {
    using (var b = new Bitmap(file)) {
      if (b.Width < Width || b.Height < Height) return new double[] { 0, 0 };
      long colored = 0, right = 0, blank = 0, clean = 0;
      for (int y = 2; y < Height - 2; y += 2) for (int x = 2; x < Width - 2; x += 2) {
        int t = Target[y * Width + x];
        if (Target[y * Width + x - 2] != t || Target[y * Width + x + 2] != t || Target[(y - 2) * Width + x] != t || Target[(y + 2) * Width + x] != t) continue;
        Color c = b.GetPixel(x, y);
        if (t < 0) { blank++; if (c.R > 235 && c.G > 235 && c.B > 235) clean++; }
        else { colored++; Color w = Layers[t].Rgb; if (Math.Abs(c.R - w.R) + Math.Abs(c.G - w.G) + Math.Abs(c.B - w.B) < 60) right++; }
      }
      return new double[] { colored == 0 ? 0 : (double)right / colored, blank == 0 ? 1 : (double)clean / blank };
    }
  }
}

// ── Sammy's own pointer ─────────────────────────────────────────────────────
public class SammyPointer : Form {
  string tag = "";
  bool pressed;
  public SammyPointer() {
    FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; StartPosition = FormStartPosition.Manual;
    Size = new Size(240, 80); BackColor = Color.Magenta; TransparencyKey = Color.Magenta; DoubleBuffered = true;
    Location = new Point(-1000, -1000);
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get { var p = base.CreateParams; p.ExStyle |= 0x20 | 0x80000 | 0x08000000 | 0x80 | 0x8; return p; }   // click-through, never focused, on top
  }
  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics;
    if (pressed) using (var ring = new Pen(Color.FromArgb(255, 56, 189, 248), 3)) g.DrawEllipse(ring, 1, 1, 22, 22);
    var arrow = new Point[] { new Point(12, 12), new Point(12, 40), new Point(19, 33), new Point(24, 45), new Point(30, 42), new Point(25, 31), new Point(35, 31) };
    using (var blue = new SolidBrush(Color.FromArgb(255, 56, 189, 248))) g.FillPolygon(blue, arrow);
    using (var white = new Pen(Color.White, 2)) g.DrawPolygon(white, arrow);
    using (var font = new Font("Segoe UI", 9f, FontStyle.Bold)) {
      string text = tag.Length > 0 ? "Sammy · " + tag : "Sammy";
      var size = g.MeasureString(text, font);
      using (var bg = new SolidBrush(Color.FromArgb(255, 4, 18, 31))) g.FillRectangle(bg, 34, 46, size.Width + 8, size.Height + 4);
      using (var fg = new SolidBrush(Color.FromArgb(255, 165, 232, 255))) g.DrawString(text, font, fg, 38, 48);
    }
  }
  public void Say(string text, bool down) { if (text == tag && down == pressed) return; tag = text; pressed = down; Invalidate(); Update(); }
  public void At(int x, int y) { Hand.SetWindowPos(Handle, new IntPtr(-1), x - 12, y - 12, 0, 0, 0x1 | 0x10); }
}

// ── the pen ─────────────────────────────────────────────────────────────────
public static class Hand {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct POINTER_INFO {
    public uint pointerType, pointerId, frameId, pointerFlags;
    public IntPtr sourceDevice, hwndTarget;
    public POINT pixel, himetric, pixelRaw, himetricRaw;
    public uint time, historyCount;
    public int inputData;
    public uint keyStates;
    public ulong performanceCount;
    public int buttonChange;
  }
  [StructLayout(LayoutKind.Sequential)] struct PEN_INFO { public POINTER_INFO info; public uint penFlags, penMask, pressure, rotation; public int tiltX, tiltY; }
  [StructLayout(LayoutKind.Sequential)] struct PEN_TYPE { public uint type; public PEN_INFO pen; public long pad1, pad2, pad3; }

  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateSyntheticPointerDevice(uint type, uint maxCount, uint mode);
  [DllImport("user32.dll", SetLastError = true)] static extern bool InjectSyntheticPointerInput(IntPtr device, [In] PEN_TYPE[] info, uint count);
  [DllImport("user32.dll")] static extern void DestroySyntheticPointerDevice(IntPtr device);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, int e);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);

  static IntPtr device = IntPtr.Zero, paint = IntPtr.Zero;
  static SammyPointer pointer;
  static Point at;
  public static string Stopped = "";

  public static void Start(IntPtr paintWindow, Point from) {
    paint = paintWindow; Stopped = ""; timeBeginPeriod(1);
    device = CreateSyntheticPointerDevice(3, 1, 3);              // a pen, with no touch ripples
    if (device == IntPtr.Zero) throw new InvalidOperationException("Windows would not create a pen (error " + Marshal.GetLastWin32Error() + ")");
    pointer = new SammyPointer(); at = from; pointer.Show(); pointer.At(at.X, at.Y); Application.DoEvents();
  }
  public static void Stop() {
    if (pointer != null) { pointer.Close(); pointer.Dispose(); pointer = null; }
    if (device != IntPtr.Zero) { DestroySyntheticPointerDevice(device); device = IntPtr.Zero; }
    timeEndPeriod(1);
  }

  static bool Send(int x, int y, uint flags) {
    var a = new PEN_TYPE[1];
    a[0].type = 3; a[0].pen.info.pointerType = 3; a[0].pen.info.pointerId = 1; a[0].pen.info.pointerFlags = flags;
    a[0].pen.info.pixel.X = x; a[0].pen.info.pixel.Y = y;
    a[0].pen.penMask = 1; a[0].pen.pressure = (flags & 4) != 0 ? 512u : 0u;
    return InjectSyntheticPointerInput(device, a, 1);
  }
  static bool OverPaint(int x, int y) { POINT p; p.X = x; p.Y = y; return GetAncestor(WindowFromPoint(p), 2) == paint; }

  static bool MayGo(int x, int y) {
    if (Stopped.Length > 0) return false;
    if ((GetAsyncKeyState(0x1B) & 0x8000) != 0) Stopped = "you pressed Escape";
    else if (!OverPaint(x, y)) Stopped = "something else came in front of Paint";
    return Stopped.Length == 0;
  }

  /// Moves Sammy's pointer (pen in the air) so the user can follow it to the next place.
  public static void Glide(int x, int y, int ms, string tag) {
    pointer.Say(tag, false);
    var from = at; var watch = Stopwatch.StartNew();
    while (watch.ElapsedMilliseconds < ms) {
      double t = (double)watch.ElapsedMilliseconds / ms; t = t * t * (3 - 2 * t);
      pointer.At(from.X + (int)((x - from.X) * t), from.Y + (int)((y - from.Y) * t)); Application.DoEvents(); Thread.Sleep(8);
    }
    at = new Point(x, y); pointer.At(x, y); Application.DoEvents();
  }
  public static void Press(string tag) { pointer.Say(tag, true); Application.DoEvents(); Thread.Sleep(220); pointer.Say(tag, false); }

  /// One brush stroke on the canvas whose top-left corner is (ox, oy). Returns false once drawing has to stop.
  public static bool Stroke(Point[] s, int ox, int oy, string tag) {
    int x = ox + s[0].X, y = oy + s[0].Y;
    if (Math.Abs(x - at.X) + Math.Abs(y - at.Y) > 12) Glide(x, y, Math.Min(90, 20 + (Math.Abs(x - at.X) + Math.Abs(y - at.Y)) / 6), tag);
    if (!MayGo(x, y)) return false;
    pointer.Say(tag, false);
    if (!Send(x, y, 0x10006)) { Stopped = "Windows refused the pen (error " + Marshal.GetLastWin32Error() + ")"; return false; }
    Thread.Sleep(4);
    bool ok = true;
    for (int i = 1; i < s.Length && ok; i++) {
      int tx = ox + s[i].X, ty = oy + s[i].Y, px = x, py = y;
      int steps = Math.Max(1, (int)Math.Ceiling(Math.Sqrt((double)(tx - px) * (tx - px) + (double)(ty - py) * (ty - py)) / 9));
      for (int k = 1; k <= steps; k++) {
        int nx = px + (tx - px) * k / steps, ny = py + (ty - py) * k / steps;
        if (!MayGo(nx, ny)) { ok = false; break; }
        x = nx; y = ny; Send(x, y, 0x20006); pointer.At(x, y); Application.DoEvents(); Thread.Sleep(3);
      }
    }
    Send(x, y, 0x40000);                                         // always lift the pen
    at = new Point(x, y);
    Thread.Sleep(6);
    return ok;
  }
}
