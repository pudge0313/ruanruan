"""Local window recovery: synthetic X11 metadata, no live desktop or model."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'desktop'))
import wechat_gui as gui
spec=importlib.util.spec_from_file_location('window_recovery_driver',ROOT/'desktop/database_operator.py')
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)


class WindowStateTests(unittest.TestCase):
    def test_empty_command_error_is_descriptive_and_preserves_the_exit_code(self):
        result=types.SimpleNamespace(returncode=1,stderr=b'',stdout=b'')
        with patch.object(gui.subprocess,'run',return_value=result):
            with self.assertRaises(gui.DesktopCommandError) as raised:gui.run(['fixture'])
        self.assertEqual(raised.exception.returncode,1);self.assertTrue(str(raised.exception))

    def test_actual_discovery_scripts_distinguish_iconic_native_window_from_webview_or_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            folder=Path(directory);metadata=folder/'windows.json'
            (folder/'xdotool').write_text('''#!/usr/bin/python3
import json,os,re,sys
rows=json.load(open(os.environ['RR_WINDOW_FIXTURE']))
pattern=sys.argv[sys.argv.index('--name')+1]
ids=[key for key,value in rows.items() if re.search(pattern,value.get('title','微信')) and ('--onlyvisible' not in sys.argv or value['state']=='Normal')]
print('\\n'.join(ids))
sys.exit(0 if ids else 1)
''')
            (folder/'xprop').write_text('''#!/usr/bin/python3
import json,os,sys
row=json.load(open(os.environ['RR_WINDOW_FIXTURE']))[sys.argv[2]]
if sys.argv[3]=='WM_CLASS':print('WM_CLASS(STRING) = '+', '.join(json.dumps(value) for value in row['class']))
else:print('WM_STATE(WM_STATE):\\n\\twindow state: '+row['state'])
''')
            for name in ('xdotool','xprop'):(folder/name).chmod(0o700)
            env={**os.environ,'PATH':str(folder),'RR_WINDOW_FIXTURE':str(metadata)}
            def execute(command):
                if command[-3:-1]==['getwindowgeometry','--shell']:
                    return b'X=0\nY=0\nWIDTH=880\nHEIGHT=640\n'
                result=subprocess.run(['/bin/sh','-c',command[-1]],env=env,capture_output=True)
                if result.returncode:raise gui.DesktopCommandError(result.returncode,result.stderr.decode())
                return result.stdout
            native=lambda state:{'class':['wechat','wechat'],'state':state}
            web={'class':['com.tencent.wechatappex','WeChatAppEx'],'state':'Normal'}
            for rows,expected in [
                ({'11':native('Normal')},None),
                ({'11':{**native('Normal'),'title':'Weixin'}},None),
                ({'11':{**native('Normal'),'title':'WeChat'}},None),
                ({'11':{**native('Iconic'),'title':'Weixin'}},driver.DesktopWindowMinimizedError),
                ({'11':{**native('Normal'),'title':'Weixin search'}},driver.DesktopWindowUnavailableError),
                ({'11':native('Iconic')},driver.DesktopWindowMinimizedError),
                ({'11':native('Iconic'),'12':web},driver.DesktopWindowMinimizedError),
                ({'11':native('Iconic'),'12':native('Iconic')},driver.DesktopWindowUnavailableError),
                ({'11':native('Withdrawn')},driver.DesktopWindowUnavailableError),
                ({'12':web},driver.DesktopWindowUnavailableError),
                ({},driver.DesktopWindowUnavailableError),
            ]:
                metadata.write_text(json.dumps(rows))
                with self.subTest(rows=rows),patch.object(driver,'run',side_effect=execute),patch.object(driver,'model_view') as model:
                    if expected:
                        with self.assertRaises(expected):driver.window_geometry()
                    else:self.assertEqual(driver.window_geometry()['WIDTH'],880)
                    model.assert_not_called()

    def test_restore_is_authorized_targets_only_one_native_iconic_window_and_never_sends(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);config=root/'bridge.json';config.write_text('{}')
            with patch.object(gui,'DATA',root),patch.object(gui,'EXCHANGE',root/'exchange'),\
                 patch.object(gui,'BRIDGE_CONFIG',config),patch.object(gui,'OPERATOR_MODE',False),\
                 patch.object(gui,'bridge_call') as bridge,patch.object(gui,'run') as execute,\
                 patch.object(gui,'native_window_states',side_effect=[[('11','Iconic')],[('11','Normal')]]):
                self.assertEqual(gui.control('restore_window',{'leaseId':'lease'}),{'restored':True})
                bridge.assert_called_once_with('ui-access',{'leaseId':'lease'})
                self.assertEqual([call.args[0][-4:] for call in execute.call_args_list],
                    [['xdotool','windowmap','--sync','11'],['xdotool','windowactivate','--sync','11']])
            for states in ([],[('11','Iconic'),('12','Normal')],[('11','Unknown')]):
                with patch.object(gui,'DATA',root),patch.object(gui,'BRIDGE_CONFIG',config),\
                     patch.object(gui,'bridge_call'),patch.object(gui,'native_window_states',return_value=states),patch.object(gui,'run') as execute:
                    with self.assertRaises(RuntimeError):gui.control('restore_window',{})
                    execute.assert_not_called()
            with patch.object(gui,'DATA',root),patch.object(gui,'BRIDGE_CONFIG',config),\
                 patch.object(gui,'bridge_call',side_effect=RuntimeError('manual takeover')),\
                 patch.object(gui,'native_window_states') as states,patch.object(gui,'run') as execute:
                with self.assertRaisesRegex(RuntimeError,'manual takeover'):gui.control('restore_window',{})
                states.assert_not_called();execute.assert_not_called()

    def test_known_unavailable_window_bypasses_visual_model_fallback(self):
        with patch.object(driver,'view',side_effect=driver.DesktopWindowUnavailableError('missing')),\
             patch.object(driver,'model_view') as model:
            with self.assertRaises(driver.DesktopWindowUnavailableError):driver.inspected_view(None,{})
            model.assert_not_called()


class DeliveryRecoveryTests(unittest.TestCase):
    def run_delivery(self,after_click=False):
        screen={'ownerVisible':True,'geometry':{'X':0,'Y':0,'WIDTH':880,'HEIGHT':640},'sendButtons':[(820,610)]}
        delivery={'id':'d','leaseId':'lease','kind':'text','text':'已审查正文'};events=[]
        class Reader:
            def call(self,method,*_):
                if method=='prepare':return {'verification':{}}
                if method=='green':return {'enabled':True}
                raise AssertionError(method)
        def control(action,args):
            events.append(action)
            if action=='append_composer':
                self.assertEqual(args['focus'],[340,525])
                return {'text':delivery['text']}
            return {}
        owner=[screen] if after_click else [driver.DesktopWindowMinimizedError('minimized'),screen]
        with patch.object(driver,'ensure_owner',side_effect=owner),patch.object(driver,'inspected_view',return_value=screen) as inspect,\
             patch.object(driver,'compose_is_empty',return_value=True),patch.object(driver,'control',side_effect=control),\
             patch.object(driver,'record_prepared'),patch.object(driver,'record_attempted'),patch.object(driver,'record_done'),\
             patch.object(driver,'bridge_call',return_value={}) as bridge,patch.object(driver,'review_failure',return_value=None) as recovery,\
             patch.object(driver,'confirm_delivery',side_effect=driver.DesktopWindowMinimizedError('minimized')) if after_click else patch.object(driver,'confirm_delivery',return_value={}):
            if after_click:
                with self.assertRaises(driver.UncertainDelivery):driver._deliver(Reader(),{'uiLabel':'fixture'},delivery)
                self.assertNotIn('restore_window',events)
                receipt=[call.args[1] for call in bridge.call_args_list if call.args[0]=='receipt']
                self.assertEqual(receipt[0]['status'],'uncertain')
            else:
                self.assertTrue(driver._deliver(Reader(),{'uiLabel':'fixture'},delivery));recovery.assert_not_called()
                self.assertEqual(events[0],'restore_window');self.assertTrue(inspect.call_args_list[0].kwargs['full'])
            self.assertEqual(events.count('append_composer'),1)
            self.assertEqual(events.count('click'),1,'only the Send click is a separate GUI command')

    def test_before_send_restore_keeps_the_same_reviewed_text_and_sends_once(self):self.run_delivery()
    def test_after_click_only_uncertain_receipt_is_recorded_without_another_send(self):self.run_delivery(after_click=True)


if __name__=='__main__':unittest.main()
