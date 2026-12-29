// The stand-in CLIs on Windows. The real CLIs are .exe files there, and Node starts nothing else without a shell, so smoke.js
// builds this with the C# compiler that comes with Windows and copies it to claude.exe, codex.exe and so on.
// Next to it is launcher.txt with two lines: the path of node.exe and the path of stand-in.js. It runs
//   node.exe stand-in.js <its own name> <its arguments, unchanged>
// on its own input and output, and ends with the same exit code.
using System;
using System.IO;
using System.Runtime.InteropServices;

static class Launcher
{
    const int UseStdHandles = 0x100;
    const int Inherit = 1;
    const uint Forever = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int cb;
        public string reserved, desktop, title;
        public int x, y, xSize, ySize, xChars, yChars, fill, flags;
        public short showWindow, reserved2Size;
        public IntPtr reserved2, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public int processId, threadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, string line, IntPtr processAttrs, IntPtr threadAttrs, bool inherit,
        int flags, IntPtr env, string cwd, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll")]
    static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);

    // One of this program's own input and output handles, marked so the child gets it.
    static IntPtr Std(int which)
    {
        IntPtr handle = GetStdHandle(which);
        SetHandleInformation(handle, Inherit, Inherit);
        return handle;
    }

    // The command line after the program's own name, exactly as it was given.
    static string RawArguments()
    {
        string line = Environment.CommandLine;
        int end = line.StartsWith("\"") ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        return end <= 0 ? "" : line.Substring(end).Trim();
    }

    static int Main()
    {
        string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
        string[] paths = File.ReadAllLines(Path.Combine(Path.GetDirectoryName(self), "launcher.txt"));
        // The file name on disk, not the assembly's: every copy has the assembly name it was built with.
        string name = Path.GetFileNameWithoutExtension(self);
        string line = "\"" + paths[0] + "\" \"" + paths[1] + "\" " + name + " " + RawArguments();
        // Ctrl+C is for the program in the terminal, not for this launcher.
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
        StartupInfo startup = new StartupInfo();
        startup.cb = Marshal.SizeOf(typeof(StartupInfo));
        startup.flags = UseStdHandles;
        startup.input = Std(-10);
        startup.output = Std(-11);
        startup.error = Std(-12);
        ProcessInfo info;
        if (!CreateProcessW(paths[0], line, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out info))
        {
            Console.Error.WriteLine("launcher: could not start node, error " + Marshal.GetLastWin32Error());
            return 127;
        }
        WaitForSingleObject(info.process, Forever);
        int code;
        GetExitCodeProcess(info.process, out code);
        return code;
    }
}
