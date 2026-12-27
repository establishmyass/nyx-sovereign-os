// Sees and does on Windows what desk.js asks for: one line of JSON for each question and each answer. It decides nothing.
// PowerShell compiles it when it starts (see windows.js), so it is C# 5, which every Windows can read.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using Dict = System.Collections.Generic.Dictionary<string, object>;

namespace Nyx
{
    static class Win
    {
        public delegate bool Each(IntPtr window, IntPtr more);
        public struct Area { public int Left, Top, Right, Bottom; }
        public struct MouseInput { public int X, Y, Data; public uint Flags, Time; public UIntPtr Sender; }
        public struct KeyInput { public ushort Key, Scan; public uint Flags, Time; public UIntPtr Sender; }
        [StructLayout(LayoutKind.Explicit)] public struct Either { [FieldOffset(0)] public MouseInput Mouse; [FieldOffset(0)] public KeyInput Key; }
        public struct Input { public uint Kind; public Either What; }
        public struct Monitor { public uint Size; public Area All, Work; public uint Flags; }

        [DllImport("user32.dll")] public static extern bool EnumWindows(Each each, IntPtr more);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr window, Each each, IntPtr more);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Area area);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int which);
        [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr window, out uint color, out byte alpha, out uint flags);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, StringBuilder text, int most);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr window, StringBuilder text, int most);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
        [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr window, uint how);
        [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr monitor, ref Monitor info);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, Input[] inputs, int size);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int which);
        [DllImport("user32.dll")] public static extern IntPtr GetKeyboardLayout(uint thread);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanEx(char letter, IntPtr layout);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint key, uint how);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr how);
        [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr how);
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int which, out int value, int size);
        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowArea(IntPtr window, int which, out Area value, int size);
        [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint rights, bool inherit, uint process);
        [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder text, ref uint length);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder text);
    }

    /** A window that can be seen, and whose it is. */
    class Seen { public IntPtr Window; public uint Process; public string App; public Win.Area Area; public bool IsOverlay; }

    /** One name for each app: the one in the start menu, or else what the program says about itself. */
    static class Apps
    {
        static readonly Dictionary<string, string> byId = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        static readonly Dictionary<string, string> byPath = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        static readonly Dictionary<string, string> byName = new Dictionary<string, string>();
        // By the file and not by the number of the process, because Windows soon gives that number to another program.
        static readonly Dictionary<string, string> byFile = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        static Thread reading;

        public static void Read()
        {
            // The shell wants a thread of this kind.
            reading = new Thread(() => { try { ReadStartMenu(); } catch (Exception) { /* Then programs go by what they say about themselves. */ } });
            reading.SetApartmentState(ApartmentState.STA);
            reading.IsBackground = true;
            reading.Start();
        }
        static object Get(object from, string name, params object[] more)
        {
            return from.GetType().InvokeMember(name, BindingFlags.InvokeMethod | BindingFlags.GetProperty, null, from, more);
        }
        static void ReadStartMenu()
        {
            object shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
            object items = Get(Get(shell, "NameSpace", "shell:AppsFolder"), "Items");
            int count = (int)Get(items, "Count");
            for (int i = 0; i < count; i += 1)
            {
                object item = Get(items, "Item", i);
                string name = (string)Get(item, "Name"), id = (string)Get(item, "Path");
                byId[id] = name;
                if (!byName.ContainsKey(name)) byName[name] = id;
                string path = Get(item, "ExtendedProperty", "System.Link.TargetParsingPath") as string;
                string words = Get(item, "ExtendedProperty", "System.Link.Arguments") as string;
                // Several entries can start the same program, each with something else in it. The plain one names it.
                if (!string.IsNullOrEmpty(path) && string.IsNullOrEmpty(words) && !byPath.ContainsKey(path)) byPath[path] = name;
            }
        }
        public static IEnumerable<string> Names { get { reading.Join(); return byName.Keys; } }
        public static string IdOf(string name) { reading.Join(); string id; return byName.TryGetValue(name, out id) ? id : null; }

        static string PathOf(uint process, out string id)
        {
            id = null;
            IntPtr handle = Win.OpenProcess(0x1000, false, process);
            if (handle == IntPtr.Zero) return null;
            try
            {
                StringBuilder text = new StringBuilder(1024);
                uint length = 1024;
                if (Win.GetApplicationUserModelId(handle, ref length, text) == 0) id = text.ToString();
                text = new StringBuilder(1024);
                length = 1024;
                return Win.QueryFullProcessImageName(handle, 0, text, ref length) ? text.ToString() : null;
            }
            finally { Win.CloseHandle(handle); }
        }
        static bool Ends(string path, string name) { return path != null && path.EndsWith("\\" + name, StringComparison.OrdinalIgnoreCase); }

        public static string Of(IntPtr window, uint process)
        {
            reading.Join();
            string name, id, path = PathOf(process, out id);
            if (Ends(path, "ApplicationFrameHost.exe"))
            {
                // This one only draws the frame around apps of others.
                uint inside = 0;
                Win.EnumChildWindows(window, (child, more) => { uint its; Win.GetWindowThreadProcessId(child, out its); if (its != process) inside = its; return inside == 0; }, IntPtr.Zero);
                return inside == 0 ? "Windows" : Of(window, inside);
            }
            if (Ends(path, "explorer.exe"))
            {
                // The same program shows folders, and also the desktop and the bar from which every other one can be started.
                StringBuilder kind = new StringBuilder(256);
                Win.GetClassName(window, kind, 256);
                if (Array.IndexOf(new[] { "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW" }, kind.ToString()) >= 0) return "Windows";
                return NameOf(id, path);
            }
            if (path == null) return NameOf(id, path) ?? ProcessName(process);
            if (!byFile.TryGetValue(path + "|" + id, out name)) byFile[path + "|" + id] = name = NameOf(id, path);
            return name;
        }
        static string NameOf(string id, string path)
        {
            string name;
            if (id != null && byId.TryGetValue(id, out name)) return name;
            if (path == null) return null;
            if (byPath.TryGetValue(path, out name)) return name;
            try { name = FileVersionInfo.GetVersionInfo(path).FileDescription; } catch (Exception) { name = null; }
            return string.IsNullOrWhiteSpace(name) ? Path.GetFileNameWithoutExtension(path) : name.Trim();
        }
        static string ProcessName(uint process) { try { return Process.GetProcessById((int)process).ProcessName; } catch (Exception) { return "Another program"; } }
    }

    public static class Hands
    {
        // ears.cs knows by this sign what isn't the owner's hand.
        static readonly UIntPtr HERS = new UIntPtr(0x4E5958);
        const int MOST_THINGS = 400, MOST_LETTERS = 2000;
        const uint MOVE = 1, LEFT_DOWN = 2, LEFT_UP = 4, RIGHT_DOWN = 8, RIGHT_UP = 0x10, WHEEL = 0x800, ALL_SCREENS = 0x4000, ABSOLUTE = 0x8000;
        const uint KEY_IS_EXTENDED = 1, KEY_UP = 2, KEY_IS_LETTER = 4;

        static readonly Dictionary<ControlType, string> KINDS = new Dictionary<ControlType, string>
        {
            { ControlType.Button, "button" }, { ControlType.SplitButton, "button" }, { ControlType.CheckBox, "checkbox" }, { ControlType.RadioButton, "radio button" },
            { ControlType.ComboBox, "menu button" }, { ControlType.Edit, "text field" }, { ControlType.Hyperlink, "link" }, { ControlType.MenuItem, "menu item" },
            { ControlType.TabItem, "tab" }, { ControlType.ListItem, "list item" }, { ControlType.TreeItem, "list item" }, { ControlType.DataItem, "list item" },
            { ControlType.Slider, "slider" }, { ControlType.Spinner, "number field" }, { ControlType.Text, "text" },
        };
        static readonly Dictionary<string, ushort> KEYS = new Dictionary<string, ushort>
        {
            { "Enter", 0x0D }, { "Tab", 0x09 }, { "Escape", 0x1B }, { "Space", 0x20 }, { "Backspace", 0x08 }, { "Delete", 0x2E }, { "Insert", 0x2D }, { "Home", 0x24 }, { "End", 0x23 },
            { "PageUp", 0x21 }, { "PageDown", 0x22 }, { "ArrowLeft", 0x25 }, { "ArrowUp", 0x26 }, { "ArrowRight", 0x27 }, { "ArrowDown", 0x28 },
            { "Control", 0x11 }, { "Alt", 0x12 }, { "Shift", 0x10 }, { "Meta", 0x5B },
        };
        static uint owner;
        static Dictionary<string, AutomationElement> things = new Dictionary<string, AutomationElement>();

        // ── What can be seen ──

        static Dict Box(double x, double y, double width, double height)
        {
            return new Dict { { "x", (int)Math.Round(x) }, { "y", (int)Math.Round(y) }, { "width", (int)Math.Round(width) }, { "height", (int)Math.Round(height) } };
        }
        static bool Has(Win.Area area, int x, int y) { return x >= area.Left && x < area.Right && y >= area.Top && y < area.Bottom; }
        static string TextOf(IntPtr window) { StringBuilder text = new StringBuilder(512); Win.GetWindowText(window, text, 512); return text.ToString(); }

        /** Every window that can be seen, the one on top first. */
        static List<Seen> Windows(string overlay)
        {
            List<Seen> all = new List<Seen>();
            Win.EnumWindows((window, more) =>
            {
                int isAway, look = Win.GetWindowLong(window, -20);
                if (!Win.IsWindowVisible(window) || Win.IsIconic(window) || (Win.DwmGetWindowAttribute(window, 14, out isAway, 4) == 0 && isAway != 0)) return true;
                Win.Area area;
                // Without the wide shadow that nobody sees.
                if (Win.DwmGetWindowArea(window, 9, out area, 16) != 0 && !Win.GetWindowRect(window, out area)) return true;
                if (area.Right <= area.Left || area.Bottom <= area.Top) return true;
                uint process, color, flags;
                byte alpha;
                Win.GetWindowThreadProcessId(window, out process);
                bool isOverlay = process == owner && TextOf(window) == overlay;
                bool isLayered = (look & 0x80000) != 0;
                if (isLayered && Win.GetLayeredWindowAttributes(window, out color, out alpha, out flags) && (flags & 2) != 0 && alpha == 0) return true;
                // Some helpers of games lay an empty sheet over the whole screen, and every click goes through it. Nothing would be left to see.
                if (!isOverlay && isLayered && (look & 0x20) != 0 && CoversScreen(window, area)) return true;
                all.Add(new Seen { Window = window, Process = process, App = Apps.Of(window, process), Area = area, IsOverlay = isOverlay });
                return true;
            }, IntPtr.Zero);
            return all;
        }
        static Win.Area ScreenOf(IntPtr window)
        {
            Win.Monitor info = new Win.Monitor();
            info.Size = (uint)Marshal.SizeOf(typeof(Win.Monitor));
            if (!Win.GetMonitorInfo(Win.MonitorFromWindow(window, 2), ref info)) throw new Exception("Windows shows no screen.");
            return info.All;
        }
        static bool CoversScreen(IntPtr window, Win.Area area)
        {
            Win.Area all = ScreenOf(window);
            return area.Left <= all.Left && area.Top <= all.Top && area.Right >= all.Right && area.Bottom >= all.Bottom;
        }
        static IntPtr Front(out uint process, out string app)
        {
            IntPtr front = Win.GetForegroundWindow();
            // While one window goes and the next one comes, there is none for a moment.
            for (int i = 0; front == IntPtr.Zero && i < 10; i += 1) { Thread.Sleep(20); front = Win.GetForegroundWindow(); }
            Win.GetWindowThreadProcessId(front, out process);
            app = front == IntPtr.Zero ? "Windows" : Apps.Of(front, process);
            return front;
        }

        static T Kept<T>(AutomationElement element, AutomationProperty property, T otherwise)
        {
            object value = element.GetCachedPropertyValue(property, true);
            return value is T ? (T)value : otherwise;
        }
        static CacheRequest Wanted()
        {
            CacheRequest wanted = new CacheRequest();
            foreach (AutomationProperty property in new[] {
                AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsPasswordProperty, AutomationElement.HasKeyboardFocusProperty,
                AutomationElement.IsKeyboardFocusableProperty, AutomationElement.RuntimeIdProperty, AutomationElement.IsTextPatternAvailableProperty, ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty,
                TogglePattern.ToggleStateProperty, SelectionItemPattern.IsSelectedProperty }) wanted.Add(property);
            return wanted;
        }
        /** A whole document counts as a field when somebody can write in it, and as a frame around other things when not. */
        static string KindOf(AutomationElement element)
        {
            ControlType type = Kept<ControlType>(element, AutomationElement.ControlTypeProperty, null);
            string kind;
            if (type != null && KINDS.TryGetValue(type, out kind)) return kind;
            return type == ControlType.Document && Kept(element, AutomationElement.IsKeyboardFocusableProperty, false) && !Kept(element, ValuePattern.IsReadOnlyProperty, false) ? "text field" : null;
        }
        static string ValueOf(AutomationElement element, string kind)
        {
            object state = element.GetCachedPropertyValue(TogglePattern.ToggleStateProperty, true);
            if (state is ToggleState) return (ToggleState)state == ToggleState.On ? "on" : (ToggleState)state == ToggleState.Off ? "off" : "partly";
            if ((kind == "tab" || kind == "list item" || kind == "radio button") && Kept(element, SelectionItemPattern.IsSelectedProperty, false)) return "chosen";
            string value = Kept<string>(element, ValuePattern.ValueProperty, null);
            if (value == null && kind == "text field" && Kept(element, AutomationElement.IsTextPatternAvailableProperty, false))
            {
                try { value = ((TextPattern)element.GetCurrentPattern(TextPattern.Pattern)).DocumentRange.GetText(MOST_LETTERS); } catch (Exception) { return null; }
            }
            return value == null || value.Length <= MOST_LETTERS ? value : value.Substring(0, MOST_LETTERS);
        }
        static void Read(IntPtr window, List<object> list, Dictionary<string, AutomationElement> found)
        {
            using (Wanted().Activate())
            {
                Condition isThere = new AndCondition(new PropertyCondition(AutomationElement.IsOffscreenProperty, false), Automation.ControlViewCondition);
                foreach (AutomationElement element in AutomationElement.FromHandle(window).FindAll(TreeScope.Descendants, isThere))
                {
                    if (list.Count >= MOST_THINGS) return;
                    string kind = KindOf(element);
                    if (kind == null) continue;
                    string name = Kept(element, AutomationElement.NameProperty, "");
                    bool takesSecret = Kept(element, AutomationElement.IsPasswordProperty, false);
                    string value = takesSecret || kind == "text" ? null : ValueOf(element, kind);
                    if (kind == "text" && string.IsNullOrWhiteSpace(name)) continue;
                    int[] parts = element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty) as int[];
                    if (parts == null) continue;
                    string key = string.Join(".", parts);
                    if (found.ContainsKey(key)) continue;
                    found[key] = element;
                    Dict thing = new Dict { { "key", key }, { "kind", kind }, { "name", name.Length > 300 ? name.Substring(0, 300) : name } };
                    if (value != null && value != name) thing["value"] = value;
                    if (takesSecret) thing["takesSecret"] = true;
                    if (Kept(element, AutomationElement.HasKeyboardFocusProperty, false)) thing["hasKeyboard"] = true;
                    System.Windows.Rect area = Kept(element, AutomationElement.BoundingRectangleProperty, System.Windows.Rect.Empty);
                    if (!area.IsEmpty && area.Width > 0 && area.Height > 0) thing["area"] = Box(area.X, area.Y, area.Width, area.Height);
                    list.Add(thing);
                }
            }
        }
        static object Look(Dict question)
        {
            uint process;
            string app;
            IntPtr front = Front(out process, out app);
            List<Seen> windows = Windows((string)question["overlay"]);
            List<object> list = new List<object>();
            Dictionary<string, AutomationElement> found = new Dictionary<string, AutomationElement>();
            if (((object[])question["apps"]).Contains(app))
            {
                // Open menus and lists are windows of their own, above the one in front.
                foreach (Seen above in windows.TakeWhile(item => item.Window != front).Where(item => item.Process == process && !item.IsOverlay)) Read(above.Window, list, found);
                Read(front, list, found);
            }
            things = found;
            return new Dict { { "app", app }, { "title", TextOf(front) }, { "things", list }, { "windows", windows.Select(item => {
                Dict window = new Dict { { "app", item.App }, { "area", Box(item.Area.Left, item.Area.Top, item.Area.Right - item.Area.Left, item.Area.Bottom - item.Area.Top) } };
                if (item.IsOverlay) window["isOverlay"] = true;
                return window;
            }).ToList() } };
        }
        static object FrontNow()
        {
            uint process;
            string app;
            Front(out process, out app);
            Dict answer = new Dict { { "app", app } };
            try
            {
                using (Wanted().Activate())
                {
                    AutomationElement focus = AutomationElement.FocusedElement.GetUpdatedCache(CacheRequest.Current);
                    answer["takesSecret"] = Kept(focus, AutomationElement.IsPasswordProperty, false);
                    answer["focus"] = new Dict { { "kind", KindOf(focus) ?? "" }, { "name", Kept(focus, AutomationElement.NameProperty, "") } };
                }
            }
            // When nobody can say what has the keyboard, it may be a password.
            catch (Exception) { answer["takesSecret"] = true; }
            return answer;
        }
        static object Shoot()
        {
            Win.Area area = ScreenOf(Win.GetForegroundWindow());
            int width = area.Right - area.Left, height = area.Bottom - area.Top;
            using (Bitmap picture = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            using (Graphics graphics = Graphics.FromImage(picture))
            using (MemoryStream png = new MemoryStream())
            {
                try { graphics.CopyFromScreen(area.Left, area.Top, 0, 0, picture.Size); } catch (Exception) { throw new Exception("Windows gives no picture of the screen right now."); }
                picture.Save(png, ImageFormat.Png);
                return new Dict { { "area", Box(area.Left, area.Top, width, height) }, { "png", Convert.ToBase64String(png.ToArray()) } };
            }
        }

        // ── What she does ──

        static void Send(List<Win.Input> inputs)
        {
            if (Win.SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(Win.Input))) != inputs.Count)
                throw new Exception("Windows didn't let it through. The program in front may run as administrator, and only the owner can use it then.");
        }
        static Win.Input Mouse(uint flags, int x, int y, int data)
        {
            Win.Input input = new Win.Input();
            // Windows counts from 0 to 65535 over all screens, and the middle of a point is what surely hits it.
            int left = Win.GetSystemMetrics(76), top = Win.GetSystemMetrics(77), width = Win.GetSystemMetrics(78), height = Win.GetSystemMetrics(79);
            input.What.Mouse.X = (int)(((x - left) + 0.5) * 65536 / width);
            input.What.Mouse.Y = (int)(((y - top) + 0.5) * 65536 / height);
            input.What.Mouse.Data = data;
            input.What.Mouse.Flags = flags | ABSOLUTE | ALL_SCREENS | MOVE;
            input.What.Mouse.Sender = HERS;
            return input;
        }
        static Win.Input Key(ushort key, ushort scan, uint flags)
        {
            Win.Input input = new Win.Input();
            input.Kind = 1;
            input.What.Key.Key = key;
            input.What.Key.Scan = scan;
            input.What.Key.Flags = flags;
            input.What.Key.Sender = HERS;
            return input;
        }
        static Win.Input Key(ushort key, bool isUp)
        {
            bool isExtended = (key >= 0x21 && key <= 0x28) || key == 0x2D || key == 0x2E || key == 0x5B;
            return Key(key, (ushort)Win.MapVirtualKey(key, 0), (isExtended ? KEY_IS_EXTENDED : 0) | (isUp ? KEY_UP : 0));
        }
        static void MouseAt(Dict at, uint flags, int data) { Send(new List<Win.Input> { Mouse(flags, (int)at["x"], (int)at["y"], data) }); }

        /** What the thing itself can do when it is pressed, or nothing. */
        static ThreadStart ActionOf(AutomationElement thing)
        {
            object pattern;
            if (thing.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return ((InvokePattern)pattern).Invoke;
            if (thing.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) return ((TogglePattern)pattern).Toggle;
            if (thing.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) return ((SelectionItemPattern)pattern).Select;
            if (thing.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
            {
                ExpandCollapsePattern fold = (ExpandCollapsePattern)pattern;
                return fold.Current.ExpandCollapseState == ExpandCollapseState.Collapsed ? (ThreadStart)fold.Expand : fold.Collapse;
            }
            return null;
        }
        /** Some programs answer only when the question that they open is closed again. Then it was sent all the same. */
        static void Start(ThreadStart action)
        {
            Exception problem = null;
            Thread thread = new Thread(() => { try { action(); } catch (Exception e) { problem = e; } });
            thread.IsBackground = true;
            thread.Start();
            if (thread.Join(2000) && problem != null) throw problem;
        }
        static AutomationElement Thing(string key)
        {
            AutomationElement thing;
            if (!things.TryGetValue(key, out thing)) throw new Exception("It isn't there any more. Look again.");
            if (!thing.Current.IsEnabled) throw new Exception("It is switched off right now.");
            return thing;
        }
        static void Press(Dict question)
        {
            object at, key;
            question.TryGetValue("at", out at);
            if (question.TryGetValue("key", out key))
            {
                AutomationElement thing = Thing((string)key);
                // The menus of older programs are pressed by UI Automation with a mouse and keys of its own. Those would count as
                // the owner's hand, and could hit what lies above. So she takes her own mouse there.
                bool isOldMenu = thing.Current.ControlType == ControlType.MenuItem && thing.Current.FrameworkId == "Win32";
                ThreadStart action = isOldMenu ? null : ActionOf(thing);
                if (action != null) { Start(action); return; }
            }
            if (at == null) throw new Exception("Something else lies over it. Move that away first.");
            // Windows counts the buttons as they lie, and people who write with the left hand swap them.
            bool isRight = ((string)question["button"] == "right") != (Win.GetSystemMetrics(23) != 0);
            MouseAt((Dict)at, 0, 0);
            Thread.Sleep(15);
            MouseAt((Dict)at, isRight ? RIGHT_DOWN : LEFT_DOWN, 0);
            Thread.Sleep(15);
            MouseAt((Dict)at, isRight ? RIGHT_UP : LEFT_UP, 0);
        }
        static void Focus(string key)
        {
            AutomationElement thing = Thing(key);
            try { thing.SetFocus(); } catch (InvalidOperationException) { }
            for (int i = 0; !thing.Current.HasKeyboardFocus; i += 1)
            {
                if (i == 10) throw new Exception("This field doesn't take the keyboard by itself. Press on it first, then type without naming it.");
                Thread.Sleep(20);
            }
            PressKeys("End", new object[] { "Control" });
        }
        static void PressKeys(string name, object[] held)
        {
            ushort key;
            List<ushort> keys = held.Select(item => KEYS[(string)item]).ToList();
            if (name.Length > 1 && name[0] == 'F' && !KEYS.ContainsKey(name)) key = (ushort)(0x6F + int.Parse(name.Substring(1)));
            else if (!KEYS.TryGetValue(name, out key))
            {
                if (keys.All(item => item == KEYS["Shift"])) { Type(name); return; }
                uint process;
                short found = Win.VkKeyScanEx(char.ToLowerInvariant(name[0]), Win.GetKeyboardLayout(Win.GetWindowThreadProcessId(Win.GetForegroundWindow(), out process)));
                char plain = char.ToUpperInvariant(name[0]);
                // A keyboard for another script still has the keys for shortcuts where the English letters are.
                if (found == -1 && !(plain >= 'A' && plain <= 'Z')) throw new Exception("There is no key \"" + name + "\" on this keyboard.");
                key = found == -1 ? plain : (ushort)(found & 0xFF);
                if (found != -1 && (found & 0x100) != 0 && !keys.Contains(KEYS["Shift"])) keys.Add(KEYS["Shift"]);
            }
            List<Win.Input> inputs = keys.Select(item => Key(item, false)).ToList();
            inputs.Add(Key(key, false));
            inputs.Add(Key(key, true));
            keys.Reverse();
            inputs.AddRange(keys.Select(item => Key(item, true)));
            Send(inputs);
        }
        static void Type(string text)
        {
            List<Win.Input> inputs = new List<Win.Input>();
            foreach (char letter in text) { inputs.Add(Key(0, letter, KEY_IS_LETTER)); inputs.Add(Key(0, letter, KEY_IS_LETTER | KEY_UP)); }
            Send(inputs);
        }
        static void Scroll(Dict at, int by)
        {
            double scale = 1;
            try { scale = Math.Max(1, Win.GetDpiForWindow(Win.GetForegroundWindow()) / 96.0); } catch (EntryPointNotFoundException) { }
            // One notch of the wheel is about a hundred points, and more than 0 is up.
            for (int left = Math.Max(1, (int)Math.Round(Math.Abs(by) / (100 * scale))); left > 0; left -= 1) MouseAt(at, WHEEL, by < 0 ? 120 : -120);
        }
        static void Open(string app)
        {
            Seen there = Windows("").FirstOrDefault(item => item.App == app) ?? Hidden(app);
            if (there != null)
            {
                if (Win.IsIconic(there.Window)) Win.ShowWindow(there.Window, 9);
                // Windows lets only a program to the front that had the last word from mouse or keyboard. This one moves nothing.
                Win.Input nothing = new Win.Input();
                nothing.What.Mouse.Flags = MOVE;
                nothing.What.Mouse.Sender = HERS;
                // No hook hears of a move that goes nowhere, and ears.cs would take it for the owner's hand. It does hear this key,
                // which no keyboard has, and so it knows that the last word was hers.
                Send(new List<Win.Input> { nothing, Key(0xE8, 0, KEY_UP) });
                Win.SetForegroundWindow(there.Window);
                return;
            }
            string id = Apps.IdOf(app);
            if (id == null) throw new Exception("There is no app \"" + app + "\" on this computer.");
            Process.Start("explorer.exe", "\"shell:AppsFolder\\" + id + "\"");
        }
        /** A window that was made small. */
        static Seen Hidden(string app)
        {
            Seen found = null;
            Win.EnumWindows((window, more) =>
            {
                uint process;
                Win.GetWindowThreadProcessId(window, out process);
                if (Win.IsWindowVisible(window) && Win.IsIconic(window) && Apps.Of(window, process) == app) found = new Seen { Window = window };
                return found == null;
            }, IntPtr.Zero);
            return found;
        }

        // ── Questions and answers ──

        static object Answer(Dict question)
        {
            switch ((string)question["do"])
            {
                case "missing": Win.GetForegroundWindow(); return new object[0];
                case "apps": return Windows("").Select(item => item.App).Concat(Apps.Names).Where(name => name != "Windows").Distinct().Select(name => new Dict { { "name", name } }).ToList();
                case "look": return Look(question);
                case "front": return FrontNow();
                case "shoot": return Shoot();
                case "press": Press(question); return true;
                case "focus": Focus((string)question["key"]); return true;
                case "type": Type((string)question["text"]); return true;
                case "key": PressKeys((string)question["key"], (object[])question["held"]); return true;
                case "scroll": Scroll((Dict)question["at"], (int)question["by"]); return true;
                case "mouse":
                    bool isSwapped = Win.GetSystemMetrics(23) != 0;
                    string what = (string)question["what"];
                    MouseAt((Dict)question["at"], what == "down" ? (isSwapped ? RIGHT_DOWN : LEFT_DOWN) : what == "up" ? (isSwapped ? RIGHT_UP : LEFT_UP) : 0, 0);
                    return true;
                case "open": Open((string)question["app"]); return true;
                default: throw new Exception("Nobody here knows this question.");
            }
        }
        static string WordsOf(Exception e)
        {
            if (e is ElementNotEnabledException) return "It is switched off right now.";
            if (e is ElementNotAvailableException) return "It isn't there any more. Look again.";
            return e.Message;
        }
        static void Serve()
        {
            try { Win.SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = int.MaxValue;
            Stream output = Console.OpenStandardOutput();
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                Dict question = (Dict)json.DeserializeObject(line);
                Dict answer = new Dict { { "id", question["id"] } };
                try { answer["ok"] = Answer(question); } catch (Exception e) { answer["error"] = WordsOf(e); }
                StringBuilder text = new StringBuilder();
                // Only plain signs, so that no code page can change a letter.
                foreach (char letter in json.Serialize(answer)) { if (letter < 127) text.Append(letter); else text.Append("\\u").Append(((int)letter).ToString("x4")); }
                byte[] bytes = Encoding.ASCII.GetBytes(text.Append('\n').ToString());
                output.Write(bytes, 0, bytes.Length);
                output.Flush();
            }
        }
        public static void Run(int ownerProcess)
        {
            owner = (uint)ownerProcess;
            // All places in real points of the screen, on every one of them.
            try { Win.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
            Apps.Read();
            // UI Automation asks for a thread without a window.
            Thread thread = new Thread(Serve);
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            thread.Join();
        }
    }
}
