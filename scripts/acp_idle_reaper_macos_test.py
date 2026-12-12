import errno
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from dataclasses import replace
from unittest.mock import Mock, patch

import acp_idle_reaper_macos as reaper

SESSION = '12345678-1234-1234-1234-123456789abc'
NOW = 10_000
OMP = Path('/test/omp')
GOOD = {'type': 'message', 'message': {'role': 'assistant', 'stopReason': 'stop'}}
OTHER = '87654321-1234-1234-1234-123456789abc'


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

    def test_running_aside_helper_is_not_a_settlement_job(self):
        jobs = (b'PID\tStatus\tLabel\n'
                b'42\t0\tlocal.settlement-integration-v2.aside-cli.41-abc\n'
                b'-\t0\tcom.neon.migrated.settlement-daily-launch\n')
        with patch.object(reaper, 'command', return_value=(0, jobs)):
            reaper.settlement_clear(inventory(), time.monotonic() + 60)
        with patch.object(reaper, 'command', return_value=(0, jobs + b'43\t0\tcom.neon.aside-cli-closing\n')):
            with self.assertRaisesRegex(reaper.Unverified, 'settlement_launchd_active'):
                reaper.settlement_clear(inventory(), time.monotonic() + 60)

    def test_apply_retries_a_contended_lock_without_stealing_it(self):
        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / 'reaper.lock'
            with lock.open('wb') as holder, lock.open('wb') as stream, lock.open('wb') as competitor:
                fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(reaper.Unverified, 'reaper_lock_busy'):
                    reaper.lock_tick(stream, None)
                with patch.object(reaper.time, 'sleep', side_effect=lambda _: fcntl.flock(holder, fcntl.LOCK_UN)):
                    reaper.lock_tick(stream, time.monotonic() + 60)
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(competitor, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_apply_gives_up_on_a_contended_lock_when_clearance_expires(self):
        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / 'reaper.lock'
            with lock.open('wb') as holder, lock.open('wb') as stream:
                fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.multiple(reaper.time, monotonic=Mock(side_effect=[0, 1]), sleep=Mock()):
                    with self.assertRaisesRegex(reaper.Unverified, 'reaper_lock_timeout'):
                        reaper.lock_tick(stream, 1)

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

    def test_revalidation_refuses_changed_identity_and_a_resumed_turn(self):
        kernel = Mock()
        baseline = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        place = {'orcaSessionId': SESSION, 'state': 'done', 'updatedAt': 1000}
        queue = Mock()
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), settlement_clear=Mock(),
                            processes=Mock(), applications=Mock(return_value=({42: SESSION}, {})),
                            transcripts=Mock(return_value={42: ('fd',)})), patch.object(reaper.select, 'kqueue', return_value=queue):
            for state, token, reason in [('working', b'original', 'agent_changed'),
                                         ('done', b'reused', 'revalidation_changed')]:
                with self.subTest(reason=reason), patch.object(reaper, 'inspect', return_value=(replace(baseline, identity=token), (1,))):
                    call = Mock(return_value={'places': [{**place, 'state': state}]})
                    with self.assertRaisesRegex(reaper.Unverified, reason):
                        reaper.reap(kernel, call, 42, SESSION, baseline, (1,), None, OMP, 1800, time.monotonic() + 60)
        kernel.terminate.assert_not_called()

    def test_exit_wait_retries_would_block_without_resending_sigterm(self):
        kernel = Mock()
        kernel.terminate.return_value = 0
        baseline = reaper.Proof(b'original', (), ('inode',), (1000, 1000), 1)
        place = {'orcaSessionId': SESSION, 'state': 'done', 'updatedAt': 1000}
        queue = Mock()
        queue.control.side_effect = [[], BlockingIOError(errno.EAGAIN, 'poll would block'),
                                     BlockingIOError(errno.EAGAIN, 'wait would block'), [object()]]
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), settlement_clear=Mock(),
                            processes=Mock(), applications=Mock(return_value=({42: SESSION}, {})),
                            transcripts=Mock(return_value={42: ('fd',)}),
                            inspect=Mock(return_value=(baseline, (1,)))), \
             patch.object(reaper.select, 'kqueue', return_value=queue), patch.object(reaper.time, 'sleep'):
            result = reaper.reap(kernel, Mock(return_value={'places': [place]}), 42, SESSION, baseline,
                                 (1,), None, OMP, 1800, time.monotonic() + 60)
        self.assertEqual(result, reaper.SignalResult(True))
        kernel.terminate.assert_called_once_with(baseline.identity)

    def test_exit_wait_bounds_persistent_would_block(self):
        now = 0

        def sleep(seconds):
            nonlocal now
            now += seconds

        queue = Mock()
        queue.control.side_effect = BlockingIOError(errno.EAGAIN, 'wait would block')
        with patch.multiple(reaper.time, monotonic=lambda: now, sleep=sleep), \
             patch.multiple(reaper, EXIT_TIMEOUT=1, RETRY_INTERVAL=0.25):
            self.assertEqual(reaper.wait_for_exit(queue), 'exit_timeout')
        self.assertEqual([args[2] for args, _ in queue.control.call_args_list], [1, .75, .5, .25])

    def test_apply_reports_signal_failures_and_continues_to_the_next_candidate(self):
        apps = {41: SESSION, 42: OTHER, 43: '11111111-1111-1111-1111-111111111111'}
        files = {pid: (pid,) for pid in apps}
        proof = reaper.Proof(b'identity', (), ('inode',), (1000, 1000), 1)
        outcomes = [reaper.SignalResult(False, 'sigterm_failed', errno.EPERM),
                    reaper.SignalResult(True, 'exit_timeout'), reaper.SignalResult(True)]
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), processes=Mock(),
                            applications=Mock(return_value=(apps, reaper.Counter())),
                            transcripts=Mock(return_value=files), inspect=Mock(return_value=(proof, (1,))),
                            reap=Mock(side_effect=outcomes), SAMPLE=0):
            report = reaper.sweep(Mock(), None, None, OMP, 1800, 2, time.monotonic() + 60)
        self.assertEqual((report['signaled'], report['exited']), (2, 1))
        self.assertEqual(report['results'], [
            {'pid': 41, 'session': SESSION, 'signaled': False, 'status': 'failed',
             'reason': 'sigterm_failed', 'errno': errno.EPERM},
            {'pid': 42, 'session': OTHER, 'signaled': True, 'status': 'failed', 'reason': 'exit_timeout'},
            {'pid': 43, 'session': apps[43], 'signaled': True, 'status': 'exited'},
        ])

    def test_apply_stops_batch_when_settlement_becomes_active(self):
        proof = reaper.Proof(b'identity', (), ('inode',), (1000, 1000), 1)
        reap = Mock(side_effect=reaper.Unverified('settlement_launchd_active'))
        with patch.multiple(reaper, inventory=Mock(return_value=inventory()), processes=Mock(),
                            applications=Mock(return_value=({41: SESSION, 42: OTHER}, reaper.Counter())),
                            transcripts=Mock(return_value={41: ('first',), 42: ('second',)}),
                            inspect=Mock(return_value=(proof, (1,))), reap=reap, SAMPLE=0):
            report = reaper.sweep(Mock(), None, None, OMP, 1800, 20, time.monotonic() + 60)
        self.assertEqual(report['abort'], 'settlement_launchd_active')
        self.assertEqual(report['signaled'], 0)
        reap.assert_called_once()

    def test_apply_requires_unambiguous_settlement_clearance(self):
        script = Path(reaper.__file__)
        for options in [('--apply',), ('--apply', '--dry-run'), ('--app',),
                        ('--apply', '--settlement-clear-for', '301')]:
            with self.subTest(options=options):
                completed = subprocess.run([sys.executable, '-B', str(script), *options], capture_output=True)
                self.assertEqual(completed.returncode, 2)


if __name__ == '__main__':
    unittest.main()
