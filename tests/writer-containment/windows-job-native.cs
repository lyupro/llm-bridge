// OW-098 D59: Transfer and query the worker's unnamed Windows Job Object.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

namespace D59
{
    public sealed class Identity
    {
        public int pid { get; set; }
        public string created { get; set; }
    }

    public sealed class Snapshot
    {
        public uint active { get; set; }
        public uint total { get; set; }
        public Identity[] members { get; set; }
    }

    public static class WorkerJob
    {
        private const uint KillOnClose = 0x2000, JobQuery = 4;
        private const uint Terminate = 1, DupHandle = 0x40, SetQuota = 0x100;
        private const uint Query = 0x1000, Synchronize = 0x100000;
        private const uint WaitTimeout = 258, MoreData = 234;
        private const uint SameAccessAndAttributes = 6, Inherit = 1;
        private const int BasicAccounting = 1, ProcessIdList = 3, ExtendedLimits = 9, ConsoleHostProcess = 49;
        private static readonly IntPtr Self = GetCurrentProcess();

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcesses;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Limits
        {
            public BasicLimits Basic;
            public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Accounting
        {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int bytes);
        [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
        private static extern bool ReadLimits(IntPtr job, int kind, out Limits limits, int bytes, out int returned);
        [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
        private static extern bool ReadAccounting(IntPtr job, int kind, out Accounting data, int bytes, out int returned);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr list, int bytes, out int returned);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern int GetProcessId(IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy,
            uint access, bool inherit, uint options);
        // Win32 duplication sets fresh attributes. Preserve them here to inspect the actual worker handle.
        [DllImport("ntdll.dll")]
        private static extern int NtDuplicateObject(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy,
            uint access, uint attributes, uint options);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetHandleInformation(IntPtr handle, out uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")]
        private static extern bool FreeConsole();
        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr process, int kind, out IntPtr value, int bytes, out int returned);

        private static Exception Error(string action)
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code, action + " (Win32 " + code + ")");
        }

        private static void Check(bool success, string action)
        {
            if (!success) throw Error(action);
        }

        private static bool Live(IntPtr process)
        {
            uint wait = WaitForSingleObject(process, 0);
            if (wait != 0 && wait != WaitTimeout) throw Error("check process liveness");
            return wait == WaitTimeout;
        }

        private static Identity Identify(IntPtr process)
        {
            long created, exited, kernel, user;
            int pid = GetProcessId(process);
            Check(pid > 0, "identify process PID");
            Check(GetProcessTimes(process, out created, out exited, out kernel, out user), "identify process creation");
            return new Identity { pid = pid, created = created.ToString(CultureInfo.InvariantCulture) };
        }

        public static Identity HelperIdentity() { return Identify(Self); }

        private static IntPtr Pin(int pid, string created, uint rights)
        {
            IntPtr process = OpenProcess(rights | Query | Synchronize, false, pid);
            Check(process != IntPtr.Zero, "open worker");
            try
            {
                if (!Live(process) || Identify(process).created != created)
                    throw new InvalidOperationException("worker creation identity mismatch");
                return process;
            }
            catch { CloseHandle(process); throw; }
        }

        private static bool Member(IntPtr process, IntPtr job)
        {
            bool member;
            Check(IsProcessInJob(process, job, out member), "verify job membership");
            return member;
        }

        private static uint RequireLimits(IntPtr job)
        {
            Limits actual;
            int returned;
            Check(ReadLimits(job, ExtendedLimits, out actual, Marshal.SizeOf(typeof(Limits)), out returned), "read job limits");
            if (returned != Marshal.SizeOf(typeof(Limits)) || actual.Basic.Flags != KillOnClose)
                throw new InvalidOperationException("job limits must be exactly kill-on-close");
            return actual.Basic.Flags;
        }

        private static IntPtr CopyVerified(IntPtr worker, IntPtr handle)
        {
            IntPtr copy;
            int status = NtDuplicateObject(worker, handle, Self, out copy, 0, 0, SameAccessAndAttributes);
            if (status != 0) throw new InvalidOperationException("copy worker handle (NTSTATUS " + status.ToString("X8") + ")");
            try
            {
                uint flags;
                Check(GetHandleInformation(copy, out flags), "read worker handle attributes");
                if ((flags & Inherit) != 0) throw new InvalidOperationException("worker handle is inheritable");
                RequireLimits(copy);
                return copy;
            }
            catch { CloseHandle(copy); throw; }
        }

        public static object Setup(int pid, string created)
        {
            IntPtr worker = Pin(pid, created, DupHandle | SetQuota | Terminate);
            IntPtr job = IntPtr.Zero, verify = IntPtr.Zero;
            try
            {
                job = CreateJobObject(IntPtr.Zero, null);
                Check(job != IntPtr.Zero, "create unnamed job");
                var limits = new Limits();
                limits.Basic.Flags = KillOnClose;
                Check(SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(typeof(Limits))), "set job limits");
                uint flags = RequireLimits(job);
                Check(AssignProcessToJobObject(job, worker), "assign worker");
                if (!Live(worker) || !Member(worker, job)) throw new InvalidOperationException("worker enrollment unproved");
                IntPtr remote;
                Check(DuplicateHandle(Self, job, worker, out remote, JobQuery, false, 0), "transfer job handle");
                verify = CopyVerified(worker, remote);
                if (!Live(worker) || !Member(worker, verify)) throw new InvalidOperationException("transferred job membership unproved");
                return new { status = "ready", handle = remote.ToInt64().ToString(CultureInfo.InvariantCulture),
                    inheritable = false, flags = flags, member = true };
            }
            finally
            {
                if (verify != IntPtr.Zero) CloseHandle(verify);
                if (job != IntPtr.Zero) CloseHandle(job);
                CloseHandle(worker);
            }
        }

        private sealed class Budget
        {
            private readonly Stopwatch clock = Stopwatch.StartNew();
            private readonly long allowance;
            public Budget(long deadline) { allowance = deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
            public int Remaining { get { return (int)Math.Max(0, Math.Min(int.MaxValue, allowance - clock.ElapsedMilliseconds)); } }
            public void Pause(int ms) { Thread.Sleep(Math.Min(ms, Remaining)); }
        }

        private static Accounting ReadCount(IntPtr job)
        {
            Accounting data;
            int returned, size = Marshal.SizeOf(typeof(Accounting));
            Check(ReadAccounting(job, BasicAccounting, out data, size, out returned), "read job accounting");
            if (returned != size) throw new InvalidOperationException("incomplete job accounting");
            return data;
        }

        private static int[] List(IntPtr job, Budget budget, out Accounting accounting, ref int capacity)
        {
            accounting = new Accounting();
            while (budget.Remaining > 0 && capacity <= 16384)
            {
                int bytes = 8 + capacity * IntPtr.Size;
                IntPtr buffer = Marshal.AllocHGlobal(bytes);
                try
                {
                    Accounting before = ReadCount(job);
                    Marshal.WriteInt32(buffer, 0, 0);
                    Marshal.WriteInt32(buffer, 4, 0);
                    int returned;
                    bool ok = QueryInformationJobObject(job, ProcessIdList, buffer, bytes, out returned);
                    int error = Marshal.GetLastWin32Error();
                    int assigned = Marshal.ReadInt32(buffer, 0), listed = Marshal.ReadInt32(buffer, 4);
                    if (!ok && error != MoreData) throw new Win32Exception(error, "list job members (Win32 " + error + ")");
                    if (!ok || assigned > capacity) { capacity *= 2; continue; }
                    accounting = ReadCount(job);
                    if (assigned < 0 || listed < 0 || listed > capacity || returned < 8 + listed * IntPtr.Size ||
                        assigned != listed || accounting.ActiveProcesses != listed ||
                        before.ActiveProcesses != accounting.ActiveProcesses || before.TotalProcesses != accounting.TotalProcesses)
                        return null;
                    var pids = new int[listed];
                    for (int i = 0; i < listed; i++)
                    {
                        long pid = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64();
                        if (pid <= 0 || pid > int.MaxValue) return null;
                        pids[i] = (int)pid;
                    }
                    return pids.Distinct().Count() == listed ? pids : null;
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            return null;
        }

        private static object FinishMember(int pid, IntPtr job, Budget budget, List<Identity> terminated)
        {
            string created = null;
            IntPtr process = OpenProcess(Query | Synchronize | Terminate, false, pid);
            if (process == IntPtr.Zero) return new { pid = pid, created = created, error = Error("open member for termination").Message };
            try
            {
                if (!Live(process) || !Member(process, job)) return null;
                Identity id = Identify(process);
                created = id.created;
                if (budget.Remaining == 0) throw new InvalidOperationException("cleanup deadline reached");
                Check(TerminateProcess(process, 1), "terminate verified job member");
                if (!terminated.Any(item => item.pid == id.pid && item.created == id.created)) terminated.Add(id);
                uint wait = WaitForSingleObject(process, (uint)Math.Min(40, budget.Remaining));
                if (wait == WaitTimeout) throw new InvalidOperationException("member did not exit after termination request");
                Check(wait == 0, "wait for member");
                return null;
            }
            catch (Exception error) { return new { pid = pid, created = created, error = error.Message }; }
            finally { CloseHandle(process); }
        }

        private static void RequireTrusted(IntPtr worker, IntPtr job, Identity owner, Identity helper)
        {
            if (!Live(worker) || !Live(Self) || !Member(worker, job) || !Member(Self, job) ||
                Identify(worker).created != owner.created || Identify(Self).created != helper.created)
                throw new InvalidOperationException("live worker or helper membership could not be verified");
        }

        // The hidden console host of this helper joins the job too, and PowerShell keeps it open after FreeConsole. On
        // 2026-12-20 every clean settle reported it as a leftover of the run. The kernel names the exact host, so the
        // helper ends it before counting instead of exempting a process. If that fails it is counted like any other.
        private static void EndOwnConsole(IntPtr job)
        {
            IntPtr host;
            int returned;
            int status = NtQueryInformationProcess(Self, ConsoleHostProcess, out host, IntPtr.Size, out returned);
            FreeConsole();
            int pid = (int)(host.ToInt64() & ~3L);
            if (status != 0 || pid <= 0) return;
            IntPtr process = OpenProcess(Query | Synchronize | Terminate, false, pid);
            if (process == IntPtr.Zero) return;
            try
            {
                if (Live(process) && Member(process, job) && TerminateProcess(process, 1)) WaitForSingleObject(process, 200);
            }
            finally { CloseHandle(process); }
        }

        public static object Settle(int pid, string created, long handle, int graceMs, long deadline)
        {
            var budget = new Budget(deadline);
            var terminated = new List<Identity>();
            IntPtr worker = IntPtr.Zero, job = IntPtr.Zero;
            try
            {
                worker = Pin(pid, created, DupHandle);
                job = CopyVerified(worker, new IntPtr(handle));
                Identity owner = Identify(worker), helper = Identify(Self);
                RequireTrusted(worker, job, owner, helper);
                EndOwnConsole(job);
                Console.Error.WriteLine("D59 settle duplicate verified");
                budget.Pause(graceMs);
                Snapshot previous = null;
                object[] occupied = null;
                int capacity = 4;
                while (budget.Remaining > 0)
                {
                    RequireTrusted(worker, job, owner, helper);
                    Accounting count;
                    int[] pids = List(job, budget, out count, ref capacity);
                    if (pids == null || !pids.Contains(owner.pid) || !pids.Contains(helper.pid))
                    {
                        previous = null;
                        occupied = null;
                    }
                    else if (pids.Length == 2)
                    {
                        RequireTrusted(worker, job, owner, helper);
                        var current = new Snapshot { active = count.ActiveProcesses, total = count.TotalProcesses,
                            members = new[] { owner, helper } };
                        if (previous != null && previous.total == current.total && budget.Remaining > 0)
                            return new { status = "empty", terminated = terminated.ToArray(), proof = new[] { previous, current } };
                        previous = current;
                        occupied = null;
                    }
                    else
                    {
                        previous = null;
                        int[] extras = pids.Where(value => value != owner.pid && value != helper.pid).ToArray();
                        var errors = new List<object>();
                        foreach (int value in extras)
                        {
                            if (budget.Remaining == 0) break;
                            if (!Live(worker)) throw new InvalidOperationException("worker exited during cleanup");
                            object error = FinishMember(value, job, budget, terminated);
                            if (error != null) errors.Add(error);
                        }
                        occupied = errors.Count == extras.Length ? errors.ToArray() : null;
                    }
                    budget.Pause(15);
                }
                if (occupied != null) return new { status = "occupied", terminated = terminated.ToArray(), members = occupied };
                return new { status = "unknown", terminated = terminated.ToArray(), reason = "deadline without two complete empty lists" };
            }
            catch (Exception error) { return new { status = "unknown", terminated = terminated.ToArray(), reason = error.Message }; }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                if (worker != IntPtr.Zero) CloseHandle(worker);
            }
        }
    }
}
