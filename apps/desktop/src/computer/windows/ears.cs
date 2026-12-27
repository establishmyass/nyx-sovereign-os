// Hears the owner's own mouse and keyboard on Windows, in every program, and says so on its output.
// PowerShell compiles it when it starts (see windows.js), so it is C# 5, which every Windows can read.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace Nyx
{
    public static class Ears
    {
        // What hands.cs sends has this sign on it. Everything else is the owner's, also through a remote desktop.
        static readonly UIntPtr HERS = new UIntPtr(0x4E5958);
        const int MOUSE = 14, KEYBOARD = 13, MOVE = 0x200, KEY_DOWN = 0x100, KEY_UP = 0x101, ALT_DOWN = 0x104, ALT_UP = 0x105, ESCAPE = 0x1B;
        static readonly int[] PRESSES = { 0x201, 0x204, 0x207, 0x20A, 0x20B, 0x20E };
        const int FLUSH_MS = 10, LOOK_MS = 60, BEAT_MS = 1000, SLACK_MS = 60, LATE_LOOKS = 5;

        delegate IntPtr Hook(int code, IntPtr kind, IntPtr data);
        struct Place { public int X, Y; }
        struct MouseData { public Place At; public uint Data, Flags, Time; public UIntPtr Sender; }
        struct KeyData { public uint Key, Scan, Flags, Time; public UIntPtr Sender; }
        struct Message { public IntPtr Window; public uint Kind; public IntPtr A, B; public uint Time; public Place At; }
        struct LastInput { public uint Size, Time; }

        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, Hook hook, IntPtr module, uint thread);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr kind, IntPtr data);
        [DllImport("user32.dll")] static extern int GetMessage(out Message message, IntPtr window, uint from, uint to);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out Place at);
        [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
        [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr how);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

        static readonly object gate = new object();
        static readonly Queue<string> news = new Queue<string>();
        static readonly HashSet<uint> down = new HashSet<uint>();
        static double moved;
        // When the hooks saw something last, by the clock of Windows.
        static uint heardAt;
        static string problem;
        // The system only borrows these, so they have to stay.
        static readonly Hook onMouse = OnMouse, onKey = OnKey;

        static IntPtr OnMouse(int code, IntPtr kind, IntPtr data)
        {
            if (code >= 0)
            {
                MouseData mouse = (MouseData)Marshal.PtrToStructure(data, typeof(MouseData));
                lock (gate)
                {
                    heardAt = mouse.Time;
                    if (mouse.Sender != HERS)
                    {
                        Place before;
                        if ((int)kind == MOVE && GetCursorPos(out before)) moved += Math.Sqrt(Math.Pow(mouse.At.X - before.X, 2) + Math.Pow(mouse.At.Y - before.Y, 2));
                        else if (Array.IndexOf(PRESSES, (int)kind) >= 0) news.Enqueue("{\"hand\":{\"kind\":\"press\"}}");
                    }
                }
            }
            return CallNextHookEx(IntPtr.Zero, code, kind, data);
        }

        static IntPtr OnKey(int code, IntPtr kind, IntPtr data)
        {
            if (code >= 0)
            {
                KeyData key = (KeyData)Marshal.PtrToStructure(data, typeof(KeyData));
                lock (gate)
                {
                    heardAt = key.Time;
                    if (key.Sender != HERS)
                    {
                        if ((int)kind == KEY_UP || (int)kind == ALT_UP) down.Remove(key.Key);
                        // A key that is held says so again and again.
                        else if (down.Add(key.Key)) news.Enqueue("{\"hand\":{\"kind\":\"key\",\"isEscape\":" + (key.Key == ESCAPE ? "true" : "false") + "}}");
                    }
                }
            }
            return CallNextHookEx(IntPtr.Zero, code, kind, data);
        }

        static void Listen()
        {
            // Otherwise the two places that make a way are counted in points of different sizes.
            try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            IntPtr module = GetModuleHandle(null);
            lock (gate)
            {
                if (SetWindowsHookEx(MOUSE, onMouse, module, 0) == IntPtr.Zero || SetWindowsHookEx(KEYBOARD, onKey, module, 0) == IntPtr.Zero)
                    problem = "Windows doesn't let Nyx hear mouse and keyboard (" + Marshal.GetLastWin32Error() + ").";
                else news.Enqueue("{\"isReady\":true}");
            }
            Message message;
            while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { }
        }

        static uint LastInputAt()
        {
            LastInput info = new LastInput();
            info.Size = (uint)Marshal.SizeOf(typeof(LastInput));
            return GetLastInputInfo(ref info) ? info.Time : 0;
        }

        public static void Run()
        {
            // The app only holds this line open. When it is gone, nobody needs ears.
            Thread line = new Thread(() => { while (Console.In.Read() >= 0) { } Environment.Exit(0); });
            Thread hooks = new Thread(Listen);
            line.IsBackground = hooks.IsBackground = true;
            line.Start();
            uint unheard = LastInputAt();
            lock (gate) heardAt = unheard;
            int late = 0;
            hooks.Start();
            for (int time = 0; ; time += FLUSH_MS)
            {
                Thread.Sleep(FLUSH_MS);
                List<string> say = new List<string>();
                lock (gate)
                {
                    if (problem != null) throw new Exception(problem);
                    if (moved > 0) say.Add("{\"hand\":{\"kind\":\"move\",\"by\":" + ((int)Math.Ceiling(moved)) + "}}");
                    moved = 0;
                    while (news.Count > 0) say.Add(news.Dequeue());
                }
                if (time % LOOK_MS == 0)
                {
                    // Windows tells no hook what goes to a program with more rights, or to one that reads fingers and pens
                    // itself, and it drops a slow hook without a word. It still knows that there was something.
                    // A busy computer tells its hooks a little later than it knows itself, so one look isn't enough.
                    lock (gate)
                    {
                        if (unheard - heardAt <= SLACK_MS || unheard - heardAt >= int.MaxValue) late = 0;
                        else if (++late >= LATE_LOOKS) { say.Add("{\"hand\":{\"kind\":\"press\"}}"); heardAt = unheard; late = 0; }
                    }
                    unheard = LastInputAt();
                }
                if (time % BEAT_MS == 0) say.Add("{\"beat\":true}");
                foreach (string words in say) Console.Out.WriteLine(words);
                if (say.Count > 0) Console.Out.Flush();
            }
        }
    }
}
