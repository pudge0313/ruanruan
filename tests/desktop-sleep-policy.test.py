"""Offline sleep policy and group polling; no real account, model or desktop."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock
from datetime import datetime

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'desktop'))
from sleep_policy import sleep_status
spec=importlib.util.spec_from_file_location('sleep_reader_fixtures',ROOT/'tests/desktop-database-reader.test.py')
helper=importlib.util.module_from_spec(spec);sys.modules[spec.name]=helper;spec.loader.exec_module(helper)


class SleepTests(unittest.TestCase):
    def test_night_awake_window_and_morning_cutoff(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);folder=root/'app/character-life';folder.mkdir(parents=True)
            at=lambda time:int(datetime.fromisoformat('2026-11-11T'+time+':00+08:00').timestamp()*1000)
            self.assertTrue(sleep_status(root,at('01:00'))['sleeping'])
            self.assertFalse(sleep_status(root,at('08:00'))['sleeping'])
            with sqlite3.connect(folder/'life.sqlite3') as db:
                db.execute('CREATE TABLE state(key TEXT,value TEXT)')
                db.execute('INSERT INTO state VALUES(?,?)',('world',json.dumps({'awareness':{'lastSpokeAt':at('01:00'),'awakeUntil':at('01:10')}})))
            self.assertFalse(sleep_status(root,at('01:05'))['sleeping'])
            self.assertTrue(sleep_status(root,at('01:11'))['sleeping'])
            self.assertEqual(sleep_status(root,at('09:00'))['groupsSince'],at('08:00'))

    def reader(self):
        r=helper.reader_module.Reader()
        r.binding=lambda:{}
        r.owner=types.SimpleNamespace(username='owner')
        r.chats={name:types.SimpleNamespace(username=name,is_chatroom=name.endswith('@chatroom')) for name in ['owner','group@chatroom']}
        r.refresh_routes=Mock();r.routes={};r.watermarks={};r.since=0;r.multi_since=0
        r.shards=Mock(return_value=[('message.db','messages')]);r.watermark_key=lambda name,path:name+':'+path
        r.db=types.SimpleNamespace(_max_local_id=Mock(return_value=12),_message_column_sql=lambda:'*',_q=lambda value:value,
            execute_query=Mock(return_value=[]),_normalize_message_row=lambda row,path:row)
        return r

    def test_sleep_skips_all_group_message_queries_while_private_polling_continues(self):
        r=self.reader();r.poll(pauseGroups=True,groupsSince=1000)
        self.assertEqual([call.args[0] for call in r.shards.call_args_list],['owner'])
        self.assertEqual(r.db.execute_query.call_count,1)
        self.assertNotIn('group@chatroom:message.db',r.watermarks)

    def test_waking_filters_overnight_rows_and_advances_the_cursor_without_backlog_replay(self):
        r=self.reader();r.poll(pauseGroups=False,groupsSince=1000)
        queries=r.db.execute_query.call_args_list
        self.assertNotIn('create_time >=',queries[0].args[1])
        self.assertIn('create_time >= ?',queries[1].args[1]);self.assertEqual(queries[1].args[2],(0,1000))
        self.assertEqual(r.watermarks['group@chatroom:message.db'],12)
        self.assertEqual(r.cursor()['groupsSince'],1000)

    def test_group_media_is_not_retried_during_sleep(self):
        r=self.reader();r.pause_groups=True
        r.pending_media={'db:account:group@chatroom:message.db:1':{'next':0,'attempts':0}}
        self.assertEqual(r.poll_media()['events'],[]);self.assertEqual(r.pending_media,{})


if __name__=='__main__':unittest.main()
