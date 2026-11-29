const renameSource = String.raw`
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class SmartMDMove {
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh,
            WriteLow, WriteHigh, Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, IntPtr data, uint size);

    static SafeFileHandle Open(string path, bool directory) {
        uint access = directory ? 0xA0u : 0x80010000u;
        uint sharing = directory ? 3u : 1u;
        SafeFileHandle handle = CreateFileW(path, access, sharing, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            FileInfo info;
            if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((info.Attributes & 0x400) != 0 || directory != ((info.Attributes & 0x10) != 0))
                throw new IOException("Object type or reparse point");
            var actual = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandleW(handle, actual, (uint)actual.Capacity, 0);
            if (length == 0 || length >= actual.Capacity ||
                !String.Equals(actual.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Path identity changed");
            return handle;
        } catch {
            handle.Dispose();
            throw;
        }
    }

    public static void Move(string source, string target, ulong expectedIndex, string digest) {
        var directories = new Dictionary<string, SafeFileHandle>(StringComparer.OrdinalIgnoreCase);
        try {
            foreach (string file in new[] { source, target }) {
                var directory = new DirectoryInfo(Path.GetDirectoryName(file));
                var parents = new Stack<string>();
                while (directory.Parent != null) {
                    parents.Push(directory.FullName);
                    directory = directory.Parent;
                }
                foreach (string parent in parents) {
                    if (!directories.ContainsKey(parent)) directories.Add(parent, Open(parent, true));
                }
            }
            Rename(source, target, expectedIndex, digest);
        } finally {
            foreach (var handle in directories.Values) handle.Dispose();
        }
    }

    static void Rename(string source, string target, ulong expectedIndex, string digest) {
        using (var handle = Open(source, false)) {
            FileInfo info;
            if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((((ulong)info.IndexHigh << 32) | info.IndexLow) != expectedIndex)
                throw new IOException("Source identity changed");
            using (var contents = new FileStream(handle, FileAccess.Read))
            using (var hash = SHA256.Create()) {
                string actual = BitConverter.ToString(hash.ComputeHash(contents)).Replace("-", "");
                if (!String.Equals(actual, digest, StringComparison.OrdinalIgnoreCase))
                    throw new IOException("Source content changed");
                byte[] name = Encoding.Unicode.GetBytes(target);
                int rootOffset = IntPtr.Size;
                int lengthOffset = 2 * IntPtr.Size;
                int nameOffset = lengthOffset + 4;
                var data = Marshal.AllocHGlobal(nameOffset + name.Length + 2);
                try {
                    Marshal.WriteInt32(data, 0, 0);
                    Marshal.WriteIntPtr(data, rootOffset, IntPtr.Zero);
                    Marshal.WriteInt32(data, lengthOffset, name.Length);
                    Marshal.Copy(name, 0, IntPtr.Add(data, nameOffset), name.Length);
                    Marshal.WriteInt16(data, nameOffset + name.Length, 0);
                    if (!SetFileInformationByHandle(handle, 3, data, (uint)(nameOffset + name.Length + 2)))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                } finally { Marshal.FreeHGlobal(data); }
            }
        }
    }
}
`;

export async function moveWindowsOrganizeFile(from: string, to: string, fileIndex: string, digest: string): Promise<void> {
    const path = require("path") as typeof import("path");
    const childProcess = require("child_process") as typeof import("child_process");
    const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const data = Buffer.from(JSON.stringify([from, to, fileIndex, digest]), "utf8").toString("base64");
    const script = "$ErrorActionPreference='Stop';" +
        "Add-Type -TypeDefinition @'\n" + renameSource + "\n'@\n" +
        "$p=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + data + "'))); " +
        "[SmartMDMove]::Move($p[0],$p[1],[UInt64]::Parse($p[2]),$p[3])";
    await new Promise<void>((resolve, reject) => {
        childProcess.execFile(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 15000 },
        (error, _, stderr) => error ? reject(new Error(stderr.toString().match(/\b(?:Source identity changed|Source content changed|Path identity changed)\b/i)?.[0] || "Windows 未能安全移动文件")) : resolve());
    });
}
