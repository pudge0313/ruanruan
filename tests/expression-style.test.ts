import test from 'node:test';
import assert from 'node:assert/strict';
import { hasUnicodeEmoji, expressionHints } from '../src/wechat/expression.js';

test('character format detects pictographs, joined emoji, flags, modifiers and keycaps', () => {
  for (const value of ['哈哈😂', '🤣', '❤️', '❤', '👩‍💻', '👨‍👩‍👧‍👦', '🇨🇳', '🏽', '1️⃣', '#️⃣', '☀', '©️', '™️'])
    assert.equal(hasUnicodeEmoji(value), true, value);
});

test('native WeChat expressions, assets, ordinary numbers and text symbols stay allowed', () => {
  for (const value of ['[捂脸]', '哈哈[偷笑][旺柴]', '[[ASSET:fixture-123]]', '2026年11月9日 10:30，余额25.50元',
    '1+2=3 #标题 *文字*', '20℃ ×2 ©2026 ™ ®', '你好。']) assert.equal(hasUnicodeEmoji(value), false, value);
  assert.equal(expressionHints('[捂脸]')[0]?.name, '捂脸');
});
