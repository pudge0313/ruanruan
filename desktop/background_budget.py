"""One memory-heavy background job at a time, with foreground admission priority."""
from contextlib import closing, contextmanager
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sqlite3
import sys
import time
import uuid


def budget_paths():
    home = Path.home()
    lock = Path(os.environ.get('WCB_BACKGROUND_LOCK', str(home / '.wechat-codex-background.lock')))
    roots = [home / '.wechat-codex-desktop/app', home / '.wechat-codex-bridge']
    if os.environ.get('WCB_BACKGROUND_APPS'):
        roots = [Path(value) for value in os.environ['WCB_BACKGROUND_APPS'].split(os.pathsep) if value]
    return lock, roots


def foreground_busy(roots, now=None, life=False):
    now = time.time() * 1000 if now is None else now
    for root in roots:
        try:
            lease = json.loads((root / "proactive-active.json").read_text())
            if lease.get("until", 0) > now and isinstance(lease.get("pid"), int) and lease["pid"] > 0:
                os.kill(lease["pid"], 0)
                return True
        except (OSError, ValueError, TypeError):
            pass
        # Generation has already finished when its reply reaches the GUI.
        # Keep background workers out of that send/receipt phase as well.
        config = root.parent / 'bridge.json'
        if config.is_file():
            try:
                settings = json.loads(config.read_text())
                channel = Path(settings['queueDirectory']) / 'channel.sqlite3'
                if channel.is_file():
                    with closing(sqlite3.connect(channel.resolve().as_uri() + '?mode=ro', uri=True, timeout=.05)) as db:
                        if db.execute('SELECT 1 FROM ui_lease WHERE expires>? LIMIT 1', (now,)).fetchone(): return True
                        if life:
                            # Only unclaimed work on a held account is inert. Claimed work,
                            # other accounts and active delivery verification still take priority.
                            for table, waiting, active in [('incoming', 'pending', ('processing', 'processing')),
                                                           ('outgoing', 'queued', ('claimed', 'ready'))]:
                                if db.execute(f"""SELECT 1 FROM {table} AS task
                                    WHERE status IN (?, ?) OR (status=? AND (
                                        NOT EXISTS (SELECT 1 FROM send_hold WHERE account=task.account)
                                        OR EXISTS (SELECT 1 FROM channel_pause WHERE account=task.account)))
                                    LIMIT 1""", (*active, waiting)).fetchone():
                                    return True
                        else:
                            if db.execute("SELECT 1 FROM outgoing WHERE status IN ('queued','claimed','ready') LIMIT 1").fetchone(): return True
                            if db.execute("SELECT 1 FROM incoming WHERE status IN ('pending','processing') LIMIT 1").fetchone(): return True
            except sqlite3.Error:
                # A short writer lock should give the chat its turn, too.
                return True
            except (OSError, ValueError, KeyError, TypeError):
                pass
        for status in (root / 'jobs').glob('*/status.json'):
            try:
                if now - status.stat().st_mtime * 1000 > 120_000: continue
                value = json.loads(status.read_text())
                if value.get('state') not in ('pending', 'running') or now - value.get('updatedAt', 0) > 120_000: continue
                job = json.loads((status.parent / 'job.json').read_text())
                if job.get('kind') in ('codex', 'update'): return True
            except (OSError, ValueError, TypeError):
                continue
    return False


def memory_available(path=Path('/proc/meminfo')):
    values = dict(line.split(':', 1) for line in path.read_text().splitlines() if ':' in line)
    return int(values['MemAvailable'].split()[0]) * 1024


@contextmanager
def background_slot(life=False):
    lock, roots = budget_paths()
    lock.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with lock.open('a') as stream:
        lock.chmod(0o600)
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
            return
        # Existing jobs continue; admission waits for memory and current chat.
        # The lock is independent of UI and never blocks a foreground worker.
        if memory_available() < 384 * 1024 * 1024 or foreground_busy(roots, life=life):
            yield None
        else:
            yield stream


def write_status(directory, **changes):
    path = directory / 'status.json'
    value = json.loads(path.read_text())
    temporary = path.with_name('status.' + uuid.uuid4().hex + '.tmp')
    temporary.write_text(json.dumps({**value, **changes, 'updatedAt': int(time.time() * 1000)}, ensure_ascii=False))
    temporary.chmod(0o600); temporary.replace(path)


def run_job(directory, command):
    directory = Path(directory)
    job = json.loads((directory / 'job.json').read_text())
    life = job.get('kind') == 'life'
    latest_start = (job.get('life') or {}).get('latestStartAt') if life else None
    while True:
        if latest_start is not None and time.time() * 1000 >= latest_start:
            write_status(directory, state='stopped', phase='心跳排队过时，未调用模型')
            return 0
        if (directory / 'stop').exists():
            write_status(directory, state='stopped', phase='后台任务在等待资源时已取消')
            return 0
        with background_slot(life=life) as slot:
            if slot is not None:
                if latest_start is not None and time.time() * 1000 >= latest_start:
                    continue
                # Keep the lock across the worker. systemd KillMode=control-group
                # terminates both wrapper and child if the unit is stopped.
                return subprocess.call(command, pass_fds=(slot.fileno(),))
        write_status(directory, state='pending', phase='等待后台资源；优先处理当前聊天')
        time.sleep(2)


if __name__ == '__main__':
    if len(sys.argv) < 4 or sys.argv[2] != '--': raise SystemExit('usage: background_budget.py JOB_DIRECTORY -- COMMAND...')
    raise SystemExit(run_job(sys.argv[1], sys.argv[3:]))
