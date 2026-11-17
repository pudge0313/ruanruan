"""Read-only character sleep policy; no WeChat database, model or UI action."""
import json
import sqlite3
import time
from datetime import datetime, timezone, timedelta


def sleep_status(data, now=None):
    now=time.time()*1000 if now is None else now
    local=datetime.fromtimestamp(now/1000,timezone(timedelta(hours=8)))
    midnight=local.replace(hour=0,minute=0,second=0,microsecond=0).timestamp()*1000
    start=midnight+(-1 if local.hour<8 else 23)*3600000;end=start+9*3600000
    awake_until=last_spoke=0
    path=data/'app/character-life/life.sqlite3'
    if path.exists():
        try:
            with sqlite3.connect('file:'+str(path)+'?mode=ro',uri=True,timeout=.1) as db:
                row=db.execute("SELECT value FROM state WHERE key='world'").fetchone()
                world=json.loads(row[0]) if row else {}
            if not isinstance(world,dict):world={}
            awareness=world.get('awareness') or {};activity=world.get('activity') or {}
            if not isinstance(awareness,dict):awareness={}
            if not isinstance(activity,dict):activity={}
            awake_until=awareness.get('awakeUntil',0);last_spoke=awareness.get('lastSpokeAt',0)
            if activity.get('source')!='simulated_routine' and not any(word in activity.get('text','') for word in ('睡','晚安','上床')):
                awake_until=max(awake_until,activity.get('until',0))
        except (OSError,sqlite3.Error,ValueError,TypeError):pass
    morning=midnight+(-16 if local.hour<8 else 8)*3600000
    return {'sleeping':start<=now<end and now>=awake_until,'start':start,'end':end,
        'groupsSince':max(morning,last_spoke) if local.hour>=23 or local.hour<8 else morning}
