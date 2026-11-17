"""Offline takeover-to-sender handoff checks; no desktop or model calls."""
from contextlib import contextmanager
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'desktop'))
spec=importlib.util.spec_from_file_location('manual_resume_driver',ROOT/'desktop/database_operator.py')
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)


class ManualResumeTests(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        self.directory=Path(folder.name);self.path=self.directory/'manual-control.json'
        self.write_manual('new',100)
        self.health={'last':time.monotonic(),'failures':0,'manualRevision':'old:99'}
        self.status={'receivePaused':False,'sendPaused':False,'manualControl':{'revision':'new:100'},
                     'outgoing':[{'status':'queued','count':1}]}
        self.events=[];self.on_lock=None;self.available=True;self.check_error=None
        self.delivery={'id':'queued'}
        def bridge(action,args):
            self.events.append(action)
            if action=='status':return self.status
            if action=='next-delivery':return {'delivery':self.delivery}
            raise AssertionError(action)
        @contextmanager
        def ui_session(blocking=False):
            self.events.append('lock')
            if self.on_lock:self.on_lock()
            yield self.available
        def inspect(*args,**kwargs):
            self.events.append('full-check');self.assertTrue(kwargs['full'])
            if self.check_error:raise self.check_error
            kwargs['health']['last']=time.monotonic()
            return {'fullInspection':True}
        def deliver(*args):self.events.append('deliver');return True
        for name,value in [('DATA',self.directory),('deployment_held',lambda:False),
                           ('bridge_call',bridge),('ui_session',ui_session),
                           ('inspected_view',inspect),('deliver',deliver)]:
            changed=patch.object(driver,name,value);changed.start();self.addCleanup(changed.stop)

    def write_manual(self,session,ended,active=False):
        self.path.write_text(json.dumps({'active':active,'sessionId':session,'endedAt':ended}))

    def cycle(self):return driver.send_cycle(None,{},self.health)

    def test_queued_reply_gets_full_check_before_claim_or_any_delivery_actions(self):
        self.assertEqual(self.cycle(),0)
        self.assertEqual(self.events,['status','lock','full-check','next-delivery','deliver'])
        self.assertEqual(self.health['manualRevision'],'new:100')

    def test_short_takeover_between_status_and_lock_is_detected_from_disk(self):
        self.status['manualControl']['revision']='old:99';self.write_manual('old',99)
        self.on_lock=lambda:self.write_manual('brief-takeover',101)
        self.cycle()
        self.assertEqual(self.events,['status','lock','full-check','next-delivery','deliver'])
        self.assertEqual(self.health['manualRevision'],'brief-takeover:101')

    def test_security_notice_stops_before_claim_and_preserves_existing_pause_path(self):
        self.check_error=driver.DesktopSecurityError('verification required')
        with self.assertRaises(driver.DesktopSecurityError):self.cycle()
        self.assertEqual(self.events,['status','lock','full-check'])
        self.assertEqual(self.health['manualRevision'],'old:99')

    def test_failed_check_is_repeated_before_the_next_delivery(self):
        self.check_error=RuntimeError('OCR unavailable')
        with self.assertRaisesRegex(RuntimeError,'OCR unavailable'):self.cycle()
        self.assertNotIn('next-delivery',self.events);self.assertEqual(self.health['last'],0)
        self.check_error=None;self.events.clear();self.cycle()
        self.assertEqual(self.events,['status','lock','full-check','next-delivery','deliver'])
        self.assertEqual(self.health['manualRevision'],'new:100')

    def test_completed_revision_does_not_repeat_full_check_or_add_bridge_rpc(self):
        self.health['manualRevision']='new:100';self.cycle()
        self.assertEqual(self.events,['status','lock','next-delivery','deliver'])

    def test_durable_active_hold_overrides_stale_unpaused_status(self):
        self.on_lock=lambda:self.write_manual('interrupted-takeover',102,active=True)
        self.assertEqual(self.cycle(),.5)
        self.assertEqual(self.events,['status','lock'])

    def test_invalid_manual_state_never_allows_queued_delivery(self):
        self.path.write_text('{"active":false}')
        with self.assertRaisesRegex(RuntimeError,'takeover state is invalid'):self.cycle()
        self.assertEqual(self.events,['status','lock'])

    def test_small_window_is_restored_locally_then_fully_checked_before_claiming(self):
        self.check_error=driver.DesktopLayoutError('too small')
        def control(action,args):
            self.assertEqual((action,args),('fit_window',{}))
            self.events.append('restore-size');self.check_error=None
        with patch.object(driver,'control',side_effect=control),patch.object(driver,'model_view') as model:
            self.assertEqual(self.cycle(),0)
            model.assert_not_called()
        self.assertEqual(self.events,['status','lock','full-check','restore-size','full-check','next-delivery','deliver'])

    def test_security_notice_never_resizes_or_claims_a_reply(self):
        self.check_error=driver.DesktopSecurityError('verification required')
        with patch.object(driver,'control') as control:
            with self.assertRaises(driver.DesktopSecurityError):self.cycle()
            control.assert_not_called()

    def test_minimized_window_is_restored_without_a_model_and_checked_before_claim(self):
        self.check_error=driver.DesktopWindowMinimizedError('minimized')
        def control(action,args):
            self.assertEqual((action,args),('restore_window',{}))
            self.events.append('restore-window');self.check_error=None
        with patch.object(driver,'control',side_effect=control),patch.object(driver,'model_view') as model:
            self.assertEqual(self.cycle(),0);model.assert_not_called()
        self.assertEqual(self.events,['status','lock','full-check','restore-window','full-check','next-delivery','deliver'])

    def test_minimized_recovery_is_bounded_and_a_login_notice_stops_before_claim(self):
        for remains_minimized in (True,False):
            self.events.clear();self.health['manualRevision']='old:99'
            self.check_error=driver.DesktopWindowMinimizedError('minimized')
            def control(action,args):
                if not remains_minimized:self.check_error=driver.DesktopSecurityError('login required','logout')
            with patch.object(driver,'control',side_effect=control) as changed,patch.object(driver,'model_view') as model:
                expected=driver.DesktopWindowMinimizedError if remains_minimized else driver.DesktopSecurityError
                with self.assertRaises(expected):self.cycle()
                changed.assert_called_once_with('restore_window',{});model.assert_not_called()
            self.assertNotIn('next-delivery',self.events)

    def test_missing_window_does_not_restore_or_claim(self):
        self.check_error=driver.DesktopWindowUnavailableError('missing')
        with patch.object(driver,'control') as control:
            with self.assertRaises(driver.DesktopWindowUnavailableError):self.cycle()
            control.assert_not_called()
        self.assertNotIn('next-delivery',self.events)

    def test_layout_restoration_is_bounded_and_does_not_claim_if_still_small(self):
        self.check_error=driver.DesktopLayoutError('still too small')
        with patch.object(driver,'control') as control:
            with self.assertRaises(driver.DesktopLayoutError):self.cycle()
            control.assert_called_once_with('fit_window',{})
        self.assertNotIn('next-delivery',self.events)


if __name__=='__main__':unittest.main()
