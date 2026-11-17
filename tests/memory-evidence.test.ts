import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedRecall, createRecallEvidence, redactedRecall, RECALL_RESULT_LIMIT } from '../src/memory-evidence.js';

test('recall budgets preserve complete sources and give generation and review the identical selection', () => {
  const material = { semantic: { status:'lexical',hits:Array.from({length:12},(_,i)=>({id:'chunk-'+i,
    text:'旧对话的完整片段。'.repeat(120),sourceIds:['in:'+i,'out:'+i],provenance:'actual_wechat_exchange'})) },
    facts:[{id:'fact-1',source:{messageId:'in:1',quote:'我喜欢蓝色'},value:'蓝色'}],messages:[] };
  const host=createRecallEvidence({accountId:'bot',peerId:'owner'});
  const shown=host.capture('旧对话',material);
  assert.ok(JSON.stringify(shown).length<=RECALL_RESULT_LIMIT);
  assert.ok(shown.semantic.hits.length>0&&shown.semantic.hits.length<material.semantic.hits.length);
  for(const row of shown.semantic.hits)assert.deepEqual(row,material.semantic.hits.find(old=>old.id===row.id));
  assert.deepEqual(shown.facts,material.facts);
  assert.deepEqual(host.records[0].result,shown);
  assert.equal(material.semantic.hits.length,12,'budgeting does not mutate the retrieval store');
});

test('whole-turn evidence stays bounded, repeated results are shared and scopes remain separate', () => {
  const a=createRecallEvidence({accountId:'bot',peerId:'alice'}),b=createRecallEvidence({accountId:'bot',peerId:'bob'});
  const first={messages:[{id:'in:1',text:'只属于甲的往事'}]};
  a.capture('往事',first);a.capture('再查往事',first);
  assert.equal(a.records.length,1);assert.deepEqual(b.records,[]);
  for(let i=0;i<20;i++)a.capture('旧事'+i,{messages:[{id:'in:'+i,text:String(i)+'完整旧话'.repeat(1500)}]});
  assert.ok(JSON.stringify(a.records).length<=18000);
  assert.doesNotMatch(JSON.stringify(b.records),/甲的往事/);
  a.clear();assert.deepEqual(a.records,[]);
  assert.equal((boundedRecall({messages:[{id:'long',text:'原话'.repeat(10000)}]}) as any).truncated,true);
});

test('live forgetting redacts old quotes and descriptive metadata without erasing new statements or source IDs',()=>{
  const cutoff=Date.parse('2026-11-09T00:00:00Z'),forgotten=[{id:'address',text:'住在秘密街道37号',at:new Date(cutoff).toISOString()}];
  const evidence={scope:{accountId:'bot',peerId:'owner'},messages:[
    {id:'in:old',at:cutoff-1000,text:'住在秘密街道37号，喜欢蓝色',payload:{attribute:'秘密街道37号'}},
    {id:'in:new',at:cutoff+1000,text:'住在秘密街道37号'}]};
  const result=redactedRecall(evidence,forgotten);
  assert.doesNotMatch(JSON.stringify(result.messages[0]),/秘密街道37号/);
  assert.match(result.messages[0].text,/喜欢蓝色/);assert.equal(result.messages[0].id,'in:old');
  assert.equal(result.messages[1].text,evidence.messages[1].text);
  assert.deepEqual(result.scope,evidence.scope);assert.match(evidence.messages[0].text,/秘密街道37号/);
});
