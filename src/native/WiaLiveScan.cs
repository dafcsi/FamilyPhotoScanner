using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

namespace FamilyPhotoScanner
{
    [ComImport]
    [Guid("A1F4E726-8CF1-11D1-BF92-0060081ED811")]
    internal class WiaDevMgrClass { }

    [ComImport]
    [Guid("5EB2502A-8CF1-11D1-BF92-0060081ED811")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IWiaDevMgr
    {
        [PreserveSig]
        int EnumDeviceInfo(int flags, out IntPtr enumerator);

        [PreserveSig]
        int CreateDevice([MarshalAs(UnmanagedType.BStr)] string deviceId, out IWiaItem root);
    }

    [ComImport]
    [Guid("4DB1AD10-3391-11D2-9A33-00C04FA36145")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IWiaItem
    {
        [PreserveSig]
        int GetItemType(out int itemType);

        [PreserveSig]
        int AnalyzeItem(int flags);

        [PreserveSig]
        int EnumChildItems(out IEnumWiaItem enumerator);
    }

    [ComImport]
    [Guid("5E8383FC-3391-11D2-9A33-00C04FA36145")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IEnumWiaItem
    {
        [PreserveSig]
        int Next(uint count, out IWiaItem item, out uint fetched);
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct PropSpec
    {
        public uint Kind;
        public IntPtr Value;

        public static PropSpec FromId(uint id)
        {
            return new PropSpec { Kind = 1, Value = new IntPtr(id) };
        }
    }

    // PROPVARIANT is 24 bytes in a 64-bit process. Values used here start at offset 8.
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    internal struct PropVariant
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(8)] public int Int32Value;
        [FieldOffset(8)] public IntPtr PointerValue;

        public static PropVariant FromInt32(int value)
        {
            return new PropVariant { Type = 3, Int32Value = value }; // VT_I4
        }

        public static PropVariant FromGuidPointer(IntPtr value)
        {
            return new PropVariant { Type = 72, PointerValue = value }; // VT_CLSID
        }
    }

    [ComImport]
    [Guid("98B5E8A0-29CC-491A-AAC0-E6DB4FDCCEB6")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IWiaPropertyStorage
    {
        [PreserveSig]
        int ReadMultiple(uint count, IntPtr specs, IntPtr values);

        [PreserveSig]
        int WriteMultiple(uint count, IntPtr specs, IntPtr values, uint firstNameId);
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct WiaDataTransferInfo
    {
        public uint Size;
        public uint Section;
        public uint BufferSize;
        [MarshalAs(UnmanagedType.Bool)] public bool DoubleBuffer;
        public uint Reserved1;
        public uint Reserved2;
        public uint Reserved3;
    }

    [ComImport]
    [Guid("A558A866-A5B0-11D2-A08F-00C04F72DC3C")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IWiaDataCallback
    {
        [PreserveSig]
        int BandedDataCallback(
            int message,
            int status,
            int percentComplete,
            int offset,
            int length,
            int reserved,
            int resourceLength,
            IntPtr buffer);
    }

    [ComImport]
    [Guid("A6CEF998-A5B0-11D2-A08F-00C04F72DC3C")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IWiaDataTransfer
    {
        [PreserveSig]
        int GetData(IntPtr medium, IWiaDataCallback callback);

        [PreserveSig]
        int GetBandedData(ref WiaDataTransferInfo transferInfo, IWiaDataCallback callback);
    }

    [ComVisible(true)]
    [ClassInterface(ClassInterfaceType.None)]
    internal sealed class ScanDataCallback : IWiaDataCallback
    {
        private const int DataHeaderMessage = 1;
        private const int DataMessage = 2;
        private const int StatusMessage = 3;

        private readonly string previewFolder;
        private readonly Stopwatch previewTimer = Stopwatch.StartNew();
        private byte[] imageData;
        private int maximumWritten;
        private int previewSequence;
        private int lastPercent = -1;

        public ScanDataCallback(string previewFolder)
        {
            this.previewFolder = previewFolder;
            Directory.CreateDirectory(previewFolder);
        }

        public int BandedDataCallback(
            int message,
            int status,
            int percentComplete,
            int offset,
            int length,
            int reserved,
            int resourceLength,
            IntPtr buffer)
        {
            try
            {
                if (message == DataHeaderMessage && buffer != IntPtr.Zero)
                {
                    // WIA_DATA_CALLBACK_HEADER: size, GUID, final buffer size, page count.
                    int finalSize = Marshal.ReadInt32(buffer, 20);
                    // Some flatbed drivers report zero here and reveal the size band by band.
                    imageData = new byte[finalSize > 0 ? finalSize : 1024 * 1024];
                    EmitProgress(percentComplete);
                }
                else if (message == DataMessage && buffer != IntPtr.Zero && length > 0)
                {
                    if (imageData == null)
                        throw new InvalidOperationException("Kepadat erkezett WIA fejlec nelkul.");
                    if (offset < 0 || length < 0 || offset > Int32.MaxValue - length)
                        throw new InvalidOperationException("A WIA driver ervenytelen kepadat-tartomanyt adott.");

                    EnsureCapacity(offset + length);

                    Marshal.Copy(buffer, imageData, offset, length);
                    maximumWritten = Math.Max(maximumWritten, offset + length);
                    ReserveFullDibSizeWhenKnown();
                    EmitProgress(percentComplete);

                    bool percentAdvanced = percentComplete >= lastPercent + 3;
                    if (maximumWritten >= 40 && previewTimer.ElapsedMilliseconds >= 850 && percentAdvanced)
                    {
                        WritePreview(percentComplete);
                        previewTimer.Restart();
                        lastPercent = percentComplete;
                    }
                }
                else if (message == StatusMessage)
                {
                    EmitProgress(percentComplete);
                }
                return 0;
            }
            catch (Exception error)
            {
                Console.WriteLine("EVENT|WARNING|" + Clean(error.Message));
                Console.Out.Flush();
                return Marshal.GetHRForException(error);
            }
        }

        public void SaveBmp(string outputPath)
        {
            if (imageData == null || maximumWritten < 40)
                throw new InvalidOperationException("A scanner nem adott vissza kepadatot.");

            int dibSize = Math.Min(maximumWritten, imageData.Length);
            int pixelOffset = GetDibPixelOffset(imageData);
            using (FileStream output = new FileStream(outputPath, FileMode.Create, FileAccess.Write, FileShare.Read))
            using (BinaryWriter writer = new BinaryWriter(output))
            {
                writer.Write((byte)'B');
                writer.Write((byte)'M');
                writer.Write(14 + dibSize);
                writer.Write(0);
                writer.Write(14 + pixelOffset);
                writer.Write(imageData, 0, dibSize);
            }
        }

        private void EmitProgress(int percent)
        {
            int safePercent = Math.Max(0, Math.Min(100, percent));
            Console.WriteLine("EVENT|PROGRESS|" + safePercent);
            Console.Out.Flush();
        }

        private void EnsureCapacity(int required)
        {
            if (imageData == null)
                imageData = new byte[Math.Max(1024 * 1024, required)];
            if (required <= imageData.Length) return;

            int next = imageData.Length;
            while (next < required)
            {
                int grown = next <= Int32.MaxValue / 2 ? next * 2 : Int32.MaxValue;
                if (grown <= next) throw new OutOfMemoryException("A scan kepadata tul nagy.");
                next = grown;
            }
            Array.Resize(ref imageData, next);
        }

        private void ReserveFullDibSizeWhenKnown()
        {
            if (maximumWritten < 40) return;
            int headerSize = BitConverter.ToInt32(imageData, 0);
            int width = BitConverter.ToInt32(imageData, 4);
            int rawHeight = BitConverter.ToInt32(imageData, 8);
            int bitsPerPixel = BitConverter.ToInt16(imageData, 14);
            int compression = BitConverter.ToInt32(imageData, 16);
            if (headerSize < 40 || width <= 0 || rawHeight == 0 || compression != 0) return;
            if (bitsPerPixel != 24 && bitsPerPixel != 32) return;

            long stride = ((long)width * bitsPerPixel + 31) / 32 * 4;
            long required = GetDibPixelOffset(imageData) + stride * Math.Abs((long)rawHeight);
            if (required > Int32.MaxValue) throw new OutOfMemoryException("A scan kepadata 2 GB-nal nagyobb.");
            EnsureCapacity((int)required);
        }

        private void WritePreview(int percent)
        {
            int headerSize = BitConverter.ToInt32(imageData, 0);
            if (headerSize < 40 || maximumWritten < headerSize) return;

            int width = BitConverter.ToInt32(imageData, 4);
            int rawHeight = BitConverter.ToInt32(imageData, 8);
            int planes = BitConverter.ToInt16(imageData, 12);
            int bitsPerPixel = BitConverter.ToInt16(imageData, 14);
            int compression = BitConverter.ToInt32(imageData, 16);
            if (width <= 0 || rawHeight == 0 || planes != 1 || compression != 0) return;
            if (bitsPerPixel != 24 && bitsPerPixel != 32) return;

            int height = Math.Abs(rawHeight);
            int bytesPerPixel = bitsPerPixel / 8;
            int sourceStride = ((width * bitsPerPixel + 31) / 32) * 4;
            int pixelOffset = GetDibPixelOffset(imageData);
            int completeRows = Math.Max(0, Math.Min(height, (maximumWritten - pixelOffset) / sourceStride));
            if (completeRows < 1) return;

            int previewWidth = Math.Min(800, width);
            int previewHeight = Math.Max(1, (int)Math.Round((double)height * previewWidth / width));
            using (Bitmap bitmap = new Bitmap(previewWidth, previewHeight, PixelFormat.Format24bppRgb))
            {
                Rectangle rectangle = new Rectangle(0, 0, previewWidth, previewHeight);
                BitmapData locked = bitmap.LockBits(rectangle, ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
                try
                {
                    int targetStride = Math.Abs(locked.Stride);
                    byte[] preview = new byte[targetStride * previewHeight];
                    for (int i = 0; i < preview.Length; i++) preview[i] = 48;

                    bool topDown = rawHeight < 0;
                    for (int y = 0; y < previewHeight; y++)
                    {
                        int imageY = Math.Min(height - 1, (int)((long)y * height / previewHeight));
                        int storedRow = topDown ? imageY : height - 1 - imageY;
                        if (storedRow >= completeRows) continue;

                        int sourceRow = pixelOffset + storedRow * sourceStride;
                        int targetRow = y * targetStride;
                        for (int x = 0; x < previewWidth; x++)
                        {
                            int sourceX = Math.Min(width - 1, (int)((long)x * width / previewWidth));
                            int source = sourceRow + sourceX * bytesPerPixel;
                            int target = targetRow + x * 3;
                            preview[target] = imageData[source];
                            preview[target + 1] = imageData[source + 1];
                            preview[target + 2] = imageData[source + 2];
                        }
                    }
                    Marshal.Copy(preview, 0, locked.Scan0, preview.Length);
                }
                finally
                {
                    bitmap.UnlockBits(locked);
                }

                string filename = "frame_" + (++previewSequence).ToString("D4") + ".jpg";
                string previewPath = Path.Combine(previewFolder, filename);
                bitmap.Save(previewPath, ImageFormat.Jpeg);
                Console.WriteLine("EVENT|PREVIEW|" + Math.Max(0, Math.Min(100, percent)) + "|" + previewPath);
                Console.Out.Flush();
            }
        }

        private static int GetDibPixelOffset(byte[] dib)
        {
            int headerSize = BitConverter.ToInt32(dib, 0);
            int bitsPerPixel = BitConverter.ToInt16(dib, 14);
            int colorsUsed = headerSize >= 36 ? BitConverter.ToInt32(dib, 32) : 0;
            int paletteEntries = colorsUsed > 0 ? colorsUsed : (bitsPerPixel <= 8 ? 1 << bitsPerPixel : 0);
            return checked(headerSize + paletteEntries * 4);
        }

        private static string Clean(string value)
        {
            return (value ?? "").Replace('\r', ' ').Replace('\n', ' ').Replace('|', '/');
        }
    }

    internal static class Program
    {
        private const uint WiaIpaFormat = 4106;
        private const uint WiaIpaTymed = 4108;
        private const uint WiaIpsCurrentIntent = 6146;
        private const uint WiaIpsXres = 6147;
        private const uint WiaIpsYres = 6148;
        private const uint WiaIpsXpos = 6149;
        private const uint WiaIpsYpos = 6150;
        private const int TymedCallback = 128;

        [STAThread]
        private static int Main(string[] args)
        {
            Console.OutputEncoding = System.Text.Encoding.UTF8;
            try
            {
                if (args.Length >= 2 && args[0] == "--probe")
                {
                    IWiaItem probeItem = OpenScanItem(Int32.Parse(args[1]));
                    IWiaPropertyStorage probeStorage = (IWiaPropertyStorage)probeItem;
                    IWiaDataTransfer probeTransfer = (IWiaDataTransfer)probeItem;
                    Console.WriteLine("PROBE|OK");
                    return 0;
                }

                if (args.Length < 4)
                    throw new ArgumentException("Hasznalat: WiaLiveScan.exe <scannerIndex> <dpi> <bmpPath> <previewFolder>");

                int scannerIndex = Int32.Parse(args[0]);
                int dpi = Int32.Parse(args[1]);
                string bmpPath = Path.GetFullPath(args[2]);
                string previewFolder = Path.GetFullPath(args[3]);

                IWiaItem item = OpenScanItem(scannerIndex);
                IWiaPropertyStorage storage = (IWiaPropertyStorage)item;
                SetLong(storage, WiaIpsCurrentIntent, 1); // color
                SetLong(storage, WiaIpsXres, dpi);
                SetLong(storage, WiaIpsYres, dpi);
                SetLong(storage, WiaIpsXpos, 0);
                SetLong(storage, WiaIpsYpos, 0);
                SetLong(storage, WiaIpaTymed, TymedCallback);
                SetGuid(storage, WiaIpaFormat, new Guid("B96B3CAA-0728-11D3-9D7B-0000F81EF32E"));

                ScanDataCallback callback = new ScanDataCallback(previewFolder);
                IWiaDataTransfer transfer = (IWiaDataTransfer)item;
                WiaDataTransferInfo info = new WiaDataTransferInfo
                {
                    Size = (uint)Marshal.SizeOf(typeof(WiaDataTransferInfo)),
                    BufferSize = 1024 * 1024,
                    DoubleBuffer = true
                };

                int transferResult;
                try
                {
                    transferResult = transfer.GetBandedData(ref info, callback);
                }
                catch (Exception error)
                {
                    throw new InvalidOperationException("A savos WIA adatkuldes meghivasakor hiba tortent: " + error.Message, error);
                }
                Check(transferResult, "A savos WIA adatkuldes nem sikerult");
                callback.SaveBmp(bmpPath);
                Console.WriteLine("BMP|" + bmpPath);
                Console.Out.Flush();
                return 0;
            }
            catch (Exception error)
            {
                Exception detail = error is TargetInvocationException && error.InnerException != null
                    ? error.InnerException
                    : error;
                Console.Error.WriteLine("ERROR|" + Clean(detail.Message));
                return 1;
            }
        }

        private static IWiaItem OpenScanItem(int scannerIndex)
        {
            object automationManager = null;
            object infos = null;
            object info = null;
            string deviceId;
            try
            {
                Type managerType = Type.GetTypeFromProgID("WIA.DeviceManager", true);
                automationManager = Activator.CreateInstance(managerType);
                infos = automationManager.GetType().InvokeMember("DeviceInfos", BindingFlags.GetProperty, null, automationManager, null);
                info = infos.GetType().InvokeMember("Item", BindingFlags.GetProperty, null, infos, new object[] { scannerIndex });
                deviceId = (string)info.GetType().InvokeMember("DeviceID", BindingFlags.GetProperty, null, info, null);
            }
            finally
            {
                ReleaseCom(info);
                ReleaseCom(infos);
                ReleaseCom(automationManager);
            }

            IWiaDevMgr manager = (IWiaDevMgr)new WiaDevMgrClass();
            IWiaItem root;
            Check(manager.CreateDevice(deviceId, out root), "Nem sikerult megnyitni a WIA scannert");
            IEnumWiaItem children;
            Check(root.EnumChildItems(out children), "A scannernek nincs beolvashato eleme");
            IWiaItem item;
            uint fetched;
            int result = children.Next(1, out item, out fetched);
            if (result < 0 || fetched != 1 || item == null)
                throw new COMException("A scanner nem adott vissza beolvashato elemet.", result);
            return item;
        }

        private static void SetLong(IWiaPropertyStorage storage, uint id, int value)
        {
            IntPtr specPointer = IntPtr.Zero;
            IntPtr valuePointer = IntPtr.Zero;
            try
            {
                specPointer = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(PropSpec)));
                valuePointer = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(PropVariant)));
                Marshal.StructureToPtr(PropSpec.FromId(id), specPointer, false);
                Marshal.StructureToPtr(PropVariant.FromInt32(value), valuePointer, false);
                Check(storage.WriteMultiple(1, specPointer, valuePointer, 2), "Nem sikerult beallitani a WIA tulajdonsagot: " + id);
            }
            catch (Exception error)
            {
                throw new InvalidOperationException("WIA tulajdonsaghiba (" + id + " = " + value + "): " + error.Message, error);
            }
            finally
            {
                if (valuePointer != IntPtr.Zero) Marshal.FreeCoTaskMem(valuePointer);
                if (specPointer != IntPtr.Zero) Marshal.FreeCoTaskMem(specPointer);
            }
        }

        private static void SetGuid(IWiaPropertyStorage storage, uint id, Guid value)
        {
            IntPtr pointer = Marshal.AllocCoTaskMem(16);
            IntPtr specPointer = IntPtr.Zero;
            IntPtr valuePointer = IntPtr.Zero;
            try
            {
                Marshal.StructureToPtr(value, pointer, false);
                specPointer = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(PropSpec)));
                valuePointer = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(PropVariant)));
                Marshal.StructureToPtr(PropSpec.FromId(id), specPointer, false);
                Marshal.StructureToPtr(PropVariant.FromGuidPointer(pointer), valuePointer, false);
                try
                {
                    Check(storage.WriteMultiple(1, specPointer, valuePointer, 2), "Nem sikerult beallitani a WIA formatumot");
                }
                catch (Exception error)
                {
                    throw new InvalidOperationException("WIA formatumhiba (" + id + " = " + value + "): " + error.Message, error);
                }
            }
            finally
            {
                if (valuePointer != IntPtr.Zero) Marshal.FreeCoTaskMem(valuePointer);
                if (specPointer != IntPtr.Zero) Marshal.FreeCoTaskMem(specPointer);
                Marshal.FreeCoTaskMem(pointer);
            }
        }

        private static void Check(int result, string message)
        {
            if (result < 0) throw new COMException(message + " (0x" + result.ToString("X8") + ")", result);
        }

        private static void ReleaseCom(object value)
        {
            if (value != null && Marshal.IsComObject(value)) Marshal.FinalReleaseComObject(value);
        }

        private static string Clean(string value)
        {
            return (value ?? "").Replace('\r', ' ').Replace('\n', ' ').Replace('|', '/');
        }
    }
}
