#!/usr/bin/env python3
"""Read existing heartbeat data and maintain one human-readable Markdown file."""
import argparse
from contextlib import closing
import datetime as dt
import hashlib
import html
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import time

DATA = Path(os.environ.get('WCB_DATA_DIR', Path.home()/'.wechat-codex-desktop/app')).expanduser().resolve()
OUTPUT = Path(os.environ.get('RUANRUAN_HEARTBEAT_OUTPUT', str(DATA/'exports/heartbeat.md')))
ZONE = dt.timezone(dt.timedelta(hours=8))
STATUS = {'started': '进行中', 'committed': '已采纳', 'discarded': '未采纳'}
PHASE = {'asleep': '睡眠', 'morning': '早晨', 'work': '工作', 'lunch': '午间',
         'leisure': '休闲', 'dinner': '晚饭', 'evening': '晚间',
         'awake': '当前有活动或互动', 'unconfirmed': '按当天安排，具体活动未单独确认'}
PLACE = {'home': '住处', 'shop': '门店', 'outside': '外出', 'unspecified': '未指定'}
ACTION = {'rest': '休息', 'music': '听歌', 'meal': '吃饭', 'shop_observation': '门店观察', 'shopping': '挑选购买',
          'outing': '外出', 'walk': '散步', 'budget': '整理开店小账', 'shop_moment': '店内小事', 'shop_break': '上班空当',
          'home_moment': '合租日常', 'curiosity': '琢磨感兴趣的问题', 'commute_moment': '路上见闻'}
DECISION = {'started': '开始小行动', 'continued': '继续原安排', 'deferred': '暂时放下'}
PARAMETERS = [('心情', 'mood.value'), ('体力', 'energy'), ('余额（元）', 'finance.cash'),
              ('开店储蓄（元）', 'finance.savings'), ('可支配（元）', 'finance.spendable'),
              ('预留开支（元）', 'finance.reserved'), ('储蓄目标（元）', 'finance.savingsGoal'),
              ('管理员好感度', 'administratorAffection')]


def stamp(value):
    return dt.datetime.fromtimestamp(value / 1000, ZONE).strftime('%Y-%m-%d %H:%M:%S') if value else '暂无'


def text(value):
    return str(value or '').replace('\r', ' ').replace('\n', ' ').strip()


def read_snapshot():
    path = DATA / 'character-life/life.sqlite3'
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        state = {row['key']: json.loads(row['value']) for row in db.execute('SELECT key,value FROM state')}
        attempts = [dict(row) for row in db.execute('SELECT id,day,at,status,usage FROM attempts ORDER BY at DESC')]
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dream_attempts'").fetchone():
            attempts += [{**dict(row),'kind':'dream'} for row in db.execute('SELECT id,day,at,status,usage FROM dream_attempts ORDER BY at DESC')]
            attempts.sort(key=lambda row:row['at'],reverse=True)
        events = [dict(row) for row in db.execute('SELECT id,at,meaningful,value FROM events ORDER BY at DESC')]
        db.rollback()
    try:
        config = json.loads((DATA / 'providers/heartbeat.json').read_text())
    except FileNotFoundError:
        config = {'backend': 'codex', 'codexModel': 'gpt-6-luna'}
    heartbeats = []
    log = DATA / 'character-life/heartbeat-log.sqlite3'
    if log.exists():
        with closing(sqlite3.connect(log.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
            heartbeats = [json.loads(row[0]) for row in db.execute('SELECT value FROM heartbeats ORDER BY at DESC,rowid DESC')]
    ledger = []
    metrics_path = DATA / 'character-life/metrics.sqlite3'
    if metrics_path.exists():
        with closing(sqlite3.connect(metrics_path.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
            db.row_factory = sqlite3.Row
            ledger = [dict(row) for row in db.execute('SELECT at,category,amount,reason FROM ledger ORDER BY at')]
    proactive = []
    proactive_path = DATA / 'proactive.sqlite3'
    if proactive_path.exists():
        with closing(sqlite3.connect(proactive_path.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
            proactive = [json.loads(row[0]) for row in db.execute('SELECT payload FROM attempts ORDER BY at DESC')]
    return {'state': state, 'attempts': attempts, 'events': events, 'runtime': config,
            'heartbeats': heartbeats, 'ledger': ledger, 'proactive': proactive}


def read_results(ids):
    results = {}
    for path in (DATA / 'jobs').glob('*/job.json'):
        job = json.loads(path.read_text())
        if job.get('kind') != 'life' or job.get('life', {}).get('id') not in ids:
            continue
        batch_id = job['life']['id']
        status_path = path.parent / 'status.json'
        if not status_path.exists():
            continue
        result = json.loads(status_path.read_text()).get('result') or {}
        raw = result.get('replyText', '').strip()
        if raw.startswith('```'):
            raw = '\n'.join(raw.splitlines()[1:-1])
        try:
            delta = json.loads(raw)
            if not isinstance(delta, dict):
                delta = {}
        except ValueError:
            delta = {}
        results[batch_id] = {'delta': delta, 'model': (job.get('options') or {}).get('model'),
                             'reasoningEffort': (job.get('options') or {}).get('reasoningEffort'),
                             'metrics': job.get('life', {}).get('metrics')}
    return results


def cell(parts):
    return '；'.join(html.escape(text(part), quote=False).replace('|', '&#124;') for part in parts if part is not None and text(part))


def number(data, path):
    for key in path.split('.'):
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    return data if type(data) in (int, float) and math.isfinite(data) else None


def short_reason(value):
    value = text(value).split('；', 1)[0].rstrip('。')
    return value if len(value) <= 20 else value[:19] + '…'


def parameter_reason(path, after, baseline, change, ledger):
    if change is None:
        return '无对比记录'
    if change == 0:
        return '无变化'
    start, end = number(baseline, 'at'), number(after, 'at')
    rows = [row for row in ledger if start is not None and end is not None and start < row['at'] <= end]
    if path in ('finance.cash', 'finance.savings'):
        cash = path == 'finance.cash'
        relevant = [row for row in rows if row['amount'] and (cash or row['category'] == 'saving')]
        amount = sum(row['amount'] * (1 if cash else -1) for row in relevant)
        if relevant and abs(amount - change) < .011:
            names = {'food': '餐饮结算', 'transport': '通勤支出', 'salary': '工资到账',
                     'rent': '房租结算', 'utilities': '水电结算', 'saving': '转入开店储蓄'}
            reasons = list(dict.fromkeys(names.get(row['category'], short_reason(row['reason'])) for row in relevant))
            return short_reason('、'.join(reasons))
    if path == 'finance.spendable':
        values = [number(data, key) for data in (baseline, after)
                  for key in ('finance.cash', 'finance.reserved', 'finance.spendable')]
        if all(value is not None for value in values):
            old_cash, old_reserved, old_value, cash, reserved, value = values
            if abs(max(0, old_cash - old_reserved) - old_value) < .011 and abs(max(0, cash - reserved) - value) < .011:
                return '、'.join(label for label, changed in [('余额变化', cash != old_cash),
                                                            ('预留开支调整', reserved != old_reserved)] if changed)
    if path == 'finance.reserved':
        return '预留开支重算'
    if path == 'finance.savingsGoal':
        return '储蓄目标调整'
    # A mood reason describes the current background and can survive many
    # heartbeats. It isn't evidence of this interval's change. Energy and
    # affection likewise lack a saved breakdown; never invent sleep or chats.
    return '未单独记录'


def parameter_rows(entry=None, historical=None, ledger=()):
    entry = entry or {}
    after = entry.get('after') or historical or {}
    baseline = (entry.get('previous') or {}).get('after') or entry.get('before') or {}
    values, changes, reasons = [], [], []
    for _, path in PARAMETERS:
        value, prior = number(after, path), number(baseline, path)
        if value is None:
            values.append('未记录'); changes.append(''); reasons.append('')
        else:
            change = round(value - prior, 2) if prior is not None else None
            values.append(f'{value:,.2f}')
            changes.append(f'{change if change else 0:+.2f}' if change is not None else '未记录')
            reasons.append(parameter_reason(path, after, baseline, change, ledger))
    return [('数值', values), ('增减', changes), ('原因', reasons)]


def parameter_note(entry=None, historical=None):
    entry = entry or {}
    after = entry.get('after') or historical or {}
    parts = []
    if not after:
        parts.append('未保存参数快照')
    elif not entry:
        parts.append('历史模型输入快照')
    mood = after.get('mood') or {}
    if mood.get('kind'):
        parts.append(f'心情状态：{mood["kind"]}')
    if mood.get('reason'):
        parts.append(f'心情背景：{short_reason(mood["reason"])}')
    if entry.get('finishedAt'):
        parts.append(f'结算时间：{stamp(entry["finishedAt"])[11:]}')
    return cell(parts)


def attempt_cell(attempt, result, audit=None):
    delta = result.get('delta') or {}
    accepted = attempt['status'] == 'committed'
    parts = [f'模型心跳 · {STATUS.get(attempt["status"], attempt["status"])}']
    if 'dreamed' in delta:
        parts[0]=f'睡眠心跳 · {STATUS.get(attempt["status"], attempt["status"])}'
        parts.append('记得梦境：'+text(delta.get('summary')) if delta['dreamed'] else '这段睡眠没有记得梦境')
        if delta.get('feeling'):parts.append('梦中感受：'+text(delta['feeling']))
    if 'action' in delta:
        action = ACTION.get(delta.get('action'), delta.get('action')) or '继续原安排'
        parts.append(f'行动提议：{action}；{text(delta.get("reason"))}')
        detail = delta.get('detail') or {}
        if detail.get('activity'):
            parts.append(f'拟进行：{detail["activity"]}')
    if isinstance(delta.get('choices'), list) and accepted:
        selection = ((audit or {}).get('context') or {}).get('selection') or {}
        chosen = next((row for row in delta['choices'] if isinstance(row, dict) and row.get('id') == selection.get('id')), {})
        if selection:
            parts.append(f'意愿 {selection.get("preference")} × {selection.get("randomFactor")} = {selection.get("weightedScore")}')
        if chosen.get('id') == 'continue':
            parts.append('继续原安排')
        elif chosen.get('outcome'):
            parts.append('候选结果草案：'+text(chosen['outcome']))
            parts.append('行动完成后另记事件。')
    activity = delta.get('activity') or {}
    if isinstance(activity, dict) and activity.get('text'):
        parts.append(f'活动提议：{activity["text"]}')
    if not accepted and delta:
        parts.append('以上为尚未生效的提议。')
    elif accepted and delta.get('action'):
        parts.append('行动完成后另记事件。')
    if delta.get('event') is None and 'event' in delta:
        parts.append('本次没有新增事件。')
    if not delta:
        parts.append('当前留存数据中没有可读取的模型输出。')
    if result.get('model'):
        parts.append(f'模型：{result["model"]} / {result.get("reasoningEffort") or "未记录"}')
    if delta.get('nextInMinutes'):
        parts.append(f'下次检查建议：{delta["nextInMinutes"]} 分钟后')
    usage = json.loads(attempt['usage']) if attempt.get('usage') else {}
    if usage:
        def tokens(key):
            value = usage.get(key)
            return f'{value:,}' if value is not None else '未记录'
        parts.append(f'用量：输入 {tokens("inputTokens")}；缓存 {tokens("cachedInputTokens")}；输出 {tokens("outputTokens")} Token')
        if usage.get('elapsedMs') is not None:
            parts.append(f'耗时：{usage["elapsedMs"] / 1000:.2f} 秒')
        if usage.get('error'):
            parts.append(f'错误：{text(usage["error"])[:500]}')
    return cell(parts)


def event_cell(event):
    parts = ['梦境片段（非实际经历）' if event.get('dream') else '已完成的模拟事件' if not event.get('rebuiltAt') else '重生成的模拟经历',
             event.get('summary')]
    for field, label in [('feeling', '感受'), ('step', '下一步'), ('learning', '经验'), ('shareThought', '想聊的事')]:
        if event.get(field):
            parts.append(f'{label}：{event[field]}')
    follow_up = event.get('followUp') or {}
    if follow_up:
        parts.append(('留待下回：' if follow_up.get('status') == 'open' else '已结束的小事：') + text(follow_up.get('topic')))
        if follow_up.get('next'):
            parts.append('下回想做：' + text(follow_up['next']))
    return cell(parts)


def weather_text(weather, now=None):
    weather = weather or {}
    city = text((weather.get('location') or {}).get('city'))
    status = weather.get('status', 'unknown')
    if now and weather.get('asOf'):
        try:
            age = now.timestamp() - dt.datetime.fromisoformat(weather['asOf']).timestamp()
            if age < -300 or age > 5400:
                status = 'unknown'
            elif age > 1800:
                status = 'stale'
        except (ValueError, TypeError):
            status = 'unknown'
    prefix = f'所在地天气：{city or "地点未记录"}'
    if status == 'unknown':
        return prefix + '，暂无有效天气资料'
    current = weather.get('current') or {}
    parts = [prefix, current.get('description')]
    for key, label, unit in [('temperatureC', '气温', '℃'), ('feelsLikeC', '体感', '℃'), ('windMs', '风速', '米/秒')]:
        if current.get(key) is not None:
            parts.append(f'{label}{current[key]:g}{unit}')
    parts.append('资料时间 ' + text(weather.get('asOf'))[:16].replace('T', ' '))
    parts.append('Open-Meteo 城市级模式参考' + ('，缓存过期' if status == 'stale' else ''))
    return '，'.join(text(part) for part in parts if part)


def context_cell(entry):
    context = (entry or {}).get('context') or {}
    prior = ((entry or {}).get('previous') or {}).get('context') or {}
    activity = context.get('activity') or {}
    parts = []
    if activity.get('text'):
        label = '当前安排' if activity.get('certainty') == 'planned' else '正在进行'
        parts.append(f'{label}：{activity["text"]}')
    if context.get('waiting'):
        parts.append(context['waiting'])
    selection=context.get('selection') or {}
    if selection and selection!=prior.get('selection'):
        parts.append(f'所选倾向：{selection.get("preference")}；随机系数：{selection.get("randomFactor")}；加权结果：{selection.get("weightedScore")}')
    pending = context.get('pending') or {}
    if pending:
        parts.append(f'行动进行中：{ACTION.get(pending.get("action"), pending.get("action"))}，预计 {stamp(pending.get("endsAt"))[11:]} 完成')
    elif context.get('nextAt', 0) > (entry or {}).get('finishedAt', (entry or {}).get('at', 0)):
        parts.append(f'下次生活判断不早于 {stamp(context["nextAt"])[11:]}')
    if context.get('weather') != prior.get('weather') and context.get('weather'):
        parts.append(weather_text(context['weather']))
    if context.get('threads') != prior.get('threads'):
        for thread in context.get('threads') or []:
            parts.append(f'留待下回：{text(thread.get("topic"))}；{text(thread.get("next"))}')
    return cell(parts)


def weekly_roster(state, now):
    monday = now.date() - dt.timedelta(days=now.weekday())
    sunday = monday + dt.timedelta(days=6)
    plan = state.get('week-plan:' + monday.isoformat())
    lines = ['', '## 本周班表', '', f'{monday} 至 {sunday}（北京时间）', '']
    if not plan:
        return lines + ['本周班表尚未生成；由本周首次心跳检查补齐，不沿用上周班表。']
    days = {row['day']: row for row in plan.get('days', [])}
    lines += [f'生成时间：{stamp(plan.get("generatedAt"))}；周内班次固定。以下为安排，不代表活动已经发生。', '',
              '| 日期 | 星期 | 班次时间 |', '| --- | --- | --- |']
    for offset, weekday in enumerate('一二三四五六日'):
        day = (monday + dt.timedelta(days=offset)).isoformat()
        label = cell([days.get(day, {}).get('label')])
        lines += [f'| {day} | 星期{weekday} | {label} |']
    return lines


def render(snapshot, results, now=None):
    now = (now or dt.datetime.now(ZONE)).astimezone(ZONE)
    state = snapshot['state']
    world = state.get('world') or {}
    activity = world.get('activity') or {}
    attempts = snapshot['attempts']
    heartbeats = snapshot.get('heartbeats', [])
    audits = {row['attemptId']: row for row in heartbeats if row.get('attemptId')}
    today = now.strftime('%Y-%m-%d')
    today_rows = [a for a in attempts if a['day'] == today]
    events = {e['id']: {**json.loads(e['value']), '_meaningful': bool(e['meaningful'])} for e in snapshot['events']}
    rebuilds = {key.removeprefix('rebuild:'): value for key, value in state.items() if key.startswith('rebuild:')}
    runtime = snapshot.get('runtime', {})
    backend = runtime.get('backend', 'codex')
    model = runtime.get('apiModel', 'gpt-6.1-sol') if backend == 'api' else runtime.get('codexModel', 'gpt-6-luna')
    lines = ['# 阮阮心跳记录', '',
             f'最后同步：{now.strftime("%Y-%m-%d %H:%M:%S")}（北京时间）', '',
             '本文件自动覆盖更新，汇总心跳用量和模拟生活事件；指定日期按重生成结果展示。记录变化后约 5 秒同步；查看时重新打开或刷新文件。',
             '只读取服务器已有数据，不调用模型、不发送微信、不改变人格或记忆。生活内容属于角色模拟事件。', '',
             '## 当前运行规则', '',
             f'- 通道：{backend}；模型：{model}；思考强度：{runtime.get("reasoningEffort", "low")}。',
             '- 清醒时每 15 分钟本地检查。白天两次模型判断至少间隔 45 分钟，每天最多 24 次。睡眠每 2 小时判断有没有记得梦。',
             '- 每周一首个心跳检查生成周一至周日的班表，周内固定，不调用模型；停机错过时，在首次恢复检查补齐本周班表。',
             '- 每天 08:00 后按班表细化当天生活意向和可选兴趣，同一天不反复重抽，不额外调用模型；已发生的事实不改写。',
             '- 连续平淡时提供可选的小事线索；仍可继续原安排。具体经历与感受在动作完成后才写入，不把想法当成完成。',
             '- 无可执行行动时本地等待；已完成的小事可以留下最多三条、保留七天的生活线索，接续或放下后再更新，不强制每次生成。',
             '- 所在地天气由原心跳服务每 15 分钟更新，聊天只读共享缓存；超时标为旧资料或未知。天气参与活动选择，不固定加减心情。',
             '- 心跳由独立服务运行，不随微信聊天或 /Q 取消；生活状态已改变时，过期提议不写回。',
             '- 这里只记录已有的活动、事件和简短感受，不包含模型内部推理。', '',
             '## 最新生活状态', '',
             f'- 时段：{PHASE.get(world.get("phase"), world.get("phase", "暂无"))}',
             f'- 活动：{text(activity.get("text")) or "暂无"}',
             f'- 地点：{PLACE.get(activity.get("place"), activity.get("place", "暂无"))}',
             f'- 活动开始：{stamp(activity.get("since"))}',
             f'- 计划持续至：{stamp(activity.get("until"))}',
             f'- 心情：{text(world.get("feeling")) or "未单独记录"}']
    pending = world.get('pending')
    if pending:
        lines += [f'- 正在推进：{ACTION.get(pending.get("action"), text(pending.get("action")))}；预计结束：{stamp(pending.get("endsAt"))}。尚未记为完成。']
    if world.get('shareThought'):
        lines += [f'- 有点想聊的小事：{text(world["shareThought"].get("text"))}（只是谈资，不代表已经发消息）。']
    latest = max(heartbeats, key=lambda row: row.get('finishedAt') or row['at'], default={}).get('context') or {}
    lines += ['- ' + weather_text(latest.get('weather'), now)]
    for thread in world.get('threads') or []:
        if thread.get('until', 0) > now.timestamp() * 1000:
            lines += [f'- 留待下回：{text(thread.get("topic"))}；下回想做：{text(thread.get("next"))}']
    decision = world.get('lastDecision')
    if decision:
        lines += [f'- 最近行动判定：{DECISION.get(decision.get("outcome"), text(decision.get("outcome")))}；{text(decision.get("reason"))}']
    for goal in world.get('goals', []):
        lines += [f'- 目标：{text(goal.get("intention"))}', f'- 下一步：{text(goal.get("step"))}']
        if goal.get('learning'):
            lines += [f'- 已保留的经验：{text(goal["learning"])}']
    if state.get('next'):
        lines += [f'- 下次允许尝试的时间：{stamp(state["next"])}（仍需满足生活状态、间隔及每日额度限制）']
    lines += weekly_roster(state, now)
    plans = sorted((v for k, v in state.items() if k.startswith('day-plan:')), key=lambda p: p['day'], reverse=True)
    usage = [json.loads(a['usage']) if a['usage'] else {} for a in today_rows]
    today_plan = next((p for p in plans if p['day'] == today), None)
    plan_usage = today_plan['usage'] if today_plan else {}
    lines += ['', '## 今日统计', '',
              f'- 日期：{today}；模型尝试 {len(today_rows)} / 24 次，其中采纳 {sum(a["status"] == "committed" for a in today_rows)} 次。',
              f'- 输入 Token：{sum(u.get("inputTokens") or 0 for u in usage):,}；其中缓存输入：{sum(u.get("cachedInputTokens") or 0 for u in usage):,}。',
              f'- 输出 Token：{sum(u.get("outputTokens") or 0 for u in usage):,}（按已记录用量汇总，进行中的调用可能尚未结算）。',
              f'- 当日意向底板：{"已有" if today_plan else "尚未生成"}；额外输入 {plan_usage.get("inputTokens") or 0:,} Token；输出 {plan_usage.get("outputTokens") or 0:,} Token，不计为完成事件。', '',
              '## 每日时间轴（日期从新到旧）', '',
              '“已采纳”表示结果已写入状态；“未采纳”表示结果没有生效；进行中不代表已完成。',
             '[打开排版表格版](阮阮心跳记录.html)。每项参数按“数值 / 增减 / 原因”展示，表格版在同一格内上下排列。金额单位为元。增减为较上次心跳的变化；首条采样参照本次结算前。',
             '原因只引用已有记录；没有变化写“无变化”，没有保存具体原因写“未单独记录”。心情背景不等于本次变化原因。历史缺失项不回填。',
              '每天按时间顺序展开；整点为时间刻度，实际心跳及完成事件保留到秒。尚未发生的时段只列时间，其余留空。', '']
    visible = [a for a in attempts if a['day'] not in rebuilds or rebuilds[a['day']].get('heartbeatReplay')
               or a['at'] > rebuilds[a['day']]['through']]
    entries = [(a['at'], 'attempt', a) for a in visible]
    entries += [(a['at'], 'proactive', a) for a in snapshot.get('proactive', [])]
    entries += [(row['at'], 'check', row) for row in heartbeats if not row.get('attemptId')]
    # A completed action belongs at its actual event time, not at the earlier
    # model proposal's timestamp. Future plans never populate event cells.
    entries += [(event['at'], 'event', event) for event in events.values()]
    entries = [item for item in entries if item[0] <= now.timestamp() * 1000]
    days = {today} | {p['day'] for p in plans} | set(rebuilds) | {stamp(at)[:10] for at, _, _ in entries}
    for day in sorted((day for day in days if day <= today), reverse=True):
        lines += [f'## {day}', '']
        rebuilt = rebuilds.get(day)
        if rebuilt:
            usage = rebuilt.get('usage') or {}
            scope = '本日心跳与模拟经历' if rebuilt.get('heartbeatReplay') else '本日模拟经历'
            lines += [f'{scope}于 {stamp(rebuilt["generatedAt"])} 重生成；重建输入 {usage.get("inputTokens") or 0:,}、'
                      f'输出 {usage.get("outputTokens") or 0:,} Token。', '']
            if rebuilt.get('heartbeatReplay'):
                lines += [f'重生成范围截至 {stamp(rebuilt["through"])}（北京时间）。历史心情、体力与生活开销是按当时可用状态模拟的结果，实况账本独立保留。', '']
        base = dt.datetime.fromisoformat(day).replace(tzinfo=ZONE).timestamp() * 1000
        day_entries = [(at, kind, value) for at, kind, value in entries if stamp(at)[:10] == day]
        occupied = {int(at // 1000) for at, _, _ in day_entries}
        ticks = [(base + hour * 3600000, 'empty', None) for hour in range(25)
                 if int((base + hour * 3600000) // 1000) not in occupied]
        headers = ['时间', '事件发生'] + [label.replace('（元）', '') for label, _ in PARAMETERS]
        lines += ['| ' + ' | '.join(headers) + ' |', '| ' + ' | '.join(['---'] * len(headers)) + ' |']
        for at, kind, value in sorted(day_entries + ticks, key=lambda item: item[0]):
            label = '24:00' if at == base + 24 * 3600000 else stamp(at)[11:]
            if kind == 'empty':
                lines += ['| ' + ' | '.join([label[:5]] + [''] * (len(headers) - 1)) + ' |']
                continue
            entry, historical = None, None
            if kind == 'proactive':
                status = {'generating':'判断中','reviewing':'审稿中','sending':'待回执','sent':'已发送','quiet':'暂不联系','cancelled':'已取消','failed':'未完成','uncertain':'待核对回执'}.get(value.get('status'), value.get('status'))
                usage = value.get('usage') or {}
                description = cell(['主动联系：' + str(status), '对象：' + text(value.get('name')), '原因：' + text(value.get('reason')),
                                    '模型：' + text(value.get('model')), f'用量：输入 {usage.get("inputTokens",0)}；输出 {usage.get("outputTokens",0)}'])
                lines += ['| ' + ' | '.join([label, description] + [''] * (len(headers) - 2)) + ' |']
                continue
            if kind == 'check':
                label_type = '重生成本地心跳检查' if value.get('replayedAt') else '本地心跳检查'
                description = cell([label_type, '模型调用：无', html.unescape(context_cell(value))])
                entry = value
            elif kind == 'event':
                description = event_cell(value)
                lines += ['| ' + ' | '.join([label, description + '；未保存事件时刻的独立参数快照']
                                           + [''] * (len(headers) - 2)) + ' |']
                continue
            else:
                entry = audits.get(value['id'])
                result = results.get(value['id']) or (entry or {}).get('replayResult') or {}
                historical = result.get('metrics')
                description = attempt_cell(value, result, entry)
                if (entry or {}).get('replayedAt'):
                    description = cell(['重生成', html.unescape(description)])
                context = context_cell(entry)
                if context:
                    description = cell([html.unescape(description), html.unescape(context)])
            note = parameter_note(entry, historical)
            ledger = rebuilt.get('simulatedLedger', []) if (entry or {}).get('replayedAt') and rebuilt else snapshot.get('ledger', [])
            values, changes, reasons = [values for _, values in parameter_rows(entry, historical, ledger)]
            parameters = [' / '.join(part for part in parts if part) for parts in zip(values, changes, reasons)]
            row = [label, cell([html.unescape(description), html.unescape(note)])]
            lines += ['| ' + ' | '.join(row + [cell([value]) for value in parameters]) + ' |']
        lines += ['']
    return '\n'.join(lines)


def render_html(markdown):
    # This renderer handles only our own generated headings, paragraphs, lists
    # and pipe tables. All source text is escaped; no external assets or JS.
    def escaped(value):
        return html.escape(html.unescape(value), quote=True)
    body, table = [], []
    def flush_table():
        if not table: return
        headers, *rows = table
        timeline = headers[:2] == ['时间', '事件发生']
        body.append('<div class="table-scroll"><table' + (' class="timeline"' if timeline else '') + '><thead><tr>')
        body.extend('<th scope="col">' + escaped(value) + '</th>' for value in headers)
        body.append('</tr></thead><tbody>')
        for row in rows:
            body.append('<tr>')
            for index, value in enumerate(row):
                if timeline and index >= 2 and value:
                    parts = value.split(' / ', 2)
                    labels = ['数值', '增减', '原因']
                    classes = ['value', 'change', 'reason']
                    body.append('<td class="metric">')
                    for label, name, part in zip(labels, classes, parts):
                        tone = ' up' if name == 'change' and part.startswith('+') and part != '+0.00' else ' down' if name == 'change' and part.startswith('-') else ''
                        body.append('<span class="' + name + tone + '" title="' + label + '">' + escaped(part) + '</span>')
                    body.append('</td>')
                else:
                    name = 'time' if timeline and index == 0 else 'event' if timeline and index == 1 else ''
                    parts = value.split('；', 1) if name == 'event' else [value]
                    content = '<br>'.join(escaped(part) for part in parts)
                    body.append('<td class="' + name + '">' + content + '</td>')
            body.append('</tr>')
        body.append('</tbody></table></div>')
        table.clear()
    for line in markdown.splitlines():
        if line.startswith('| '):
            if not re.fullmatch(r'\|[\s|:-]+', line):
                table.append([value.strip() for value in line.strip('|').split('|')])
            continue
        flush_table()
        if not line: continue
        if line.startswith('#'):
            heading, _, title = line.partition(' ')
            level = min(len(heading), 3)
            anchor = ' id="day-' + title + '"' if re.fullmatch(r'\d{4}-\d{2}-\d{2}', title) else ''
            body.append(f'<h{level}{anchor}>' + escaped(title) + f'</h{level}>')
        elif line.startswith('- '):
            body.append('<p class="detail">' + escaped(line[2:]) + '</p>')
        else:
            line = line.replace('[打开排版表格版](阮阮心跳记录.html)。', '')
            body.append('<p>' + escaped(line) + '</p>')
    flush_table()
    return '''<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>阮阮心跳记录</title><style>
*{box-sizing:border-box}body{margin:0;padding:24px;color:#243246;background:#fff;font:14px/1.55 system-ui,"Microsoft YaHei",sans-serif}
h1{font-size:26px}h2{margin:28px 0 12px;font-size:20px}p{margin:8px 0}.detail{margin:4px 0;color:#526174}
.table-scroll{overflow-x:auto;margin:16px 0 28px}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:10px 8px;border:1px solid #e1e7ed;text-align:left;vertical-align:top}th{background:#f0f4f8;font-weight:600}
.timeline{min-width:1100px}.timeline th:first-child,.time{width:1%;white-space:nowrap}.timeline th:nth-child(2),.event{min-width:330px;width:auto}
.timeline th:nth-child(n+3),.metric{width:1%;text-align:right;white-space:nowrap}.timeline th:nth-child(n+3){font-size:12px}
.metric{min-width:76px}.metric span{display:block}.value{font-weight:600}.change{margin-top:2px;color:#718096;font-size:12px}.change.up{color:#23754b}.change.down{color:#ab4f4b}
.metric .reason{margin-top:3px;max-width:7em;white-space:normal;font-size:11px;line-height:1.4;color:#7a8593}.event{line-height:1.65}
.timeline tbody tr:nth-child(even){background:#f9fbfd}.time{color:#64748b;font-size:12px}
@media(max-width:700px){body{padding:12px}}
</style><body>''' + '\n'.join(body) + '</body></html>\n'


def write_document(content, output=None):
    output = output or OUTPUT
    # Same-directory atomic replacement keeps readers from seeing a half-written file.
    descriptor, temporary = tempfile.mkstemp(prefix='.心跳记录-', suffix='.tmp', dir=output.parent)
    try:
        with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
            handle.write(content)
        os.chmod(temporary, 0o664)
        os.replace(temporary, output)
    finally:
        Path(temporary).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--once', action='store_true')
    parser.add_argument('--data', type=Path, default=DATA)
    parser.add_argument('--output', type=Path, default=OUTPUT)
    args = parser.parse_args()
    globals().update(DATA=args.data.expanduser().resolve(), OUTPUT=args.output.expanduser().absolute())
    previous = None
    while True:
        snapshot = read_snapshot()
        signature = dt.datetime.now(ZONE).strftime('%Y-%m-%d') + hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
        if signature != previous or not OUTPUT.exists() or not OUTPUT.with_suffix('.html').exists():
            results = read_results({a['id'] for a in snapshot['attempts']})
            document = render(snapshot, results)
            write_document(document)
            write_document(render_html(document), OUTPUT.with_suffix('.html'))
            previous = signature
            print(f'Updated {OUTPUT}; {len(snapshot["attempts"])} heartbeat records', flush=True)
        if args.once:
            return
        time.sleep(5)


if __name__ == '__main__':
    main()
