"""Offline scheduling and cancellation checks; no model or service is started."""
import json
import sqlite3
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import background_budget as budget


class BudgetTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name); self.app = self.root / 'app'
        self.directory = self.app / 'jobs/job'; self.directory.mkdir(parents=True)
        self.put('status.json', {'state': 'pending', 'updatedAt': 1000})
        self.put('job.json', {'kind': 'life'})
        paths = patch.object(budget, 'budget_paths', return_value=(self.root / 'budget.lock', [self.app]))
        memory = patch.object(budget, 'memory_available', return_value=600 * 1024 * 1024)
        paths.start(); memory.start(); self.addCleanup(paths.stop); self.addCleanup(memory.stop)

    def put(self, name, value): (self.directory / name).write_text(json.dumps(value))

    def test_only_one_background_holder_and_release_after_error(self):
        with self.assertRaises(RuntimeError):
            with budget.background_slot() as first:
                self.assertIsNotNone(first)
                with budget.background_slot() as second: self.assertIsNone(second)
                raise RuntimeError('worker error')
        with budget.background_slot() as next_slot: self.assertIsNotNone(next_slot)

    def test_low_memory_and_active_foreground_defer_but_old_failed_job_does_not(self):
        with patch.object(budget, 'memory_available', return_value=100 * 1024 * 1024):
            with budget.background_slot() as slot: self.assertIsNone(slot)
        self.put('job.json', {'kind': 'codex'})
        self.put('status.json', {'state': 'running', 'updatedAt': int(budget.time.time() * 1000)})
        with budget.background_slot() as slot: self.assertIsNone(slot)
        self.put('status.json', {'state': 'running', 'updatedAt': 1000})
        with budget.background_slot() as slot: self.assertIsNotNone(slot)

    def test_pending_stop_is_consumed_without_launching_worker(self):
        (self.directory / 'stop').touch()
        with patch.object(budget.subprocess, 'call') as child:
            self.assertEqual(budget.run_job(self.directory, ['never-start']), 0)
            child.assert_not_called()
        self.assertEqual(json.loads((self.directory / 'status.json').read_text())['state'], 'stopped')

    def test_life_admits_only_when_pending_work_is_held(self):
        queue = self.root / 'queue'
        queue.mkdir()
        (self.root / 'bridge.json').write_text(json.dumps({'queueDirectory': str(queue)}))
        with sqlite3.connect(queue / 'channel.sqlite3') as db:
            db.executescript("""
                CREATE TABLE incoming(account TEXT,status TEXT);
                CREATE TABLE outgoing(account TEXT,status TEXT);
                CREATE TABLE send_hold(account TEXT);
                CREATE TABLE channel_pause(account TEXT);
                CREATE TABLE ui_lease(expires INTEGER);
                INSERT INTO send_hold VALUES ('ruanruan');
                INSERT INTO incoming VALUES ('ruanruan','pending');
                INSERT INTO outgoing VALUES ('ruanruan','queued');
            """)
            self.assertFalse(budget.foreground_busy([self.app], life=True))
            self.assertTrue(budget.foreground_busy([self.app]))
            for statement in [
                "INSERT INTO incoming VALUES ('second','pending')",
                "UPDATE incoming SET status='processing'",
                "UPDATE outgoing SET status='ready'",
                "INSERT INTO channel_pause VALUES ('ruanruan')",
            ]:
                db.execute(statement)
                db.commit()
                self.assertTrue(budget.foreground_busy([self.app], life=True), statement)
                db.executescript("""DELETE FROM incoming; DELETE FROM outgoing; DELETE FROM channel_pause;
                    INSERT INTO incoming VALUES ('ruanruan','pending');
                    INSERT INTO outgoing VALUES ('ruanruan','queued');""")

    def test_expired_life_does_not_launch_child(self):
        self.put('job.json', {'kind': 'life', 'life': {'latestStartAt': 1000}})
        with patch.object(budget.subprocess, 'call') as child:
            self.assertEqual(budget.run_job(self.directory, ['never-start']), 0)
            child.assert_not_called()
        status = json.loads((self.directory / 'status.json').read_text())
        self.assertEqual(status['state'], 'stopped')
        self.assertIn('未调用模型', status['phase'])

    def test_send_and_receipt_phases_defer_background_after_generation_finishes(self):
        queue=self.root/'queue';queue.mkdir()
        (self.root/'bridge.json').write_text(json.dumps({'queueDirectory':str(queue)}))
        with sqlite3.connect(queue/'channel.sqlite3') as db:
            db.executescript('CREATE TABLE outgoing(status TEXT); CREATE TABLE incoming(status TEXT); CREATE TABLE ui_lease(expires INTEGER);')
            for state in ('queued','claimed','ready'):
                db.execute('INSERT INTO outgoing VALUES(?)',(state,));db.commit()
                with budget.background_slot() as slot:self.assertIsNone(slot,state)
                db.execute('DELETE FROM outgoing')
            for state in ('uncertain','sent','cancelled'):
                db.execute('INSERT INTO outgoing VALUES(?)',(state,));db.commit()
                with budget.background_slot() as slot:self.assertIsNotNone(slot,state)
                db.execute('DELETE FROM outgoing')
            db.execute('INSERT INTO ui_lease VALUES(?)',(int(budget.time.time()*1000)+10000,));db.commit()
            with budget.background_slot() as slot:self.assertIsNone(slot)
            db.execute('DELETE FROM ui_lease')
            db.execute("INSERT INTO incoming VALUES('processing')");db.commit()
            with budget.background_slot() as slot:self.assertIsNone(slot)

    def test_proactive_lease_yields_background_until_expired_or_process_gone(self):
        marker=self.app/'proactive-active.json'
        marker.write_text(json.dumps({'pid':budget.os.getpid(),'until':2000}))
        self.assertTrue(budget.foreground_busy([self.app],1000))
        self.assertFalse(budget.foreground_busy([self.app],2001))
        with patch.object(budget.os,'kill',side_effect=ProcessLookupError):
            self.assertFalse(budget.foreground_busy([self.app],1000))

    def test_child_runs_under_shared_lock_and_propagates_return_code(self):
        def child(_command, **options):
            self.assertEqual(len(options['pass_fds']), 1)
            with budget.background_slot() as slot: self.assertIsNone(slot)
            return 7
        with patch.object(budget.subprocess, 'call', side_effect=child):
            self.assertEqual(budget.run_job(self.directory, ['offline-fixture']), 7)


if __name__ == '__main__': unittest.main()
