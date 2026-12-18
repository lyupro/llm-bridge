// OW-098 D57: Observe process lifetimes and pipe objects inside the private job.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace D57
{
    public sealed partial class OwnedJob
    {
        private const int TraceLimit = 64;
        private const int PipeLimit = 256;
        private const int NewProcess = 6, ExitProcess = 7, AbnormalExit = 8;
        private const int BasicAccounting = 1, AssociateCompletionPort = 7;
        private const int ProcessBasicInformation = 0, ProcessWow64Information = 26, ProcessHandleInformation = 51;
        private static readonly IntPtr JobKey = new IntPtr(1), FenceKey = new IntPtr(2);
        private readonly object traceGate = new object();
        private readonly List<Entry> entries = new List<Entry>();
        private AutoResetEvent fence;
        private Thread reader;
        private IntPtr port;
        private bool overflow, portError;
        private int imageBudget = 5000; // Worst-case JSON escaping must fit the wire frame.

        private sealed class Entry
        {
            public IntPtr Handle;
            public int Pid;
            public long Seen, Created, Exited;
            public int Parent;
            public string Image, Status = "missed";
            public uint ExitCode;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PortAssociation { public IntPtr Key, Port; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Accounting
        {
            public long User, Kernel, PeriodUser, PeriodKernel;
            public uint Faults, Total, Active, Terminated;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicInfo { public IntPtr Status, Peb, Affinity, Priority, Pid, Parent; }
        [StructLayout(LayoutKind.Sequential)]
        private struct HandleEntry
        {
            public IntPtr Value, HandleCount, PointerCount;
            public uint Access, Type, Flags, Reserved;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatus { public IntPtr Status, Information; }
        [StructLayout(LayoutKind.Sequential)]
        private struct DeviceInfo { public uint Type, Characteristics; }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, IntPtr key, uint threads);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetQueuedCompletionStatus(IntPtr completionPort, out int message,
            out IntPtr key, out IntPtr value, uint timeout);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool PostQueuedCompletionStatus(IntPtr completionPort, int message, IntPtr key, IntPtr value);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int type, ref PortAssociation data, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting data, int length, out int used);
        [DllImport("kernel32.dll")]
        private static extern void GetSystemTimePreciseAsFileTime(out long time);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr process, int kind, out BasicInfo info, int size, out int used);
        [DllImport("ntdll.dll", EntryPoint = "NtQueryInformationProcess")]
        private static extern int QueryProcess(IntPtr process, int kind, IntPtr info, int size, out int used);
        [DllImport("ntdll.dll", EntryPoint = "NtQueryInformationProcess")]
        private static extern int QueryWow64(IntPtr process, int kind, out IntPtr peb, int size, out int used);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetStdHandle(int standard);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] bytes, IntPtr count, out IntPtr read);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target,
            out IntPtr duplicate, uint access, bool inherit, uint options);
        [DllImport("kernelbase.dll")]
        private static extern bool CompareObjectHandles(IntPtr first, IntPtr second);
        [DllImport("ntdll.dll")]
        private static extern int NtQueryVolumeInformationFile(IntPtr file, out IoStatus status,
            out DeviceInfo device, int length, int informationClass);

        private static long Now() { long time; GetSystemTimePreciseAsFileTime(out time); return time; }
        private static string Time(long time) { return time == 0 ? null : time.ToString(CultureInfo.InvariantCulture); }

        private void StartTrace()
        {
            port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
            Check(port != IntPtr.Zero, "Create job completion port");
            var association = new PortAssociation { Key = JobKey, Port = port };
            Check(SetInformationJobObject(job, AssociateCompletionPort, ref association, Marshal.SizeOf(association)),
                "Associate job completion port");
            fence = new AutoResetEvent(false);
            IntPtr queue = port;
            reader = new Thread(() => ReadTrace(queue)) { IsBackground = true };
            reader.Start();
        }

        private void ReadTrace(IntPtr queue)
        {
            try
            {
                int message;
                IntPtr key, value;
                while (GetQueuedCompletionStatus(queue, out message, out key, out value, uint.MaxValue))
                {
                    if (key == FenceKey) { fence.Set(); continue; }
                    if (key != JobKey) continue;
                    long seen = Now();
                    lock (traceGate)
                    {
                        if (job == IntPtr.Zero) return;
                        if (message == NewProcess) Enter(value.ToInt32(), seen);
                        if (message == ExitProcess || message == AbnormalExit)
                        {
                            Entry entry = entries.FindLast(row => row.Pid == value.ToInt32());
                            if (entry != null && entry.Created != 0) UpdateExit(entry);
                        }
                    }
                }
            }
            catch (Exception) { /* Stop trusting the trace if the reader cannot continue. */ }
            finally { lock (traceGate) { portError = true; } }
        }

        private void Enter(int pid, long seen)
        {
            if (entries.Count == TraceLimit) { overflow = true; return; }
            var entry = new Entry { Pid = pid, Seen = seen };
            entries.Add(entry);
            entry.Handle = OpenProcess(0x101000, false, pid);
            long created, exited, kernel, user;
            bool member;
            if (entry.Handle == IntPtr.Zero) return;
            if (!IsProcessInJob(entry.Handle, job, out member) || !member)
            {
                Release(ref entry.Handle);
                return;
            }
            if (!GetProcessTimes(entry.Handle, out created, out exited, out kernel, out user)) return;
            BasicInfo info;
            int used, size = 1024;
            var name = new StringBuilder(size);
            if (NtQueryInformationProcess(entry.Handle, ProcessBasicInformation, out info, Marshal.SizeOf(typeof(BasicInfo)), out used) != 0 ||
                !QueryFullProcessImageName(entry.Handle, 0, name, ref size) || size == 0 || size > imageBudget) return;
            imageBudget -= size;
            entry.Parent = info.Parent.ToInt32();
            entry.Image = name.ToString();
            entry.Created = created;
            UpdateExit(entry);
        }

        private static void UpdateExit(Entry entry)
        {
            if (entry.Status == "exited") return;
            uint wait = WaitForSingleObject(entry.Handle, 0);
            long created, exited, kernel, user;
            uint code;
            if (wait == 258) entry.Status = "alive";
            else if (wait == 0 && GetProcessTimes(entry.Handle, out created, out exited, out kernel, out user) &&
                exited != 0 && GetExitCodeProcess(entry.Handle, out code))
            {
                entry.Exited = exited;
                entry.ExitCode = code;
                entry.Status = "exited";
            }
            else entry.Status = "unknown";
        }

        private int[] MemberPids()
        {
            int size = 8 + TraceLimit * IntPtr.Size;
            IntPtr data = Marshal.AllocHGlobal(size);
            try
            {
                int used;
                if (!QueryList(job, ProcessIdList, data, size, out used)) return null;
                int count = Marshal.ReadInt32(data, 4);
                if (count < 0 || count > TraceLimit || count != Marshal.ReadInt32(data)) return null;
                return Enumerable.Range(0, count).Select(i => Marshal.ReadIntPtr(data, 8 + i * IntPtr.Size).ToInt32()).ToArray();
            }
            finally { Marshal.FreeHGlobal(data); }
        }

        public object Trace()
        {
            bool drained = PostQueuedCompletionStatus(port, 0, FenceKey, IntPtr.Zero) && fence.WaitOne(500);
            lock (traceGate)
            {
                if (!drained) portError = true;
                long from = Now();
                int[] members = MemberPids();
                Accounting before, counts;
                int used, size = Marshal.SizeOf(typeof(Accounting));
                bool firstCount = QueryInformationJobObject(job, BasicAccounting, out before, size, out used);
                foreach (Entry entry in entries) if (entry.Created != 0) UpdateExit(entry);
                bool accounted = QueryInformationJobObject(job, BasicAccounting, out counts, size, out used);
                var alive = new HashSet<int>(entries.Where(e => e.Status == "alive").Select(e => e.Pid));
                bool complete = !portError && !overflow && firstCount && accounted &&
                    before.Total == counts.Total && before.Active == counts.Active && counts.Total == entries.Count &&
                    members != null && counts.Active == members.Length && alive.SetEquals(members) &&
                    entries.Select(e => e.Pid).Distinct().Count() == entries.Count &&
                    entries.All(e => e.Status == "alive" || e.Status == "exited");
                return new
                {
                    clock = "utc-filetime", uncertainty = "Kernel wall clock and Node Date.now share UTC. Resolution and clock adjustments vary; port delivery latency is unbounded.",
                    sampledFrom = Time(from), sampledThrough = Time(Now()), complete, overflow, portError,
                    totalProcesses = accounted ? (uint?)counts.Total : null, activeProcesses = accounted ? (uint?)counts.Active : null,
                    members, entries = entries.Select(e => new
                    {
                        pid = e.Pid, seen = Time(e.Seen), created = Time(e.Created), status = e.Status,
                        parentPid = e.Created == 0 ? (int?)null : e.Parent, image = e.Image, exited = Time(e.Exited),
                        exitCode = e.Exited == 0 ? (uint?)null : e.ExitCode
                    }).ToArray()
                };
            }
        }

        private void CloseTracedJob(bool check)
        {
            lock (traceGate)
            {
                if (job != IntPtr.Zero && check) Check(CloseHandle(job), "Close Job Object");
                if (check) job = IntPtr.Zero;
                else Release(ref job);
                Release(ref port);
                foreach (Entry entry in entries) Release(ref entry.Handle);
                entries.Clear();
            }
            if (reader != null && reader.IsAlive) reader.Join();
            if (fence != null) { fence.Dispose(); fence = null; }
        }

        private static HandleEntry[] FileHandles(IntPtr process, uint fileType, IntPtr find = default(IntPtr))
        {
            int stride = Marshal.SizeOf(typeof(HandleEntry)), header = 2 * IntPtr.Size;
            for (int slots = 64; slots <= 4096; slots *= 2)
            {
                int size = header + slots * stride, used;
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int status = QueryProcess(process, ProcessHandleInformation, buffer, size, out used);
                    if (status == unchecked((int)0xc0000004) || status == unchecked((int)0xc0000023)) continue;
                    if (status != 0) return null;
                    long count = Marshal.ReadIntPtr(buffer).ToInt64();
                    if (count < 0 || count > slots) return null;
                    var result = new List<HandleEntry>();
                    for (int i = 0; i < count; i++)
                    {
                        var entry = (HandleEntry)Marshal.PtrToStructure(IntPtr.Add(buffer, header + i * stride), typeof(HandleEntry));
                        if (find != IntPtr.Zero ? entry.Value == find : entry.Type == fileType) result.Add(entry);
                    }
                    return result.ToArray();
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            return null;
        }

        private static IntPtr Pointer(byte[] bytes, int offset, int width)
        {
            if (width == 8) return new IntPtr(BitConverter.ToInt64(bytes, offset));
            if (IntPtr.Size == 4) return new IntPtr(BitConverter.ToInt32(bytes, offset));
            return new IntPtr(BitConverter.ToUInt32(bytes, offset));
        }

        private static bool StandardHandles(IntPtr process, out IntPtr output, out IntPtr error)
        {
            output = error = IntPtr.Zero;
            int used, width = IntPtr.Size;
            IntPtr wow, read;
            BasicInfo info;
            if (NtQueryInformationProcess(process, ProcessBasicInformation, out info, Marshal.SizeOf(typeof(BasicInfo)), out used) != 0 ||
                QueryWow64(process, ProcessWow64Information, out wow, IntPtr.Size, out used) != 0) return false;
            if (width == 4 && Environment.Is64BitOperatingSystem && wow == IntPtr.Zero) return false;
            if (wow != IntPtr.Zero) width = 4;
            // Read only the PEB pointer and the two standard handle slots, including WOW64.
            IntPtr peb = wow == IntPtr.Zero ? info.Peb : wow;
            var parameters = new byte[width];
            var handles = new byte[2 * width];
            if (peb == IntPtr.Zero || !ReadProcessMemory(process, IntPtr.Add(peb, width == 8 ? 0x20 : 0x10),
                parameters, new IntPtr(parameters.Length), out read)) return false;
            IntPtr address = Pointer(parameters, 0, width);
            if (address == IntPtr.Zero || !ReadProcessMemory(process, IntPtr.Add(address, width == 8 ? 0x28 : 0x1c),
                handles, new IntPtr(handles.Length), out read)) return false;
            output = Pointer(handles, 0, width);
            error = Pointer(handles, width, width);
            return true;
        }

        private sealed class PipeHandle
        {
            public IntPtr Duplicate;
            public int Pid;
            public bool Output, Error;
        }

        private string InspectMember(int pid, uint fileType, List<PipeHandle> pipes)
        {
            IntPtr process = OpenProcess(0x100450, false, pid);
            if (process == IntPtr.Zero) return null;
            try
            {
                IntPtr output, error, self = GetCurrentProcess();
                long created, exited, kernel, user;
                bool member;
                if (!IsProcessInJob(process, job, out member) || !member ||
                    !GetProcessTimes(process, out created, out exited, out kernel, out user) ||
                    !StandardHandles(process, out output, out error)) return null;
                HandleEntry[] handles = FileHandles(process, fileType);
                if (handles == null || handles.Length > PipeLimit) return null;
                foreach (HandleEntry entry in handles)
                {
                    IntPtr duplicate;
                    if (!DuplicateHandle(process, entry.Value, self, out duplicate, 0, false, 2)) return null;
                    try
                    {
                        DeviceInfo device;
                        IoStatus status;
                        // FileFsDeviceInformation takes the local device-type path on Windows.
                        // Object names and pipe FSCTLs can wait behind a synchronous read.
                        if (NtQueryVolumeInformationFile(duplicate, out status, out device, 8, 4) != 0) return null;
                        if (device.Type != 0x11) continue; // FILE_DEVICE_NAMED_PIPE, including anonymous pipes.
                        if (pipes.Count == PipeLimit) return null;
                        pipes.Add(new PipeHandle { Duplicate = duplicate, Pid = pid,
                            Output = entry.Value == output, Error = entry.Value == error });
                        duplicate = IntPtr.Zero;
                    }
                    finally { Release(ref duplicate); }
                }
                IntPtr afterOutput, afterError;
                HandleEntry[] after = FileHandles(process, fileType);
                return WaitForSingleObject(process, 0) == 258 && after != null &&
                    new HashSet<IntPtr>(handles.Select(h => h.Value)).SetEquals(after.Select(h => h.Value)) &&
                    StandardHandles(process, out afterOutput, out afterError) && output == afterOutput && error == afterError
                    ? Time(created) : null;
            }
            finally { CloseHandle(process); }
        }

        public object Pipes()
        {
            long from = Now();
            int[] pids = MemberPids();
            IntPtr stdout = GetStdHandle(-11);
            HandleEntry[] own = stdout == IntPtr.Zero ? null : FileHandles(GetCurrentProcess(), 0, stdout);
            var pipes = new List<PipeHandle>();
            try
            {
                var members = (pids ?? new int[0]).Select(pid =>
                    new { pid, created = own == null || own.Length != 1 ? null : InspectMember(pid, own[0].Type, pipes) }).ToArray();
                var known = new HashSet<int>(members.Where(m => m.created != null).Select(m => m.pid));
                var groups = new List<List<PipeHandle>>();
                foreach (PipeHandle pipe in pipes.Where(p => known.Contains(p.Pid)))
                {
                    var group = groups.Find(g => CompareObjectHandles(g[0].Duplicate, pipe.Duplicate));
                    if (group == null) { group = new List<PipeHandle>(); groups.Add(group); }
                    group.Add(pipe);
                }
                int[] after = MemberPids();
                return new
                {
                    sampledFrom = Time(from), sampledThrough = Time(Now()),
                    stable = pids != null && after != null && new HashSet<int>(pids).SetEquals(after),
                    members = members.Where(m => m.created != null).ToArray(),
                    unknown = (pids ?? new int[0]).Union(after ?? new int[0]).Where(pid => !known.Contains(pid)).ToArray(),
                    groups = groups.Select(g => g.GroupBy(p => p.Pid).Select(h => new
                    {
                        pid = h.Key, handles = h.Count(), stdout = h.Any(p => p.Output), stderr = h.Any(p => p.Error)
                    }).ToArray()).ToArray()
                };
            }
            finally { foreach (PipeHandle pipe in pipes) Release(ref pipe.Duplicate); }
        }
    }
}
