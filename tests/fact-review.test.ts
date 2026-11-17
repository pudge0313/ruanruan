import test from 'node:test';
import assert from 'node:assert/strict';
import { factualDecision } from '../src/fact-review.js';

test('missing records, ordinary memory mistakes and style objections cannot cause a rewrite',()=>{
  for(const [text,issue] of [
    ['朋友啊，怎么突然问这个？','朋友关系未确认'],
    ['我记得是上周吧','没有找到这段记录'],
    ['我就不想搭理他','这份情绪不合理'],
    ['行呗，自己人','亲密度不够，不应该这样叫'],
  ]){
    const verdict=factualDecision({verdict:'revise' as const,issues:[issue]},text,{background:'21岁，住杭州'});
    assert.equal(verdict.verdict,'pass');assert.deepEqual(verdict.issues,[]);
  }
});

test('a factual conflict must cite actual candidate text and a present source',()=>{
  const basis={background:'月薪6000元'},candidate='朋友啊，我月薪8000元。';
  for(const conflict of [
    {quote:'月薪8000元',source:'/missing',fact:'月薪6000元'},
    {quote:'月薪8000元',source:'/background',fact:'只有同事才叫朋友'},
    {quote:'我月薪9000元',source:'/background',fact:'月薪6000元'},
  ])assert.equal(factualDecision({verdict:'revise' as const,issues:['退稿'],conflicts:[conflict]},candidate,basis).verdict,'pass');
  const valid=factualDecision({verdict:'revise' as const,issues:['工资说错了','朋友关系未证实'],
    conflicts:[{quote:'月薪8000元',source:'/background',fact:'月薪6000元'}]},candidate,basis);
  assert.equal(valid.verdict,'revise');assert.equal(valid.issues.length,1);assert.match(valid.issues[0],/6000/);
  assert.doesNotMatch(valid.issues.join(''),/朋友关系/);
});

test('actual action phases, numeric values and provided images are factual sources',()=>{
  const basis={mediaAction:{phase:'confirmed_for_background'},life:{salaryDay:15},images:['current-image.png']};
  for(const [quote,source,fact] of [
    ['已经发你了','/mediaAction/phase','confirmed_for_background'],
    ['20号发薪','/life/salaryDay','15'],
    ['图上是BLUE 27','/images/0','BLUE 72'],
  ])assert.equal(factualDecision({verdict:'revise' as const,issues:['事实矛盾'],conflicts:[{quote,source,fact}]},quote,basis).verdict,'revise');
  assert.equal(factualDecision({verdict:'revise' as const,issues:['看了另一张图'],
    conflicts:[{quote:'BLUE 27',source:'/images/1',fact:'BLUE 72'}]},'BLUE 27',basis).verdict,'pass');
});

test('role boundary is independent of truth and cannot be an arbitrary tone rejection',()=>{
  const candidate='我是呀，他写的架构，正在盲测呢。';
  const checked=factualDecision({verdict:'revise' as const,issues:['too technical'],roleConflicts:[{quote:'他写的架构，正在盲测呢。',kind:'backstage_narration'}]},candidate,{});
  assert.equal(checked.verdict,'revise');assert.equal(checked.issues.length,1);assert.match(checked.issues[0],/不补写身份解释/);
  for(const issue of [{quote:'不在原稿',kind:'backstage_narration'},{quote:'我是呀',kind:'too_familiar'},{quote:'',kind:'internal_protocol'}])
    assert.equal(factualDecision({verdict:'revise' as const,issues:['改语气'],roleConflicts:[issue]},candidate,{}).verdict,'pass');
  assert.equal(factualDecision({verdict:'pass' as const,issues:[],roleConflicts:[]},'是呀，我是AI。',{}).verdict,'pass');
});
