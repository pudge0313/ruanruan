#!/usr/bin/env python3
"""Remove old stopped workers owned by the Ruanruan desktop operator."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import subprocess


PROJECT = 'ruanruan-wechat-desktop'
SERVICES = {
    '/ruanruan-wechat-reader': 'reader',
    '/ruanruan-wechat-vision': 'vision',
    '/ruanruan-wechat-login-probe': 'reader',
    '/ruanruan-wechat-login-vision': 'vision',
}


def docker(*args):
    return subprocess.run(['/usr/bin/docker', *args], capture_output=True, text=True, timeout=20)


def clean(apply, now):
    stopped = docker('ps', '-aq', '--no-trunc', '--filter', 'status=exited',
                     '--filter', f'label=com.docker.compose.project={PROJECT}',
                     '--filter', 'label=managed-by=database-operator')
    stopped.check_returncode()
    eligible, removed, failures = [], [], []
    for container_id in stopped.stdout.split():
        inspection = docker('container', 'inspect', container_id)
        if inspection.returncode:
            if 'No such container' not in inspection.stderr and 'No such object' not in inspection.stderr:
                failures.append(container_id)
            continue
        container, = json.loads(inspection.stdout)
        name, state, labels = container['Name'], container['State'], container['Config']['Labels'] or {}
        if (name not in SERVICES or labels.get('com.docker.compose.project') != PROJECT
                or labels.get('com.docker.compose.service') != SERVICES[name]
                or labels.get('managed-by') != 'database-operator' or state['Status'] != 'exited'):
            continue
        finished = datetime.fromisoformat(state['FinishedAt'].replace('Z', '+00:00'))
        if finished > now - timedelta(days=1):
            continue
        eligible.append(name.lstrip('/'))
        if apply:
            # Docker refuses ordinary removal if the worker became active again.
            result = docker('container', 'rm', container_id)
            if result.returncode == 0:
                removed.append(name.lstrip('/'))
            elif not any(message in result.stderr for message in ('container is running', 'No such container')):
                failures.append(container_id)
    print(json.dumps({'eligible': eligible, 'removed': removed, 'failures': failures}))
    return bool(failures)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Remove eligible stopped workers')
    raise SystemExit(clean(parser.parse_args().apply, datetime.now(timezone.utc)))
