#!/usr/bin/env python3
"""Report idle local Orca OMP ACP sessions (Python 3.8+). Never signals unless --apply is explicit."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from contextlib import closing, contextmanager
import ctypes as c
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import plistlib
import re
import select
import signal
import stat
import struct
import subprocess
import sys
import time

LABEL = 'com.orca.acp-idle-reaper'
IDLE = 30 * 60
SAMPLE = 10
CPU_NS = 10_000_000
MAX_TERMS = 20
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z')
TERMINAL_RUNS = frozenset({
    'completed', 'dispatch_failed', 'failed', 'cancelled', 'canceled', 'skipped',
    'skipped_precheck', 'expired',
})
WORKER_STATES = ('active', 'retained', 'reclaimable', 'release_pending', 'release_unknown')
SETTLEMENT = re.compile(r'정산|마감|settlement|closing', re.I)
STATE = Path.home() / '.orca/bots/bot/state'


class Unverified(ValueError):
    """Fixed diagnostic code; never embed raw process or Orca data."""


def require(condition, reason):
    if not condition:
        raise Unverified(reason)


def command(*argv, timeout=60):
    # Popen.__exit__ waits without a deadline. Bound cleanup of our helper
    # separately, even if a descendant holds the output pipe open.
    child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env={**os.environ, 'LC_ALL': 'C'})
    try:
        output, _ = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                raise Unverified('inventory_command_cleanup_timed_out') from None
        raise Unverified('inventory_command_timed_out') from None
    finally:
        child.stdout.close()
    return child.returncode, output


def rpc(orca, *args):
    code, output = command(orca, *args, '--environment', 'local', '--json')
    require(code == 0, 'orca_rpc_failed:' + ':'.join(args[:2]))
    response = json.loads(output)
    require(response.get('ok') is True and isinstance(response.get('result'), dict),
            'orca_response_unverified')
    return response['result']


def sid(value):
    prefix = 'orca_session_id:'
    require(isinstance(value, str), 'session_identity_unverified')
    if value.startswith(prefix):
        value = value[len(prefix):]
    require(UUID.fullmatch(value), 'session_identity_unverified')
    return value


def manual_protection(path):
    """Share the existing macmini operator exemptions with the chat reaper."""
    ids, patterns = set(), []
    try:
        rules = path.read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return ids, patterns
    for line in rules:
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        kind, _, value = line.partition(' ')
        if kind == 'id':
            value = value.partition('#')[0].strip().lower()
            require(re.fullmatch(r'[0-9a-f]{8}', value) or UUID.fullmatch(value),
                    'manual_protection_unverified')
            ids.add(value[:8])
        elif kind == 're' and value.strip():
            patterns.append(re.compile(value.strip(), re.I))
        else:
            raise Unverified('manual_protection_unverified')
    return ids, patterns


def inventory(call):
    protected_ids, patterns = manual_protection(STATE / 'zt/chat_reaper.protect')
    status = call('status')
    app = status['app']
    require(app['running'] is True and not app.get('restarting') and type(app['pid']) is int
            and app['pid'] > 1 and status['graph']['state'] == 'ready', 'orca_app_unverified')
    own = {sid(value) for value in (os.environ.get('ORCA_AGENT_SESSION_ID'),
                                   (status.get('caller') or {}).get('orcaSessionId')) if value}

    listing = call('agent', 'list')
    require(listing['truncated'] is False and listing['hostScope']['hostIds'] == ['local'],
            'agent_inventory_incomplete')
    agents = defaultdict(list)
    for row in listing['agents']:
        if row.get('orcaSessionId') is not None:
            agents[sid(row['orcaSessionId'])].append(row)

    chats = {}
    for bot in call('bot', 'list')['bots']:
        # Paired/connector-only entries have no local chat store. A candidate
        # must be positively found under a locally listed bot, not inferred.
        if bot.get('chats') is None:
            continue
        rows = call('bot', 'chats', '--bot', bot['name'], '--all')['chats']
        require(isinstance(rows, list) and sum(row.get('home') is True for row in rows) == 1,
                'bot_chat_inventory_incomplete')
        for row in rows:
            chat_id = sid(row['id'])
            require(chat_id not in chats, 'bot_chat_identity_ambiguous')
            chats[chat_id] = row

    workers = set()
    for state in WORKER_STATES:
        base = ('orchestration', 'worker-list', '--terminal-state', state, '--limit', '100', '--full')
        args, seen = base, set()
        total, count = None, 0
        while True:
            listing = call(*args)
            page = listing['page']
            require(listing['scope']['source'] == 'all' and not listing.get('truncated')
                    and type(page['total']) is int and (total is None or total == page['total']),
                    'worker_inventory_incomplete')
            total = page['total']
            rows = listing['workers']
            count += len(rows)
            for row in rows:
                require(row['terminalState'] == state, 'worker_inventory_unfiltered')
                identity = row['resource']['endpointIncarnation']
                require(isinstance(identity, str) and identity, 'worker_identity_unverified')
                if identity.startswith('structured:'):
                    workers.add(sid(identity[len('structured:'):]))
            cursor = page['nextCursor']
            if page['hasMore'] is False and cursor is None and count == total:
                break
            require(page['hasMore'] is True and cursor and cursor not in seen and count < total,
                    'worker_inventory_incomplete')
            seen.add(cursor)
            args = (*base, '--cursor', cursor)

    return Inventory(app['pid'], own, agents, chats, workers, *automation_state(call),
                     protected_ids, patterns)


def automation_state(call):
    listing = call('automations', 'list')
    require(isinstance(listing.get('automations'), list) and listing['orphanCount'] == 0 and not listing.get('truncated')
            and not listing.get('nextCursor'), 'automation_inventory_incomplete')
    pinned, settlement_ids, known = set(), set(), set()
    for auto in listing['automations']:
        known.add(auto['id'])
        chat = (auto.get('bot') or {}).get('chat')
        if chat is not None:
            pinned.add(sid(chat['sessionId']))
        if SETTLEMENT.search(auto['name']):
            settlement_ids.add(auto['id'])
    # No explicit limit: the CLI walks all pages, not just the latest 100.
    listing = call('automations', 'runs')
    require(isinstance(listing.get('runs'), list) and not listing.get('nextCursor') and not listing.get('truncated'),
            'automation_run_inventory_incomplete')
    active, unmapped = set(), False
    settlement_running = False
    for run in listing['runs']:
        if run['status'] in TERMINAL_RUNS:
            continue
        # A dispatch can race the definitions snapshot. Unknown is not clear.
        require(run.get('automationId') in known, 'settlement_automation_unverified')
        settlement_running |= run['automationId'] in settlement_ids
        if run.get('chatSessionId'):
            active.add(sid(run['chatSessionId']))
        elif run.get('sessionKind') != 'terminal':
            unmapped = True
    return pinned, active, unmapped, settlement_running


@dataclass
class Inventory:
    app_pid: int
    own: set
    agents: dict
    chats: dict
    workers: set
    pinned: set
    active: set
    unmapped: bool
    settlement_running: bool
    protected_ids: set
    patterns: list

    def activity(self, session, now, idle):
        require(session not in self.own, 'current_session')
        chat = self.chats.get(session)
        require(chat is not None, 'chat_record_unverified')
        require(chat.get('home') is False, 'home_chat')
        require(chat.get('self') is False, 'self_chat')
        require(chat.get('closed') is False, 'closed_or_unverified_chat')
        require(session[:8] not in self.protected_ids, 'operator_protected')
        require(session not in self.workers, 'orchestration_worker')
        require(session not in self.pinned, 'pinned')
        require(session not in self.active, 'run_not_terminal')
        require(not self.unmapped, 'unmapped_unfinished_run')
        places = self.agents.get(session, [])
        require(len(places) == 1, 'agent_place_unverified')
        place = places[0]
        require((place['hostId'], place['kind'], place['agent']) == ('local', 'chat', 'omp'),
                'agent_place_unverified')
        require(place.get('state') == 'done', 'agent_not_done')
        timestamps = chat.get('lastActivityAt'), place.get('updatedAt')
        require(all(type(at) in (float, int) and 0 < at <= now * 1000 for at in timestamps),
                'activity_unverified')
        require(now - max(timestamps) / 1000 >= idle, 'recent_activity')
        return timestamps


class Darwin:
    """libproc and KERN_PROCARGS2, with no PID-only signaling fallback."""
    def __init__(self):
        self.system = c.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
        self.proc = c.CDLL('/usr/lib/libproc.dylib', use_errno=True)
        self.task = c.c_uint.in_dll(self.system, 'mach_task_self_').value
        self.args = c.create_string_buffer(os.sysconf('SC_ARG_MAX'))

    def identity(self, pid):
        port = c.c_uint()
        require(self.system.task_name_for_pid(self.task, pid, c.byref(port)) == 0,
                'process_identity_unverified')
        try:
            # TASK_AUDIT_TOKEN: PID plus kernel pidversion (incarnation).
            token, size = (c.c_uint * 8)(), c.c_uint(8)
            require(self.system.task_info(port, 15, c.byref(token), c.byref(size)) == 0
                    and size.value == len(token) and token[5] == pid
                    and token[1] == token[3] == os.getuid() and token[7] != 0,
                    'process_identity_unverified')
            return bytes(token)
        finally:
            self.system.mach_port_deallocate(self.task, port)

    def exe(self, pid):
        buf = c.create_string_buffer(4096)  # PROC_PIDPATHINFO_MAXSIZE
        require(self.proc.proc_pidpath(pid, buf, len(buf)) > 0, 'process_executable_unverified')
        return Path(os.fsdecode(buf.value))

    def argv_env(self, pid):
        mib = (c.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
        size = c.c_size_t(len(self.args))
        require(self.system.sysctl(mib, 3, self.args, c.byref(size), None, 0) == 0
                and size.value >= 6, 'process_arguments_unverified')
        data = self.args[:size.value]
        argc, = struct.unpack_from('=i', data)
        _, sep, tail = data[4:].partition(b'\0')  # saved executable name
        fields = tail.lstrip(b'\0').split(b'\0')
        require(sep and 2 <= argc < len(fields), 'process_arguments_unverified')
        return fields[:argc], fields[argc:]

    def usage(self, pid):
        # rusage_info_v0: 16-byte UUID then ten uint64 fields. CPU in ns.
        buf = (c.c_uint64 * 12)()
        require(self.proc.proc_pid_rusage(pid, 0, c.byref(buf)) == 0 and buf[11] == 0,
                'cpu_unverified')
        return buf[2] + buf[3]

    def terminate(self, identity):
        token = (c.c_uint * 8).from_buffer_copy(identity)
        # XNU checks the audit token at dispatch. Do not use proc_terminate*,
        # which may send SIGKILL for processes that opt into sudden termination.
        return self.proc.proc_signal_with_audittoken(c.byref(token), signal.SIGTERM)


@dataclass(frozen=True)
class Process:
    parent: int
    uid: int
    state: str
    name: str

    def live(self):
        return self.uid == os.getuid() and self.state[0] in 'SIRU'


def processes():
    code, output = command('/bin/ps', '-axww', '-o', 'pid=,ppid=,uid=,stat=,ucomm=')
    require(code == 0 and output, 'process_table_unverified')
    result = {}
    children = defaultdict(list)
    for line in output.decode(errors='replace').splitlines():
        pid, parent, uid, state, name = line.split(None, 4)
        pid, parent = int(pid), int(parent)
        result[pid] = Process(parent, int(uid), state, name.rstrip())
        children[parent].append(pid)
    return result, children


def session_argument(env):
    prefix = b'ORCA_AGENT_SESSION_ID='
    ids = [entry[len(prefix):] for entry in env if entry.startswith(prefix)]
    require(len(ids) == 1, 'session_identity_unverified')
    return sid(os.fsdecode(ids[0]))


def applications(kernel, table, omp):
    result = {}
    kept = Counter()
    for pid, row in table[0].items():
        if row.uid != os.getuid() or row.name != 'omp':
            continue
        try:
            argv, env = kernel.argv_env(pid)
            if argv[1:2] != [b'acp']:
                continue
            require(argv[0] == os.fsencode(omp) and kernel.exe(pid) == omp and row.live(),
                    'acp_executable_or_state_unverified')
            result[pid] = session_argument(env)
        except Unverified as exc:
            kept[str(exc)] += 1
    return result, kept


def tree(kernel, table, pid, session, app_pid, omp):
    rows, children = table
    own = os.getpid()
    while own:
        require(own in rows and own != pid, 'reaper_ancestor_or_tree_unverified')
        own = rows[own].parent
    require(pid in rows and rows[pid].name == 'omp' and rows[pid].live()
            and kernel.exe(pid) == omp, 'acp_executable_or_state_unverified')
    parent = rows[pid].parent
    require(parent in rows and rows[parent].live() and rows[parent].parent == app_pid
            and app_pid in rows and rows[app_pid].live(), 'provider_parent_unverified')
    app = kernel.exe(app_pid)
    require(app.name == 'Orca' and app.parent.name == 'MacOS'
            and app.parent.parent.name == 'Contents' and app.parent.parent.parent.suffix == '.app',
            'orca_app_executable_unverified')
    child_pids = children.get(pid, [])
    require(len(child_pids) <= 1 and not any(children.get(child) for child in child_pids),
            'has_children')
    provider = app.with_name('orca-provider-exec')
    lineage = [kernel.identity(app_pid)]
    for member in (parent, *child_pids):
        require(rows[member].live() and kernel.exe(member) == provider,
                'provider_tree_unverified')
        member_identity = kernel.identity(member)
        argv, env = kernel.argv_env(member)
        require(b'--' in argv and argv[argv.index(b'--') + 1:][:2] == [os.fsencode(omp), b'acp']
                and session_argument(env) == session and member_identity == kernel.identity(member),
                'provider_tree_unverified')
        lineage.append(member_identity)
    return tuple(lineage), child_pids


def fd_records(output):
    """lsof -F0 emits NUL fields and a newline before each new record."""
    pid, record = None, {}
    for field in output.split(b'\0'):
        if field.startswith(b'\n'):
            if pid is not None and record:
                yield pid, record
            record = {}
            field = field[1:]
        if field[:1] == b'p':
            pid = int(field[1:])
        elif field:
            record[field[:1]] = field[1:]
    if pid is not None and record:
        yield pid, record


def transcripts(pids, root):
    if not pids:
        return {}
    code, output = command('/usr/sbin/lsof', '-nP', '-p', ','.join(map(str, pids)), '-F0pftDin')
    require(code in (0, 1), 'lsof_inventory_unverified')
    found = defaultdict(set)
    for pid, record in fd_records(output):
        if not record.get(b'f', b'').isdigit() or not record.get(b'n'):
            continue
        path = Path(os.fsdecode(record[b'n']))
        if root in path.parents and (path.suffix == '.jsonl' or path.name.endswith('.jsonl (deleted)')):
            proof = None
            if path.suffix == '.jsonl' and record.get(b't') == b'REG' and b'D' in record and b'i' in record:
                proof = path, int(record[b'D'], 16), int(record[b'i'])
            found[pid].add(proof)
    return {pid: next(iter(values)) for pid, values in found.items() if len(values) == 1}


def transcript_proof(open_file, now, idle, patterns):
    require(open_file is not None, 'transcript_fd_unverified')
    path, dev, inode = open_file
    def signature(st):
        return st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size
    try:
        require(path.resolve(strict=True) == path, 'transcript_fd_unverified')
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
            before = os.fstat(stream.fileno())
            require(stat.S_ISREG(before.st_mode) and before.st_uid == os.getuid()
                    and (before.st_dev, before.st_ino) == (dev, inode), 'transcript_fd_unverified')
            require(now - before.st_mtime >= idle, 'recent_transcript')
            offset = max(0, before.st_size - 262144)
            stream.seek(offset)
            tail = stream.read(262144)
            if offset:
                tail = tail.partition(b'\n')[2]  # drop a possibly partial first line
            require(tail.endswith(b'\n') and tail.strip(), 'transcript_unverified')
            if patterns:
                text = tail[-40000:].decode(errors='replace')
                require(not any(pattern.search(text) for pattern in patterns), 'operator_protected')
            row = json.loads(tail.rstrip().rsplit(b'\n', 1)[-1])
            message = row.get('message') or {}
            require(row.get('type') == 'message' and message.get('role') == 'assistant'
                    and message.get('stopReason') == 'stop', 'transcript_unfinished')
            proof = signature(before)
            require(proof == signature(os.fstat(stream.fileno()))
                    == signature(path.lstat()), 'transcript_changed')
        return (path, *proof), before.st_mtime
    except OSError:
        raise Unverified('transcript_fd_unverified') from None
    except (json.JSONDecodeError, AttributeError, UnicodeDecodeError):
        raise Unverified('transcript_unverified') from None


@dataclass(frozen=True)
class Proof:
    identity: bytes
    tree: tuple
    transcript: tuple
    activity: tuple
    last_write: float

    def latest(self):
        return max(max(self.activity) / 1000, self.last_write)


def inspect(kernel, inv, table, pid, session, open_file, omp, idle):
    now = time.time()
    activity = inv.activity(session, now, idle)
    identity = kernel.identity(pid)
    argv, env = kernel.argv_env(pid)
    require(argv[:2] == [os.fsencode(omp), b'acp'] and session_argument(env) == session,
            'session_identity_changed')
    lineage, children = tree(kernel, table, pid, session, inv.app_pid, omp)
    proof, last_write = transcript_proof(open_file, now, idle, inv.patterns)
    cpu = tuple(kernel.usage(member) for member in (pid, *children))
    require(identity == kernel.identity(pid), 'process_identity_changed')
    return Proof(identity, lineage, proof, activity, last_write), cpu


def quiet(before, after):
    return len(before) == len(after) and all(0 <= end - start <= CPU_NS
                                              for start, end in zip(before, after))


@contextmanager
def admission_fence(kind):
    # Provisioned by the producers, never by the reaper. All producers must
    # hold LOCK_SH on this stable inode from before admission through completion.
    path = STATE / f'{kind}-admission.lock'
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                and info.st_nlink == 1, f'{kind}_fence_unverified')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def settlement_clear(inv, deadline):
    require(time.monotonic() < deadline, 'settlement_clearance_expired')
    require(not inv.settlement_running, 'settlement_automation_active')
    code, output = command('/bin/launchctl', 'list')
    lines = output.decode().splitlines()
    require(code == 0 and lines and lines[0].split() == ['PID', 'Status', 'Label'],
            'settlement_launchd_unverified')
    for line in lines[1:]:
        pid, _, label = line.split(None, 2)
        require(pid == '-' or pid.isdecimal(), 'settlement_launchd_unverified')
        require(not (pid.isdecimal() and SETTLEMENT.search(label)), 'settlement_launchd_active')


def verify_live_agent(call, session, updated_at):
    result = call('agent', 'show', 'orca_session_id:' + session)
    places = result.get('places')
    require(result.get('truncated', False) is False and isinstance(places, list)
            and len(places) == 1 and isinstance(places[0], dict), 'agent_changed')
    place = places[0]
    require(sid(place.get('orcaSessionId')) == session
            and (place.get('hostId'), place.get('kind'), place.get('agent')) == ('local', 'chat', 'omp')
            and place.get('state') == 'done' and type(place.get('updatedAt')) in (int, float)
            and place['updatedAt'] == updated_at, 'agent_changed')


def reap(kernel, call, pid, session, baseline, cpu, root, omp, idle, deadline):
    inv = inventory(call)  # Repeat every Orca protection for this signal, not once per batch.
    inv.activity(session, time.time(), idle)
    settlement_clear(inv, deadline)
    table = processes()
    apps, _ = applications(kernel, table, omp)
    require(apps.get(pid) == session and list(apps.values()).count(session) == 1,
            'session_identity_changed')
    with closing(select.kqueue()) as queue:
        queue.control([select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD,
                                     fflags=select.KQ_NOTE_EXIT)], 0)
        files = transcripts(apps, root)
        open_file = files.get(pid)
        require(open_file is not None and list(files.values()).count(open_file) == 1,
                'transcript_fd_unverified')
        # Old bulk state cannot authorize a signal if a turn resumed while lsof ran.
        verify_live_agent(call, session, baseline.activity[1])
        proof, after = inspect(kernel, inv, processes(), pid, session, open_file, omp, idle)
        require(proof == baseline and quiet(cpu, after), 'revalidation_changed')
        # lsof and transcript inspection can outlive the initial settlement snapshot.
        inv.pinned, inv.active, inv.unmapped, inv.settlement_running = automation_state(call)
        settlement_clear(inv, deadline)
        proof, after = inspect(kernel, inv, processes(), pid, session, open_file, omp, idle)
        require(proof == baseline and quiet(cpu, after), 'revalidation_changed')
        # A turn could have started and finished before we acquired both fences.
        # Refresh the full proof under exclusion and hold it through exit observation.
        with admission_fence('settlement'), admission_fence('chat'):
            inv = inventory(call)
            settlement_clear(inv, deadline)
            proof, after = inspect(kernel, inv, processes(), pid, session, open_file, omp, idle)
            require(proof == baseline and quiet(cpu, after), 'revalidation_changed')
            verify_live_agent(call, session, baseline.activity[1])
            require(not queue.control(None, 1, 0) and time.monotonic() < deadline,
                    'process_exited_or_clearance_expired')
            error = kernel.terminate(proof.identity)
            if error:
                return error, False
            try:
                return 0, bool(queue.control(None, 1, 20))
            except OSError:
                return 0, False  # Signal accepted; no retry if exit can't be observed.


def sweep(kernel, call, root, omp, idle, limit, deadline=None):
    inv = inventory(call)
    table = processes()
    apps, kept = applications(kernel, table, omp)
    counts = Counter(apps.values())
    files = transcripts(apps, root)
    file_counts = Counter(files.values())
    pending, candidates = {}, []
    for pid, session in apps.items():
        try:
            require(counts[session] == 1, 'ambiguous_process_session')
            require(file_counts[files.get(pid)] <= 1, 'shared_transcript')
            proof, cpu = inspect(kernel, inv, table, pid, session, files.get(pid), omp, idle)
            pending[pid] = session, proof, cpu
        except Unverified as exc:
            kept[str(exc)] += 1
    if pending:
        time.sleep(SAMPLE)
        table = processes()
        apps, _ = applications(kernel, table, omp)
        counts = Counter(apps.values())
        files = transcripts(apps, root)
        file_counts = Counter(files.values())
        inv = inventory(call)
        for pid, (session, baseline, cpu) in pending.items():
            try:
                require(apps.get(pid) == session and counts[session] == 1,
                        'session_identity_changed')
                require(file_counts[files.get(pid)] <= 1, 'shared_transcript')
                proof, after = inspect(kernel, inv, table, pid, session, files.get(pid), omp, idle)
                require(proof == baseline, 'proof_changed_during_sample')
                require(quiet(cpu, after), 'cpu_active')
                candidates.append((pid, session, proof, after))
            except Unverified as exc:
                kept[str(exc)] += 1

    now = time.time()
    candidates.sort(key=lambda row: row[2].latest())
    eligible = [{'pid': pid, 'session': session, 'idleSeconds': int(now - proof.latest())}
                for pid, session, proof, _ in candidates]
    report = {'at': datetime.now(timezone.utc).isoformat(),
              'mode': 'dry-run' if deadline is None else 'apply', 'idleSeconds': idle,
              'scanned': len(eligible) + sum(kept.values()), 'excluded': dict(kept),
              'eligible': len(eligible), 'oldestIdleSeconds': eligible[0]['idleSeconds'] if eligible else None,
              'candidates': eligible, 'signaled': 0, 'exited': 0}
    if deadline is not None:
        for pid, session, baseline, cpu in candidates:
            if report['signaled'] >= limit:
                break
            try:
                error, gone = reap(kernel, call, pid, session, baseline, cpu, root, omp, idle, deadline)
            except Unverified as exc:
                report.setdefault('revalidationSkipped', Counter())[str(exc)] += 1
                if str(exc).startswith(('settlement_', 'chat_fence_', 'inventory_command_')):
                    break
                continue
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                report['abort'] = 'apply_unverified'
                break
            if error:
                report['signalError'] = error
                break
            report['signaled'] += 1
            report['exited'] += int(gone)
            if not gone:
                break  # Never retry or escalate when exit is unconfirmed.
    return report


def launch_agent(script):
    log = Path.home() / 'Library/Logs/acp-idle-reaper-macos.jsonl'
    return {
        'Label': LABEL, 'ProgramArguments': ['/usr/bin/python3', '-B', str(script), '--dry-run'],
        'StartInterval': 600, 'RunAtLoad': True, 'ProcessType': 'Background', 'Umask': 0o077,
        'StandardOutPath': str(log), 'StandardErrorPath': str(log),
    }


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='report only (default)')
    mode.add_argument('--apply', action='store_true', help='manually send SIGTERM after full revalidation')
    mode.add_argument('--print-launchd-plist', action='store_true', help='emit a dry-run-only LaunchAgent')
    parser.add_argument('--idle-seconds', type=int, default=IDLE)
    parser.add_argument('--limit', type=int, choices=range(1, MAX_TERMS + 1), default=MAX_TERMS)
    parser.add_argument('--settlement-clear-for', type=int, metavar='SECONDS',
                        help='operator-confirmed collection/closing-free window; required for --apply (1–300s)')
    parser.add_argument('--settlement-fenced', action='store_true',
                        help=f'confirm ALL settlement producers including launchd hold a shared flock on '
                             f'{STATE}/settlement-admission.lock before admission through completion, '
                             'without replacing the file. If unknown or unsupported, use dry-run only.')
    parser.add_argument('--chat-fenced', action='store_true',
                        help=f'confirm ALL ACP turn sources, including ordinary chats and resumes, hold '
                             f'a shared flock on {STATE}/chat-admission.lock from before admission '
                             'through completion without replacing the file, and recheck process liveness '
                             'after acquiring it. If unknown or unsupported, use dry-run only.')
    args = parser.parse_args(argv)
    if args.apply != args.chat_fenced:
        parser.error('--apply and --chat-fenced must be used together')
    if args.apply != args.settlement_fenced:
        parser.error('--apply and --settlement-fenced must be used together')
    if args.idle_seconds <= 0:
        parser.error('--idle-seconds must be positive')
    if args.apply != (args.settlement_clear_for is not None) or (
            args.apply and not 1 <= args.settlement_clear_for <= 300):
        parser.error('--apply requires --settlement-clear-for between 1 and 300 seconds')
    return args


def main():
    args = parse_args()
    if args.print_launchd_plist:
        plistlib.dump(launch_agent(Path(__file__).resolve()), sys.stdout.buffer)
        return 0
    deadline = time.monotonic() + args.settlement_clear_for if args.apply else None
    home = Path.home()
    orca = '/usr/local/bin/orca'  # macOS app's stable CLI link, not the headless orcad shim.
    lock = STATE / 'acp-idle-reaper-macos.lock'
    os.umask(0o077)
    try:
        require(sys.platform == 'darwin' and os.getuid() != 0, 'requires_unprivileged_macos')
        with os.fdopen(os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'w') as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            report = sweep(Darwin(), lambda *args: rpc(orca, *args),
                           (home / '.omp/agent/sessions').resolve(strict=True),
                           (home / '.local/bin/omp').resolve(strict=True),
                           args.idle_seconds, args.limit, deadline)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, re.error) as exc:
        report = {'mode': 'apply' if args.apply else 'dry-run', 'signaled': 0,
                  'abort': str(exc) if isinstance(exc, Unverified) else type(exc).__name__}
    print(json.dumps(report, sort_keys=True), flush=True)
    return int('abort' in report or 'signalError' in report or report['signaled'] != report['exited'])


if __name__ == '__main__':
    raise SystemExit(main())
