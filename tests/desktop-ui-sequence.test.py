"""Exercise the actual batched X11 script with a synthetic desktop only."""
import ast
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
import wechat_gui as gui


class SequenceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(); self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.delivery = {'kind': 'text', 'text': '你好', 'uiLabel': '群',
                         'mention': {'name': '小J'}, 'leaseUntil': 10000}
        for name, value in [('DATA', root), ('EXCHANGE', root / 'exchange'),
                            ('BRIDGE_CONFIG', root / 'bridge.json'), ('OPERATOR_MODE', False)]:
            context = patch.object(gui, name, value); context.start(); self.addCleanup(context.stop)
        context = patch.object(gui, 'bridge_call', return_value={'delivery': self.delivery})
        self.bridge = context.start(); self.addCleanup(context.stop)

    def test_idle_resize_is_native_window_only_authorized_and_never_sends(self):
        gui.BRIDGE_CONFIG.write_text('{}')
        with patch.object(gui,'run',side_effect=[b'123\n',b'1280 720\n',b'',b'']) as run:
            self.assertEqual(gui.control('fit_window',{}),{'restored':True})
            self.bridge.assert_called_once_with('ui-access',{'leaseId':None})
            commands=[c.args[0] for c in run.call_args_list]
            self.assertEqual(commands[0][-3:],['sh','-c',gui.NATIVE_WECHAT_WINDOWS])
            self.assertEqual(commands[2][-5:],['windowsize','--sync','123','880','640'])
            self.assertEqual(commands[3][-5:],['windowmove','--sync','123','0','0'])
        for responses in ([b'123\n456\n'],[b''],[b'123\n',b'640 480\n']):
            with patch.object(gui,'run',side_effect=responses) as run:
                with self.assertRaises(RuntimeError):gui.control('fit_window',{})
                self.assertEqual(run.call_count,len(responses))
        with patch.object(gui,'run') as run:
            with self.assertRaises(RuntimeError):gui.control('fit_window',{'leaseId':'active'})
            run.assert_not_called()
        self.bridge.side_effect=RuntimeError('manual takeover')
        with patch.object(gui,'run') as run:
            with self.assertRaisesRegex(RuntimeError,'manual takeover'):gui.control('fit_window',{})
            run.assert_not_called()

    def test_validated_batch_uses_one_invocation_and_unreviewed_or_send_keys_do_not_execute(self):
        steps = [{'action': 'click', 'x': 400, 'y': 500}, {'action': 'key', 'key': 'at'},
                 {'action': 'paste_text', 'text': '小J'}, {'action': 'screenshot', 'name': 'desktop.png'}]
        with patch.object(gui, 'run', return_value=b'{"screenshotMs":12}') as run:
            self.assertEqual(gui.control('sequence', {'leaseId': 'lease', 'steps': steps}), {'screenshotMs': 12})
            run.assert_called_once()
            self.assertEqual(json.loads(run.call_args.args[1])['steps'], steps)
        for invalid in ([{'action': 'key', 'key': 'Return'}],
                        [{'action': 'paste_text', 'text': '未经审稿的新内容'}],
                        [{'action': 'screenshot', 'name': '../other.png'}],
                        [{'action': 'click', 'x': -1, 'y': 500}]):
            with self.subTest(invalid=invalid), patch.object(gui, 'run') as run:
                with self.assertRaises(ValueError): gui.control('sequence', {'leaseId': 'lease', 'steps': invalid})
                run.assert_not_called()
        with patch.object(gui, 'run') as run:
            with self.assertRaises(ValueError): gui.control('sequence', {'steps': steps})
            run.assert_not_called()

    def execute(self, steps, *, fail=False, expired=False):
        tree = ast.parse((Path(gui.__file__)).read_text())
        source = next(node.value.value for node in ast.walk(tree) if isinstance(node, ast.Assign)
                      and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
                      and "lease expired during sequence" in node.value.value)
        events = []
        class Owner:
            def __init__(self, *_, **__):
                self.alive = True
                self.stdin = types.SimpleNamespace(write=lambda value: events.append(('clipboard', value.decode())), close=lambda: None)
            def poll(self): return None if self.alive else 0
            def terminate(self): self.alive = False; events.append(('clipboard-closed',))
            def wait(self, **_): return 0
        def command(args, **_):
            events.append(tuple(args[1:]))
            if fail and args[-1] == 'ctrl+v': raise RuntimeError('paste failed')
        image = types.SimpleNamespace(save=lambda path: events.append(('screenshot', path)))
        modules = {'subprocess': types.SimpleNamespace(run=command, Popen=Owner, PIPE=-1, DEVNULL=-2),
                   'time': types.SimpleNamespace(time=lambda: 11 if expired else 0, monotonic=lambda: 0, sleep=lambda _: None),
                   'PIL': types.SimpleNamespace(ImageGrab=types.SimpleNamespace(grab=lambda **_: image))}
        request = {'steps': steps, 'leaseUntil': 10000}
        with patch.dict(sys.modules, modules), patch.object(sys, 'stdin', io.StringIO(json.dumps(request))), redirect_stdout(io.StringIO()):
            try: exec(compile(source, 'sequence-fixture', 'exec'), {})
            except RuntimeError as error: return events, str(error)
        return events, None

    def test_refreshed_picker_name_keeps_the_leased_identity_and_cannot_be_used_as_reply_text(self):
        self.delivery['mention']={'username':'alice','name':'旧昵称'}
        member={'username':'alice','name':'新昵称🌸'}
        steps=[{'action':'key','key':'at'},{'action':'paste_text','text':member['name']}]
        with patch.object(gui,'run',return_value=b'{}') as run:
            gui.control('sequence',{'leaseId':'lease','steps':steps,'mention':member})
            run.assert_called_once()
        for mention, selected in [({**member,'username':'other'},steps),(member,steps[1:])]:
            with self.subTest(mention=mention,steps=selected),patch.object(gui,'run') as run:
                with self.assertRaises(ValueError):gui.control('sequence',{'leaseId':'lease','steps':selected,'mention':mention})
                run.assert_not_called()

    def test_snapshot_order_and_abort_after_paste_failure_or_expiry(self):
        steps = [{'action': 'screenshot', 'name': 'mention-before-lease.png'},
                 {'action': 'key', 'key': 'at'}, {'action': 'paste_text', 'text': '小J'},
                 {'action': 'screenshot', 'name': 'desktop.png'}]
        events, error = self.execute(steps)
        self.assertIsNone(error)
        self.assertEqual(events[0], ('screenshot', '/exchange/mention-before-lease.png'))
        self.assertEqual(events[-1], ('screenshot', '/exchange/desktop.png'))
        events, error = self.execute(steps, fail=True)
        self.assertEqual(error, 'paste failed')
        self.assertEqual(events[-1], ('clipboard-closed',))
        self.assertNotIn(('screenshot', '/exchange/desktop.png'), events)
        events, error = self.execute(steps, expired=True)
        self.assertIn('lease expired', error)
        self.assertEqual(events, [])


if __name__ == '__main__': unittest.main()
