import json
import os
from pathlib import Path
import re
import tempfile
import time
import unittest
from contextlib import ExitStack
from dataclasses import replace
from unittest.mock import Mock, patch

if __package__:
    from . import acp_idle_reaper_macos as reaper
else:
    import acp_idle_reaper_macos as reaper

SESSION = '12345678-1234-1234-1234-123456789abc'
NOW = 10_000
OMP = Path('/test/omp')
GOOD = {'type': 'message', 'message': {'role': 'assistant', 'stopReason': 'stop'}}
OTHER = '87654321-1234-1234-1234-123456789abc'
DONE = {'orcaSessionId': SESSION, 'hostId': 'local', 'kind': 'chat', 'agent': 'omp',
        'state': 'done', 'updatedAt': 1000}


def orca_rpc(*args):
    cmd = args[:2]
    if cmd == ('status',):
        return {'app': {'running': True, 'pid': 10}, 'graph': {'state': 'ready'}}
    if cmd == ('agent', 'list'):
        return {'truncated': False, 'hostScope': {'hostIds': ['local']}, 'agents': []}
    if cmd == ('bot', 'list'):
        return {'bots': [{'name': 'local', 'chats': {}}, {'name': 'paired'}]}
    if cmd == ('bot', 'chats') and args[3] == 'local':
        return {'chats': [{'id': SESSION, 'home': True}]}
    if cmd == ('orchestration', 'worker-list'):
        if args[3] != 'retained':
            return {'scope': {'source': 'all'}, 'workers': [],
                    'page': {'total': 0, 'hasMore': False, 'nextCursor': None}}
        second = '--cursor' in args
        worker = {'terminalState': 'retained',
                  'resource': {'endpointIncarnation': 'structured:' + (OTHER if second else SESSION)}}
        return {'scope': {'source': 'all'}, 'workers': [worker],
                'page': {'total': 2, 'hasMore': not second, 'nextCursor': None if second else 'next'}}
    if cmd == ('automations', 'list'):
        return {'orphanCount': 0, 'automations': [{'id': 'id', 'name': 'settlement',
                                                  'bot': {'chat': {'sessionId': OTHER}}}]}
    if cmd == ('automations', 'runs') and len(args) == 2:
        return {'runs': [{'status': 'dispatched', 'automationId': 'id', 'chatSessionId': SESSION}]}
    raise AssertionError(cmd)


def inventory():
    chat = {'id': SESSION, 'home': False, 'self': False, 'closed': False,
            'lastActivityAt': (NOW - 1801) * 1000}
    place = {'orcaSessionId': SESSION, 'hostId': 'local', 'kind': 'chat', 'agent': 'omp',
             'state': 'done', 'updatedAt': chat['lastActivityAt']}
    return reaper.Inventory(1, set(), {SESSION: [place]}, {SESSION: chat}, set(), set(), set(),
                            False, False, set(), [])


class SafetyTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.command = reaper.command
        self.stack.enter_context(patch.object(reaper, 'select', Mock()))
        self.stack.enter_context(patch.object(reaper, 'command', side_effect=AssertionError('unexpected command')))

    def test_session_id_accepts_only_one_optional_prefix(self):
        prefix = 'orca_session_id:'
        self.assertEqual(reaper.sid(SESSION), SESSION)
        self.assertEqual(reaper.sid(prefix + SESSION), SESSION)
        for value in (None, prefix, prefix + prefix + SESSION, 'other:' + SESSION):
            with self.subTest(value=value), self.assertRaisesRegex(reaper.Unverified, 'session_identity_unverified'):
                reaper.sid(value)

    def test_helper_timeout_bounds_cleanup(self):
        expired = reaper.subprocess.TimeoutExpired('helper', 2)
        for waits, reason in [([0], 'inventory_command_timed_out'),
                              ([expired, -9], 'inventory_command_timed_out'),
                              ([expired, expired], 'inventory_command_cleanup_timed_out')]:
            with self.subTest(reason=reason), patch.object(reaper.subprocess, 'Popen') as spawn:
                child = spawn.return_value
                child.communicate.side_effect = expired
                child.wait.side_effect = waits
                with self.assertRaisesRegex(reaper.Unverified, reason):
                    self.command('helper', timeout=1)
                child.communicate.assert_called_once_with(timeout=1)
                child.terminate.assert_called_once_with()
                self.assertEqual(child.kill.call_count, len(waits) - 1)
                self.assertEqual([c.kwargs for c in child.wait.call_args_list], [{'timeout': 2}] * len(waits))
                child.stdout.close.assert_called_once_with()
                child.__exit__.assert_not_called()

    def test_inventory_keeps_paged_workers_and_newly_dispatched_pinned_runs(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(reaper, 'STATE', Path(directory)):
            inv = reaper.inventory(orca_rpc)
        self.assertEqual(inv.workers, {SESSION, OTHER})
        self.assertEqual(inv.active, {SESSION})
        self.assertEqual(inv.pinned, {OTHER})
        self.assertTrue(inv.settlement_running)

    def test_process_inventory_counts_padded_macos_names(self):
        uid = os.getuid()
        output = f' 12 11 {uid} Ss omp             \n'.encode()
        kernel = Mock()
        kernel.exe.return_value = OMP
        kernel.argv_env.return_value = ([b'/test/omp', b'acp'],
                                        [b'ORCA_AGENT_SESSION_ID=' + SESSION.encode()])
        with patch.object(reaper, 'command', return_value=(0, output)):
            self.assertEqual(reaper.applications(kernel, reaper.processes(), OMP)[0], {12: SESSION})

    def test_darwin_resolves_libproc_apis_from_libproc_handle(self):
        system = Mock(spec=['task_name_for_pid', 'task_info', 'mach_port_deallocate', 'sysctl'])
        proc = Mock(spec=['proc_pidpath', 'proc_pid_rusage', 'proc_signal_with_audittoken'])
        loaded = []

        def open_library(path, **kwargs):
            loaded.append((path, kwargs))
            return {'/usr/lib/libSystem.B.dylib': system,
                    '/usr/lib/libproc.dylib': proc}[path]

        def pidpath(pid, buf, size):
            buf.value = b'/test/omp'
            return len(buf.value)

        def rusage(pid, flavor, buf):
            values = buf._obj
            values[2], values[3], values[11] = 10, 5, 0
            return 0

        proc.proc_pidpath.side_effect = pidpath
        proc.proc_pid_rusage.side_effect = rusage
        proc.proc_signal_with_audittoken.return_value = 0
        with patch.object(reaper.c, 'CDLL', side_effect=open_library) as cdll, \
                patch.object(reaper.c.c_uint, 'in_dll', return_value=Mock(value=123)):
            kernel = reaper.Darwin()
            self.assertEqual(kernel.exe(12), OMP)
            self.assertEqual(kernel.usage(12), 15)
            self.assertEqual(kernel.terminate(bytes(32)), 0)
        self.assertEqual(cdll.call_count, 2)
        self.assertEqual([path for path, _ in loaded],
                         ['/usr/lib/libSystem.B.dylib', '/usr/lib/libproc.dylib'])
        self.assertTrue(all(kwargs == {'use_errno': True} for _, kwargs in loaded))
        proc.proc_pidpath.assert_called_once()
        proc.proc_pid_rusage.assert_called_once()
        proc.proc_signal_with_audittoken.assert_called_once()

    def test_each_orca_protection_rejects_a_completed_old_chat(self):
        for field, reason in [('own', 'current_session'), ('workers', 'orchestration_worker'),
                              ('pinned', 'pinned'), ('active', 'run_not_terminal')]:
            with self.subTest(reason=reason), self.assertRaisesRegex(reaper.Unverified, reason):
                replace(inventory(), **{field: {SESSION}}).activity(SESSION, NOW, 1800)
        for changes, reason in [({'home': True}, 'home_chat'), ({'home': None}, 'home_chat'),
                                ({'self': True}, 'self_chat'),
                                ({'lastActivityAt': (NOW - 1799) * 1000}, 'recent_activity')]:
            with self.subTest(reason=reason), self.assertRaisesRegex(reaper.Unverified, reason):
                inv = inventory()
                inv.chats[SESSION].update(changes)
                inv.activity(SESSION, NOW, 1800)
        with self.assertRaisesRegex(reaper.Unverified, 'agent_not_done'):
            inv = inventory()
            inv.agents[SESSION][0]['state'] = 'working'
            inv.activity(SESSION, NOW, 1800)
        with self.assertRaisesRegex(reaper.Unverified, 'unmapped_unfinished_run'):
            replace(inventory(), unmapped=True).activity(SESSION, NOW, 1800)
        with self.assertRaisesRegex(reaper.Unverified, 'operator_protected'):
            replace(inventory(), protected_ids={SESSION[:8]}).activity(SESSION, NOW, 1800)

    def test_transcript_requires_same_inode_complete_final_turn_and_no_operator_match(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / 'session.jsonl'
            ended = json.dumps(GOOD).encode() + b'\n'
            for data, reason in [(ended, None), (ended[:-1], 'transcript_unverified'),
                                 (ended + b'{"type":"message","message":{"role":"user"}}\n', 'transcript_unfinished'),
                                 (ended + b'{"type":"message","message":{"role":"assistant","stopReason":"toolUse"}}\n', 'transcript_unfinished')]:
                with self.subTest(reason=reason):
                    path.write_bytes(data)
                    os.utime(path, (1, 1))
                    st = path.stat()
                    fd = (path, st.st_dev, st.st_ino)
                    if reason:
                        with self.assertRaisesRegex(reaper.Unverified, reason):
                            reaper.transcript_proof(fd, NOW, 1800, [])
                    else:
                        _, mtime = reaper.transcript_proof(fd, NOW, 1800, [])
                        self.assertEqual(mtime, 1)
                        with self.assertRaisesRegex(reaper.Unverified, 'operator_protected'):
                            reaper.transcript_proof(fd, NOW, 1800, [re.compile('assistant')])
                        with self.assertRaisesRegex(reaper.Unverified, 'transcript_fd_unverified'):
                            reaper.transcript_proof((path, st.st_dev, 0), NOW, 1800, [])
                        with self.assertRaisesRegex(reaper.Unverified, 'recent_transcript'):
                            reaper.transcript_proof(fd, 100, 1800, [])

    def test_lsof_parser_keeps_one_verified_file_and_rejects_distinct_files(self):
        root = Path('/test/sessions')
        output = (b'p21\0\nf43\0tREG\0D0x100000f\0i7\0n/test/sessions/first.jsonl\0\n'
                  b'p22\0\nf41\0tREG\0D0x100000f\0i8\0n/test/sessions/second.jsonl\0\n'
                  b'f42\0tREG\0D0x100000f\0i9\0n/test/sessions/third.jsonl\0\n')
        with patch.object(reaper, 'command', return_value=(0, output)):
            self.assertEqual(reaper.transcripts([21, 22], root),
                             {21: (root / 'first.jsonl', 0x100000f, 7)})

    def test_tree_refuses_sidecar_daemon_proxy_and_unknown_descendants(self):
        path = Path('/test/Orca.app/Contents/MacOS/Orca')
        kernel = Mock()
        kernel.identity.side_effect = lambda pid: bytes([pid])
        kernel.argv_env.return_value = ([b'provider', b'--', b'/test/omp', b'acp'],
                                        [b'ORCA_AGENT_SESSION_ID=' + SESSION.encode()])
        mine, uid = os.getpid(), os.getuid()
        p = lambda parent, name: reaper.Process(parent, uid, 'S', name)
        rows = {10: p(0, 'Orca'), 11: p(10, 'orca-provider-ex'), 12: p(11, 'omp'),
                13: p(12, 'orca-provider-ex'), mine: p(0, 'test')}
        for child_exe, reason in [(path.with_name('orca-provider-exec'), None),
                                  (path.with_name('orcad'), 'provider_tree_unverified'),
                                  (path.with_name('ocx-proxy'), 'provider_tree_unverified')]:
            with self.subTest(child=child_exe):
                kernel.exe.side_effect = {10: path, 11: path.with_name('orca-provider-exec'),
                                          12: OMP, 13: child_exe}.__getitem__
                if reason:
                    with self.assertRaisesRegex(reaper.Unverified, reason):
                        reaper.tree(kernel, (rows, {12: [13]}), 12, SESSION, 10, OMP)
                else:
                    self.assertEqual(reaper.tree(kernel, (rows, {12: [13]}), 12, SESSION, 10, OMP)[1], [13])
        with self.assertRaisesRegex(reaper.Unverified, 'has_children'):
            reaper.tree(kernel, (rows, {12: [13], 13: [14]}), 12, SESSION, 10, OMP)
        with self.assertRaisesRegex(reaper.Unverified, 'reaper_ancestor'):
            reaper.tree(kernel, ({**rows, mine: p(12, 'test')}, {}), 12, SESSION, 10, OMP)

    def test_settlement_blocks_even_with_operator_clearance(self):
        with patch.object(reaper, 'command', return_value=(0, b'PID\tStatus\tLabel\n99\t0\tcom.neon.settlement\n')):
            with self.assertRaisesRegex(reaper.Unverified, 'settlement_launchd_active'):
                reaper.settlement_clear(inventory(), time.monotonic() + 60)
        with self.assertRaisesRegex(reaper.Unverified, 'settlement_automation_active'):
            reaper.settlement_clear(replace(inventory(), settlement_running=True), time.monotonic() + 60)
        with self.assertRaisesRegex(reaper.Unverified, 'settlement_clearance_expired'):
            reaper.settlement_clear(inventory(), time.monotonic() - 1)

    def test_dry_run_never_enters_signal_path(self):
        kernel = Mock()
        proof = reaper.Proof(b'identity', (), ('inode',), (1000, 1000), 1)
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), processes=Mock(),
                            applications=Mock(return_value=({42: SESSION}, reaper.Counter())),
                            transcripts=Mock(return_value={42: ('fd',)}),
                            inspect=Mock(return_value=(proof, (1,))), SAMPLE=0):
            report = reaper.sweep(kernel, None, None, OMP, 1800, 20)
        self.assertEqual((report['eligible'], report['signaled'], report['exited']), (1, 0, 0))
        kernel.terminate.assert_not_called()
        agent = reaper.launch_agent(Path('/test/bot/scripts/reaper.py'))
        self.assertEqual((agent['ProgramArguments'][-1], agent['StartInterval']), ('--dry-run', 600))
        self.assertEqual(Path(agent['StandardOutPath']).parent, Path.home() / 'Library/Logs')

    def test_revalidation_refuses_changed_identity_and_a_resumed_turn(self):
        kernel = Mock()
        baseline = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        queue = Mock()
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), settlement_clear=Mock(),
                            processes=Mock(), applications=Mock(return_value=({42: SESSION}, {})),
                            transcripts=Mock(return_value={42: ('fd',)})), patch.object(reaper.select, 'kqueue', return_value=queue):
            for state, token, reason in [('working', b'original', 'agent_changed'),
                                         ('done', b'reused', 'revalidation_changed')]:
                with self.subTest(reason=reason), patch.object(reaper, 'inspect', return_value=(replace(baseline, identity=token), (1,))):
                    call = Mock(return_value={'places': [{**DONE, 'state': state}]})
                    with self.assertRaisesRegex(reaper.Unverified, reason):
                        reaper.reap(kernel, call, 42, SESSION, baseline, (1,), None, OMP, 1800, time.monotonic() + 60)
        kernel.terminate.assert_not_called()

    def mock_fence(self, events):
        paths = [reaper.STATE / f'{kind}-admission.lock' for kind in ('settlement', 'chat')]
        self.stack.enter_context(patch.object(os, 'open', side_effect=lambda path, _: 123 + paths.index(path)))
        self.stack.enter_context(patch.object(os, 'fstat', return_value=Mock(
            st_mode=reaper.stat.S_IFREG, st_uid=os.getuid(), st_nlink=1)))
        self.stack.enter_context(patch.object(os, 'close', side_effect=lambda fd: events.append(('release', fd))))
        return self.stack.enter_context(patch.object(reaper.fcntl, 'flock',
                                                     side_effect=lambda fd, _: events.append(('lock', fd))))

    def test_final_live_check_after_settlement_and_inspection(self):
        baseline = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        events = []
        lock = self.mock_fence(events)
        for final in ({'places': [{**DONE, 'state': 'working'}]},
                      {'places': [{**DONE, 'updatedAt': 2000}]},
                      {'places': [DONE], 'truncated': True}, {'places': []},
                      {'places': [DONE, DONE]}, {'places': [DONE]}):
            kernel = Mock()
            kernel.terminate.side_effect = lambda _: events.append('dispatch') or 0
            reaper.select.kqueue.return_value.control.side_effect = (
                lambda *args: events.append('wait') if args[-1] == 20 else [])
            events.clear()
            def show(*args):
                self.assertEqual(args, ('agent', 'show', 'orca_session_id:' + SESSION))
                events.append('show')
                return {'places': [DONE]} if len(events) == 1 else final

            with self.subTest(final=final), patch.multiple(
                    reaper, inventory=Mock(return_value=inventory()), processes=Mock(),
                    applications=Mock(return_value=({42: SESSION}, {})),
                    transcripts=Mock(return_value={42: ('fd',)}), settlement_clear=Mock(),
                    automation_state=Mock(side_effect=lambda _: events.append('refresh') or (set(), set(), False, False)),
                    inspect=Mock(side_effect=lambda *_: events.append('inspect') or (baseline, (1,)))):
                args = kernel, show, 42, SESSION, baseline, (1,), None, OMP, 1800, time.monotonic() + 60
                if final == {'places': [DONE]}:
                    self.assertEqual(reaper.reap(*args), (0, False))
                    kernel.terminate.assert_called_once_with(b'original')
                else:
                    with self.assertRaisesRegex(reaper.Unverified, 'agent_changed'):
                        reaper.reap(*args)
                    kernel.terminate.assert_not_called()
                lock.assert_called_with(124, reaper.fcntl.LOCK_EX | reaper.fcntl.LOCK_NB)
                self.assertEqual(events, ['show', 'inspect', 'refresh', 'inspect', ('lock', 123),
                                          ('lock', 124), 'inspect', 'show']
                                 + (['dispatch', 'wait'] if final == {'places': [DONE]} else [])
                                 + [('release', 124), ('release', 123)])

    def test_settlement_starting_during_revalidation_blocks_dispatch(self):
        clear = b'PID\tStatus\tLabel\n'
        events = []
        lock = self.mock_fence(events)
        baseline = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        for reason in ('settlement_automation_active', 'settlement_launchd_active',
                       'settlement_automation_unverified', 'settlement_launchd_unverified', 'busy', 'chat_busy'):
            events.clear()
            if reason == 'busy':
                lock.side_effect = BlockingIOError('busy')
            elif reason == 'chat_busy':
                lock.side_effect = [None, BlockingIOError('chat_busy')]
            kernel = Mock()
            launch = clear + (b'99\t0\tclosing\n' if reason == 'settlement_launchd_active' else b'')
            if reason == 'settlement_launchd_unverified':
                launch += b'?\t0\tclosing\n'
            run = {'status': 'dispatched', 'chatSessionId': OTHER,
                   'automationId': 'new' if reason == 'settlement_automation_unverified' else 'id'}
            call = Mock(side_effect=[
                {'places': [DONE]},
                {'orphanCount': 0, 'automations': []},
                {'runs': []},
                {'orphanCount': 0, 'automations': [{'id': 'id', 'name': 'closing'}]},
                {'runs': [] if reason.startswith('settlement_launchd') else [run]},
            ])
            def snapshot(rpc):
                inv = inventory()
                if events:
                    inv.pinned, inv.active, inv.unmapped, inv.settlement_running = reaper.automation_state(rpc)
                return inv

            with self.subTest(reason=reason), patch.multiple(
                    reaper, inventory=Mock(side_effect=snapshot), processes=Mock(),
                    applications=Mock(return_value=({42: SESSION}, {})),
                    transcripts=Mock(return_value={42: ('fd',)}),
                    inspect=Mock(return_value=(baseline, (1,))),
                    command=Mock(side_effect=[(0, clear), (0, clear), (0, launch)])):
                with self.assertRaisesRegex(BlockingIOError if reason.endswith('busy') else reaper.Unverified, reason):
                    reaper.reap(kernel, call, 42, SESSION, baseline, (1,), None, OMP, 1800, time.monotonic() + 60)
                self.assertEqual(events[-1], ('release', 123))
                kernel.terminate.assert_not_called()

    def test_missing_chat_fence_aborts_apply_without_dispatch(self):
        kernel = Mock()
        proof = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        events = []
        self.mock_fence(events)
        with patch.object(os, 'open', side_effect=[123, FileNotFoundError()]), patch.multiple(
                reaper, inventory=Mock(return_value=inventory()), processes=Mock(), SAMPLE=0,
                applications=Mock(return_value=({42: SESSION}, reaper.Counter())),
                transcripts=Mock(return_value={42: ('fd',)}), settlement_clear=Mock(),
                automation_state=Mock(return_value=(set(), set(), False, False)),
                inspect=Mock(return_value=(proof, (1,)))):
            report = reaper.sweep(kernel, Mock(return_value={'places': [DONE]}), None, OMP,
                                  1800, 1, time.monotonic() + 60)
        self.assertEqual(report['abort'], 'apply_unverified')
        self.assertEqual(events, [('lock', 123), ('release', 123)])
        kernel.terminate.assert_not_called()

    def test_apply_requires_unambiguous_admission_clearance(self):
        for options in [('--apply',), ('--apply', '--dry-run'), ('--app',),
                        ('--apply', '--settlement-clear-for', '60'),
                        ('--apply', '--settlement-fenced', '--settlement-clear-for', '60'),
                        ('--apply', '--chat-fenced', '--settlement-clear-for', '60'),
                        ('--apply', '--chat-fenced', '--settlement-fenced', '--settlement-clear-for', '301')]:
            with self.subTest(options=options):
                with patch('sys.stderr'), self.assertRaises(SystemExit) as error:
                    reaper.parse_args(options)
                self.assertEqual(error.exception.code, 2)
        self.assertTrue(reaper.parse_args(['--apply', '--chat-fenced', '--settlement-fenced',
                                          '--settlement-clear-for', '60']).apply)


if __name__ == '__main__':
    unittest.main()
