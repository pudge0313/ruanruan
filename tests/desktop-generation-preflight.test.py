"""Offline preflight scheduling; model, desktop and all persistent data are fake."""
import importlib.util
import json
from contextlib import nullcontext
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'desktop'))
spec=importlib.util.spec_from_file_location('generation_preflight_driver',Path(__file__).resolve().parents[1]/'desktop/database_operator.py')
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)


class PreflightTests(unittest.TestCase):
    def setUp(self):
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        self.data=Path(folder.name);self.app=self.data/'app';self.hints=self.app/'ui-preflight';self.hints.mkdir(parents=True)
        self.config=self.data/'bridge.json';self.config.write_text(json.dumps({'accountId':'fixture'}))
        for name,value in [('DATA',self.data),('BRIDGE_CONFIG',self.config)]:
            context=patch.object(driver,name,value);context.start();self.addCleanup(context.stop)
        self.enterContext(patch.object(driver.time,'time',return_value=1000))
        self.enterContext(patch.object(driver.time,'monotonic',return_value=100))
        self.enterContext(patch.object(driver,'deployment_held',return_value=False))
        self.enterContext(patch.object(driver,'ui_session',side_effect=lambda **_:nullcontext(True)))
        self.bridge=self.enterContext(patch.object(driver,'bridge_call',return_value={'outgoing':[]}))
        self.view=self.enterContext(patch.object(driver,'view',return_value={'fullInspection':True,'capturedAt':99,'timing':{'fullOcrMs':7000}}))
        self.enterContext(patch.object(driver,'window_geometry',return_value={'WIDTH':880,'HEIGHT':640}))
        self.health={'last':0,'lastWindowCheck':100,'failures':0}

    def hint(self,*,state='running',**changes):
        identifier=str(uuid4());folder=self.app/'jobs'/identifier;folder.mkdir(parents=True)
        (folder/'status.json').write_text(json.dumps({'state':state}))
        value={'schemaVersion':1,'jobId':identifier,'accountId':'fixture','requestedAt':999000,'expiresAt':1019000,**changes}
        path=self.hints/(identifier+'.json');path.write_text(json.dumps(value));return path

    def test_active_generations_share_one_local_inspection_and_are_consumed(self):
        self.hint();self.hint()
        with patch.object(driver,'control') as control,patch.object(driver,'model_view') as model:
            self.assertEqual(driver.send_cycle(None,{},self.health),.2)
            driver.send_cycle(None,{},self.health)
        self.view.assert_called_once_with(None,{},full=True);control.assert_not_called();model.assert_not_called()
        self.assertEqual(self.health['last'],99);self.assertFalse(list(self.hints.iterdir()))

    def test_recent_inspection_is_reused_and_aging_inspection_is_prepared_once(self):
        path=self.hint();self.health['last']=95
        driver.send_cycle(None,{},self.health);self.view.assert_not_called();self.assertTrue(path.exists())
        with patch.object(driver.time,'time',return_value=1010),patch.object(driver.time,'monotonic',return_value=110):
            driver.send_cycle(None,{},self.health)
        self.view.assert_called_once();self.assertFalse(path.exists())
        driver.send_cycle(None,{},self.health);self.view.assert_called_once()

    def test_inspection_still_valid_at_generation_start_is_refreshed_before_expiry(self):
        path=self.hint();self.health['last']=80
        driver.send_cycle(None,{},self.health)
        self.view.assert_called_once();self.assertFalse(path.exists())

    def test_pending_hint_is_discarded_when_finished_cancelled_or_expired(self):
        for reason in ['finished','cancelled','expired']:
            with self.subTest(reason=reason):
                path=self.hint();self.health['last']=95
                driver.send_cycle(None,{},self.health);self.assertTrue(path.exists())
                folder=self.app/'jobs'/path.stem
                if reason=='finished':(folder/'status.json').write_text(json.dumps({'state':'completed'}))
                if reason=='cancelled':(folder/'stop').touch()
                with patch.object(driver.time,'time',return_value=1020 if reason=='expired' else 1010),patch.object(driver.time,'monotonic',return_value=120):
                    driver.send_cycle(None,{},self.health)
                self.assertFalse(path.exists());self.view.assert_not_called()

    def test_expired_finished_foreign_and_invalid_hints_never_start_ocr(self):
        self.hint(expiresAt=999999);self.hint(state='completed');self.hint(state='failed');self.hint(accountId='other')
        self.hint(requestedAt=1000001);self.hint(requestedAt=900000,expiresAt=1001000)
        (self.hints/(str(uuid4())+'.json')).write_text('[]')
        (self.hints/(str(uuid4())+'.json')).write_text('invalid')
        driver.send_cycle(None,{},self.health);self.view.assert_not_called()
        self.assertFalse(list(self.hints.iterdir()))

    def test_manual_control_pause_and_deployment_hold_leave_inspection_pending(self):
        path=self.hint()
        for status in [{'outgoing':[],'receivePaused':True},{'outgoing':[],'sendPaused':True}]:
            self.bridge.return_value=status
            driver.send_cycle(None,{},self.health);self.assertTrue(path.exists())
        self.bridge.return_value={'outgoing':[]}
        manual=self.data/'manual-control.json';manual.write_text(json.dumps({'active':True,'sessionId':'viewer'}))
        driver.send_cycle(None,{},self.health);self.assertTrue(path.exists());manual.unlink()
        with patch.object(driver,'deployment_held',return_value=True):driver.send_cycle(None,{},self.health)
        self.assertTrue(path.exists());self.view.assert_not_called()
        with patch.object(driver,'ui_session',return_value=nullcontext(False)):driver.send_cycle(None,{},self.health)
        self.assertTrue(path.exists());self.view.assert_not_called()

    def test_deliverable_reply_has_priority_over_optional_inspection(self):
        path=self.hint();self.bridge.side_effect=[{'outgoing':[{'status':'queued','count':1}]},{'delivery':{'id':'sent'}}]
        with patch.object(driver,'deliver',return_value=True) as deliver:
            self.assertEqual(driver.send_cycle(None,{},self.health),0);deliver.assert_called_once()
        self.assertTrue(path.exists());self.view.assert_not_called()

    def test_security_and_broken_rpc_propagate_but_ordinary_optional_failures_do_not_call_models(self):
        for error in [driver.DesktopSecurityError('verification'),driver.ReaderConnectionError('broken'),RuntimeError('temporary'),driver.DesktopLayoutError('small')]:
            with self.subTest(error=type(error).__name__):
                self.hint();self.health['last']=0;self.view.side_effect=error
                with patch.object(driver,'model_view') as model,patch.object(driver,'control') as control:
                    if isinstance(error,(driver.DesktopSecurityError,driver.ReaderConnectionError)):
                        with self.assertRaises(type(error)):driver.send_cycle(None,{},self.health)
                    else:driver.send_cycle(None,{},self.health)
                model.assert_not_called();control.assert_not_called();self.assertEqual(self.health['last'],0)


if __name__=='__main__':unittest.main()
