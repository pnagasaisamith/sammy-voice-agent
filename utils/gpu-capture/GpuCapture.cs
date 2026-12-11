// GpuCapture.cs - LIVE GPU screen capture via Desktop Duplication (DXGI).
//
// WHY (2026-08-10, founder directive "make vision depend on GPU, not
// screenshots"): the old capture path spawned a fresh PowerShell process per
// frame and used GDI+ CopyFromScreen (a CPU-side copy of the display surface,
// ~1.0-1.8s per capture, one-shot). This helper instead uses the Desktop
// Duplication API: a D3D11 device reads the GPU-composited desktop output
// directly, continuously, and serves the LATEST live frame over localhost
// HTTP. Requesting a frame costs milliseconds, and the frame is the actual
// compositor output moments before the request - a live screen, not a
// snapshot captured a second earlier.
//
// IMPORTANT (2026-08-10): the ComImport/RCW path is BROKEN on this machine
// (CreateDXGIFactory1 + RCW call returns DXGI_ERROR_INVALID_CALL, then
// AccessViolation). Raw vtable delegates work flawlessly. All DXGI/D3D11
// calls therefore go through raw vtable slots:
//   IDXGIFactory1.EnumAdapters        = 7
//   IDXGIAdapter.EnumOutputs          = 7
//   IDXGIOutput.GetDesc               = 7
//   IDXGIOutput.DuplicateOutput       = 19
//   IDXGIOutputDuplication.GetDesc    = 7
//   IDXGIOutputDuplication.Acquire    = 8
//   IDXGIOutputDuplication.Release    = 14
//   ID3D11Device.CreateTexture2D      = 5
//   ID3D11DeviceContext.Map           = 14
//   ID3D11DeviceContext.Unmap         = 15
//   ID3D11DeviceContext.CopyResource  = 38
// (DXGI interfaces inherit IDXGIObject: QI,AddRef,Release,SetPrivateData,
//  SetPrivateDataInterface,GetPrivateData,GetParent = slots 0-6; D3D11
//  contexts inherit ID3D11DeviceChild which adds 4 more after IUnknown.)
//
// Usage:
//   GpuCapture.exe <port> <token>            HTTP server (continuous capture)
//   GpuCapture.exe --once <outfile.png>      single frame, write file, exit
//   GpuCapture.exe --info                    print {w,h,fps,outputs}, exit
//
// HTTP API (all require ?t=<token>):
//   GET /info            -> JSON {width,height,outputs,fps,uptimeMs}
//   GET /frame.png       -> latest live frame as PNG
//   GET /frame.jpg?q=85  -> latest live frame as JPEG (smaller, still crisp)
//   GET /frame?settle=250-> wait until a frame newer than 250ms exists, return
//
// Design notes:
// - Frames NEVER leave the machine except when a caller requests one - the
//   continuous loop only duplicates locally. The OBSERVE_PRIVATE cloud gate
//   (core/risk.js) still governs where pixels GO, unchanged.
// - Multi-monitor: duplicates EVERY output and stitches them into the
//   virtual-screen rectangle, exactly like the old SystemInformation
//   VirtualScreen capture (no multi-monitor regression).
// - HDR (10-bit) outputs are converted to 8-bit BGRA on blit.
// - Every failure degrades: if no duplication support exists, --info reports
//   duplication:false and the Node side falls back to CopyFromScreen.
//
// Build (Windows .NET Framework csc, no external packages):
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /platform:x64
//     /unsafe /out:GpuCapture.exe /target:exe GpuCapture.cs /r:System.Drawing.dll

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace GpuCapture
{
    // --- Interop structs --------------------------------------------------

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct DXGI_OUTPUT_DESC
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public RECT DesktopCoordinates;
        public int AttachedToDesktop;
        public int Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct DXGI_ADAPTER_DESC
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 128)] public byte[] Description;
        public uint VendorId, DeviceId, SubSysId, Revision;
        public ulong DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
        public ulong AdapterLuid;
    }

    // DXGI_OUTDUPL_DESC = DXGI_MODE_DESC (Width,Height,RefreshNum,RefreshDen,
    // Format,ScanlineOrdering,Scaling) + DXGI_MODE_ROTATION = 8 ints.
    [StructLayout(LayoutKind.Sequential)]
    struct DXGI_OUTDUPL_DESC
    {
        public uint Width, Height;
        public uint RefreshNumerator, RefreshDenominator;
        public int Format;
        public int ScanlineOrdering, Scaling, Rotation;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct D3D11_TEXTURE2D_DESC
    {
        public uint Width, Height, MipLevels, ArraySize;
        public int Format;
        public uint SampleCount, SampleQuality;
        public uint Usage, BindFlags, CPUAccessFlags, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct D3D11_MAPPED_SUBRESOURCE
    {
        public IntPtr pData;
        public uint RowPitch;
        public uint DepthPitch;
    }

    // --- Raw-vtable delegates (RCW path is broken on this box) ------------

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DEnumAdapters(IntPtr self, uint adapter, out IntPtr ppAdapter);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DEnumOutputs(IntPtr self, uint output, out IntPtr ppOutput);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DGetOutputDesc(IntPtr self, out DXGI_OUTPUT_DESC desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DDupOutput(IntPtr self, IntPtr device, out IntPtr ppDupl);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DGetDuplDesc(IntPtr self, out DXGI_OUTDUPL_DESC desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DAcquireFrame(IntPtr self, uint timeoutMs, IntPtr frameInfo, out IntPtr desktopResource);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DReleaseFrame(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DCreateTexture2D(IntPtr self, ref D3D11_TEXTURE2D_DESC desc, IntPtr initialData, out IntPtr texture);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DCopyResource(IntPtr self, IntPtr dst, IntPtr src);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int DMap(IntPtr self, IntPtr resource, uint subresource, int mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate void DUnmap(IntPtr self, IntPtr resource, uint subresource);

    // --- DXGI_ERROR / format constants ------------------------------------

    static class Hr
    {
        public const int WAIT_TIMEOUT = unchecked((int)0x887A0027);
        public const int ACCESS_LOST = unchecked((int)0x887A0026);
        public const int INVALID_CALL = unchecked((int)0x887A0001);
        public const int NOT_FOUND = unchecked((int)0x887A0002);
    }

    static class DxgiFormat
    {
        public const int B8G8R8A8_UNORM = 87;
        public const int R10G10B10A2_UNORM = 24;
    }

    static class D3D11Usage
    {
        public const uint STAGING = 3;
        public const uint CPU_ACCESS_READ = 0x20000;
        public const int MAP_READ = 1;
    }

    // --- Main helper class ------------------------------------------------

    static unsafe class Gpu
    {
        static IntPtr Vt(IntPtr obj, int slot)
        {
            return Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size);
        }

        [DllImport("d3d11.dll", SetLastError = true)]
        static extern int D3D11CreateDevice(IntPtr pAdapter, int DriverType, IntPtr Software,
            uint Flags, int[] pFeatureLevels, uint FeatureLevels, uint SDKVersion,
            out IntPtr ppDevice, out int pFeatureLevel, out IntPtr ppImmediateContext);

        [DllImport("dxgi.dll")]
        static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

        static class VtCalls
        {
            public static DEnumAdapters EnumAdapters = null;
            public static DEnumOutputs EnumOutputs = null;
            public static DGetOutputDesc GetOutputDesc = null;
            public static DDupOutput DuplicateOutput = null;
            public static DGetDuplDesc GetDuplDesc = null;
            public static DAcquireFrame AcquireFrame = null;
            public static DReleaseFrame ReleaseFrame = null;
            public static DCreateTexture2D CreateTexture2D = null;
            public static DCopyResource CopyResource = null;
            public static DMap Map = null;
            public static DUnmap Unmap = null;
        }

        // â”€â”€ Shared capture state â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

        class OutputState
        {
            public IntPtr dupl;
            public int x, y, w, h;
            public int format;
            public IntPtr staging;
        }

        static readonly object stateLock = new object();
        static byte[] latestFrame;        // BGRA, W*H*4
        static int frameW, frameH;
        static long frameTicks;           // Environment.TickCount at last frame
        static long frameCount;
        static long loopStart;
        static string failureReason = "";

        static IntPtr contextPtr;
        static IntPtr devicePtr;
        static List<OutputState> outputs = new List<OutputState>();
        static int virtualLeft, virtualTop, virtualRight, virtualBottom;

        // â”€â”€ Image encoding â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

        static byte[] EncodePng(byte[] bgra, int w, int h)
        {
            var handle = GCHandle.Alloc(bgra, GCHandleType.Pinned);
            try
            {
                using (var bmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppArgb, handle.AddrOfPinnedObject()))
                using (var ms = new MemoryStream())
                {
                    bmp.Save(ms, ImageFormat.Png);
                    return ms.ToArray();
                }
            }
            finally { handle.Free(); }
        }

        static byte[] EncodeJpeg(byte[] bgra, int w, int h, int quality)
        {
            var handle = GCHandle.Alloc(bgra, GCHandleType.Pinned);
            try
            {
                using (var bmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppArgb, handle.AddrOfPinnedObject()))
                using (var ms = new MemoryStream())
                {
                    var codec = GetEncoder(ImageFormat.Jpeg);
                    var ep = new EncoderParameters(1);
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(10, Math.Min(95, quality)));
                    bmp.Save(ms, codec, ep);
                    return ms.ToArray();
                }
            }
            finally { handle.Free(); }
        }

        static ImageCodecInfo GetEncoder(ImageFormat format)
        {
            foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
                if (codec.FormatID == format.Guid) return codec;
            return null;
        }

        // â”€â”€ Setup: factory -> device -> duplication of every output â”€â”€â”€â”€â”€â”€â”€

        static bool BuildDuplications()
        {
            try
            {
                var factoryGuid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
                IntPtr factoryPtr;
                int hr = CreateDXGIFactory1(ref factoryGuid, out factoryPtr);
                if (hr != 0) { failureReason = "CreateDXGIFactory1 hr=" + hr.ToString("X8"); return false; }

                VtCalls.EnumAdapters = (DEnumAdapters)Marshal.GetDelegateForFunctionPointer(Vt(factoryPtr, 7), typeof(DEnumAdapters));
                VtCalls.EnumOutputs = (DEnumOutputs)Marshal.GetDelegateForFunctionPointer(Vt(factoryPtr, 0), typeof(DEnumOutputs)); // placeholder, replaced per adapter

                // Create D3D11 device (hardware). NOTE: flags=0x40 (BGRA_SUPPORT)
                // makes D3D11CreateDevice fail with 887A002D on this machine;
                // flags=0 works (duplication texture copies do not need the
                // BGRA swap-chain flag).
                int[] levels = new int[] { 0x0000B000 /*11_0*/, 0x0000A100 /*10_1*/, 0x0000A000 /*10_0*/, 0x00009300 /*9_3*/ };
                int fl;
                hr = D3D11CreateDevice(IntPtr.Zero, 1 /*HARDWARE*/, IntPtr.Zero, 0,
                    levels, (uint)levels.Length, 7 /*D3D11_SDK_VERSION*/,
                    out devicePtr, out fl, out contextPtr);
                if (hr != 0) { failureReason = "D3D11CreateDevice hr=" + hr.ToString("X8"); return false; }

                VtCalls.CreateTexture2D = (DCreateTexture2D)Marshal.GetDelegateForFunctionPointer(Vt(devicePtr, 5), typeof(DCreateTexture2D));
                VtCalls.CopyResource = (DCopyResource)Marshal.GetDelegateForFunctionPointer(Vt(contextPtr, 38), typeof(DCopyResource));
                VtCalls.Map = (DMap)Marshal.GetDelegateForFunctionPointer(Vt(contextPtr, 14), typeof(DMap));
                VtCalls.Unmap = (DUnmap)Marshal.GetDelegateForFunctionPointer(Vt(contextPtr, 15), typeof(DUnmap));

                // Enumerate outputs across all adapters
                virtualLeft = virtualTop = int.MaxValue;
                virtualRight = virtualBottom = int.MinValue;
                var tempOutputs = new List<OutputState>();
                uint adapterIndex = 0;
                while (true)
                {
                    IntPtr adapterPtr;
                    if (VtCalls.EnumAdapters(factoryPtr, adapterIndex, out adapterPtr) != 0) break;
                    VtCalls.EnumOutputs = (DEnumOutputs)Marshal.GetDelegateForFunctionPointer(Vt(adapterPtr, 7), typeof(DEnumOutputs));
                    uint outIndex = 0;
                    while (true)
                    {
                        IntPtr outPtr;
                        int eohr = VtCalls.EnumOutputs(adapterPtr, outIndex, out outPtr);
                    if (eohr != 0) break;
                        VtCalls.GetOutputDesc = (DGetOutputDesc)Marshal.GetDelegateForFunctionPointer(Vt(outPtr, 7), typeof(DGetOutputDesc));
                        DXGI_OUTPUT_DESC desc;
                        int godhr = VtCalls.GetOutputDesc(outPtr, out desc);
                        if (desc.AttachedToDesktop != 0)
                        {
                            var os = new OutputState();
                            os.x = desc.DesktopCoordinates.Left;
                            os.y = desc.DesktopCoordinates.Top;
                            os.w = desc.DesktopCoordinates.Right - desc.DesktopCoordinates.Left;
                            os.h = desc.DesktopCoordinates.Bottom - desc.DesktopCoordinates.Top;
                            IntPtr duplPtr;
                            VtCalls.DuplicateOutput = (DDupOutput)Marshal.GetDelegateForFunctionPointer(Vt(outPtr, 22), typeof(DDupOutput));
                            int dhr = VtCalls.DuplicateOutput(outPtr, devicePtr, out duplPtr);
                            if (dhr == 0)
                            {
                                os.dupl = duplPtr;
                                IntPtr fnGetDesc = Vt(duplPtr, 7);
                                IntPtr fnAcquire = Vt(duplPtr, 8);
                                IntPtr fnRelease = Vt(duplPtr, 14);
                                VtCalls.GetDuplDesc = (DGetDuplDesc)Marshal.GetDelegateForFunctionPointer(fnGetDesc, typeof(DGetDuplDesc));
                                VtCalls.AcquireFrame = (DAcquireFrame)Marshal.GetDelegateForFunctionPointer(fnAcquire, typeof(DAcquireFrame));
                                VtCalls.ReleaseFrame = (DReleaseFrame)Marshal.GetDelegateForFunctionPointer(fnRelease, typeof(DReleaseFrame));
                                DXGI_OUTDUPL_DESC dd;
                                int gddhr = VtCalls.GetDuplDesc(duplPtr, out dd);
                                os.format = dd.Format;
                                // staging texture (CPU-readable) matching the duplicated surface
                                var sd = new D3D11_TEXTURE2D_DESC();
                                sd.Width = (uint)os.w; sd.Height = (uint)os.h;
                                sd.MipLevels = 1; sd.ArraySize = 1;
                                sd.Format = dd.Format;
                                sd.SampleCount = 1; sd.SampleQuality = 0;
                                sd.Usage = D3D11Usage.STAGING;
                                sd.BindFlags = 0;
                                sd.CPUAccessFlags = D3D11Usage.CPU_ACCESS_READ;
                                sd.MiscFlags = 0;
                                IntPtr texPtr;
                                int chr = VtCalls.CreateTexture2D(devicePtr, ref sd, IntPtr.Zero, out texPtr);
                                if (chr == 0) os.staging = texPtr;
                                else { failureReason = "CreateTexture2D hr=" + chr.ToString("X8"); }
                            }
                            else
                            {
                                failureReason = "DuplicateOutput hr=" + dhr.ToString("X8");
                                break;
                            }
                            virtualLeft = Math.Min(virtualLeft, os.x);
                            virtualTop = Math.Min(virtualTop, os.y);
                            virtualRight = Math.Max(virtualRight, os.x + os.w);
                            virtualBottom = Math.Max(virtualBottom, os.y + os.h);
                            tempOutputs.Add(os);
                        }
                        outIndex++;
                    }
                    adapterIndex++;
                }
                outputs = tempOutputs;
                return outputs.Count > 0;
            }
            catch (Exception e)
            {
                failureReason = "init: " + e.Message + " | " + e.StackTrace;
                return false;
            }
        }

        // â”€â”€ Capture loop: acquire, copy to staging, map, blit, release â”€â”€â”€

        static void CaptureLoop()
        {
            IntPtr frameInfo = Marshal.AllocHGlobal(64);
            while (true)
            {
                bool any = false;
                foreach (var os in outputs)
                {
                    IntPtr resPtr;
                    int hr = VtCalls.AcquireFrame(os.dupl, 16, frameInfo, out resPtr);
                    if (hr == Hr.WAIT_TIMEOUT) continue;
                    if (hr == Hr.ACCESS_LOST)
                    {
                        Thread.Sleep(50);
                        continue;
                    }
                    if (hr != 0 || resPtr == IntPtr.Zero) continue;
                    try
                    {
                        VtCalls.CopyResource(contextPtr, os.staging, resPtr);
                    }
                    catch { }
                    VtCalls.ReleaseFrame(os.dupl);
                    D3D11_MAPPED_SUBRESOURCE mapped;
                    if (VtCalls.Map(contextPtr, os.staging, 0, D3D11Usage.MAP_READ, 0, out mapped) == 0)
                    {
                        try
                        {
                            int w = virtualRight - virtualLeft;
                            int h = virtualBottom - virtualTop;
                            byte[] comp;
                            lock (stateLock)
                            {
                                if (latestFrame == null || frameW != w || frameH != h)
                                {
                                    latestFrame = new byte[w * h * 4];
                                    frameW = w; frameH = h;
                                }
                                comp = latestFrame;
                            }
                            int bpp = (os.format == DxgiFormat.R10G10B10A2_UNORM) ? 4 : 4;
                            int rowBytes = os.w * bpp;
                            byte[] rowBuf = new byte[rowBytes];
                            IntPtr src = mapped.pData;
                            for (int row = 0; row < os.h; row++)
                            {
                                Marshal.Copy(new IntPtr(src.ToInt64() + (long)row * (long)mapped.RowPitch), rowBuf, 0, rowBytes);
                                int dstOff = (os.y - virtualTop + row) * w * 4 + (os.x - virtualLeft) * 4;
                                if (os.format == DxgiFormat.R10G10B10A2_UNORM)
                                {
                                    for (int px = 0; px < os.w; px++)
                                    {
                                        uint p = BitConverter.ToUInt32(rowBuf, px * 4);
                                        comp[dstOff + px * 4 + 0] = (byte)((p >> 2) & 0xFF);   // B
                                        comp[dstOff + px * 4 + 1] = (byte)((p >> 12) & 0xFF);  // G
                                        comp[dstOff + px * 4 + 2] = (byte)((p >> 22) & 0xFF);  // R
                                        comp[dstOff + px * 4 + 3] = 255;
                                    }
                                }
                                else
                                {
                                    Buffer.BlockCopy(rowBuf, 0, comp, dstOff, os.w * 4);
                                }
                            }
                            lock (stateLock)
                            {
                                frameTicks = Environment.TickCount;
                                frameCount++;
                            }
                        }
                        finally { VtCalls.Unmap(contextPtr, os.staging, 0); }
                    }
                    any = true;
                }
                if (!any) Thread.Sleep(8);
            }
        }

        static byte[] TakeFrame()
        {
            lock (stateLock)
            {
                if (latestFrame == null) return null;
                var copy = new byte[latestFrame.Length];
                Buffer.BlockCopy(latestFrame, 0, copy, 0, latestFrame.Length);
                return copy;
            }
        }

        static string InfoJson()
        {
            lock (stateLock)
            {
                double up = (Environment.TickCount - loopStart) / 1000.0;
                return "{\"width\":" + frameW + ",\"height\":" + frameH + ",\"outputs\":" + outputs.Count +
                       ",\"fps\":" + (up > 0 ? Math.Round(frameCount / up, 1) : 0) +
                       ",\"uptimeMs\":" + (Environment.TickCount - loopStart) +
                       ",\"duplication\":" + (outputs.Count > 0 ? "true" : "false") +
                       ",\"reason\":\"" + failureReason + "\"}";
            }
        }

        // â”€â”€ HTTP server (raw TcpListener, no HttpListener/ACL needed) â”€â”€â”€â”€â”€

        static int port;
        static string token;

        static void Send(NetworkStream ns, string statusLine, string contentType, byte[] body)
        {
            var head = "HTTP/1.1 " + statusLine + "\r\n" +
                       "Content-Type: " + contentType + "\r\n" +
                       "Content-Length: " + body.Length + "\r\n" +
                       "Cache-Control: no-store\r\n" +
                       "Connection: close\r\n\r\n";
            var headBytes = Encoding.ASCII.GetBytes(head);
            ns.Write(headBytes, 0, headBytes.Length);
            ns.Write(body, 0, body.Length);
            ns.Flush();
        }

        static void SendText(NetworkStream ns, string statusLine, string contentType, string text)
        {
            Send(ns, statusLine, contentType, Encoding.UTF8.GetBytes(text));
        }

        static void HandleRequest(object state)
        {
            var client = (TcpClient)state;
            try
            {
                using (var ns = client.GetStream())
                {
                    ns.ReadTimeout = 5000;
                    byte[] buf = new byte[4096];
                    int total = 0, n;
                    string requestHead = "";
                    while (total < buf.Length && (n = ns.Read(buf, total, buf.Length - total)) > 0)
                    {
                        total += n;
                        requestHead = Encoding.ASCII.GetString(buf, 0, total);
                        if (requestHead.Contains("\r\n\r\n")) break;
                    }
                    if (string.IsNullOrEmpty(requestHead)) return;
                    var lines = requestHead.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    var reqLine = lines[0].Split(' ');
                    if (reqLine.Length < 2) return;
                    string pathQuery = reqLine[1];
                    int qpos = pathQuery.IndexOf('?');
                    string path = qpos >= 0 ? pathQuery.Substring(0, qpos) : pathQuery;
                    string query = qpos >= 0 ? pathQuery.Substring(qpos + 1) : "";

                    // token gate: every request needs ?t=<token>
                    string t = "";
                    foreach (var pair in query.Split('&'))
                    {
                        if (pair.StartsWith("t=")) { t = pair.Substring(2); break; }
                    }
                    if (t != token)
                    {
                        SendText(ns, "403 Forbidden", "text/plain", "forbidden");
                        return;
                    }

                    if (path == "/info")
                    {
                        SendText(ns, "200 OK", "application/json", InfoJson());
                        return;
                    }
                    if (path == "/frame" || path == "/frame.png" || path == "/frame.jpg" || path == "/frame.jpeg")
                    {
                        int quality = 90;
                        int settle = 0;
                        foreach (var pair in query.Split('&'))
                        {
                            if (pair.StartsWith("q=")) { int.TryParse(pair.Substring(2), out quality); }
                            if (pair.StartsWith("settle=")) { int.TryParse(pair.Substring(2), out settle); }
                        }
                        if (settle > 0)
                        {
                            long deadline = Environment.TickCount + settle + 1000;
                            while (Environment.TickCount < deadline)
                            {
                                lock (stateLock) { if (frameCount > 0 && Environment.TickCount - frameTicks <= settle) break; }
                                Thread.Sleep(8);
                            }
                        }
                        byte[] frame = TakeFrame();
                        if (frame == null)
                        {
                            SendText(ns, "503 Service Unavailable", "text/plain", "no frame yet: " + failureReason);
                            return;
                        }
                        if (path == "/frame.jpg" || path == "/frame.jpeg")
                        {
                            byte[] jpg = EncodeJpeg(frame, frameW, frameH, quality);
                            Send(ns, "200 OK", "image/jpeg", jpg);
                        }
                        else
                        {
                            byte[] png = EncodePng(frame, frameW, frameH);
                            Send(ns, "200 OK", "image/png", png);
                        }
                        return;
                    }
                    SendText(ns, "404 Not Found", "text/plain", "not found");
                }
            }
            catch { }
            finally { try { client.Close(); } catch { } }
        }

        static void RunServer()
        {
            var listener = new TcpListener(IPAddress.Loopback, port);
            listener.Start();
            while (true)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    Thread t = new Thread(delegate(object st) { HandleRequest(st); });
                    t.IsBackground = true;
                    t.Start(client);
                }
                catch { }
            }
        }

        static int Main(string[] args)
        {
            if (args.Length == 1 && args[0] == "--info")
            {
                loopStart = Environment.TickCount;
                if (!BuildDuplications())
                {
                    Console.WriteLine("{\"duplication\":false,\"reason\":\"" + failureReason + "\"}");
                    return 1;
                }
                Thread capture = new Thread(CaptureLoop);
                capture.IsBackground = true;
                capture.Start();
                Thread.Sleep(600);
                Console.WriteLine(InfoJson());
                return 0;
            }

            if (args.Length == 2 && args[0] == "--once")
            {
                loopStart = Environment.TickCount;
                if (!BuildDuplications())
                {
                    Console.Error.WriteLine("capture unavailable: " + failureReason);
                    return 1;
                }
                Thread capture = new Thread(CaptureLoop);
                capture.IsBackground = true;
                capture.Start();
                byte[] frame = null;
                for (int i = 0; i < 50 && frame == null; i++)
                {
                    Thread.Sleep(100);
                    frame = TakeFrame();
                }
                if (frame == null)
                {
                    Console.Error.WriteLine("no frame captured: " + failureReason);
                    return 1;
                }
                File.WriteAllBytes(args[1], EncodePng(frame, frameW, frameH));
                Console.WriteLine("wrote " + args[1] + " " + frameW + "x" + frameH);
                return 0;
            }

            if (args.Length == 2)
            {
                int.TryParse(args[0], out port);
                token = args[1];
                loopStart = Environment.TickCount;
                if (!BuildDuplications())
                {
                    Console.Error.WriteLine("capture unavailable: " + failureReason);
                    return 1;
                }
                Thread capture = new Thread(CaptureLoop);
                capture.IsBackground = true;
                capture.Start();
                RunServer();
                return 0;
            }

            Console.Error.WriteLine("usage: GpuCapture.exe <port> <token> | --once <out.png> | --info");
            return 2;
        }
    }
}



