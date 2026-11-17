import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLifeWeatherPoller, readLifeWeather, outdoorWeatherReason, WEATHER_REFRESH_MS } from '../src/life-weather.js';
import { createLifeStore, lifeOptions } from '../src/character-life.js';
import { availableLifeActions } from '../src/life-actions.js';

const at = Date.parse('2026-11-09T09:00:00+08:00');
function body() {
  return { timezone: 'Asia/Shanghai', current_units: { temperature_2m: '°C', precipitation: 'mm', wind_speed_10m: 'm/s' },
    current: { time: '2026-11-09T09:00', temperature_2m: 10, apparent_temperature: 8, weather_code: 61,
      precipitation: .2, wind_speed_10m: 3, wind_gusts_10m: 6, is_day: 1 },
    hourly: { time: ['2026-11-09T09:00', '2026-11-09T10:00', '2026-11-09T11:00'],
      temperature_2m: [10, 11, 12], precipitation: [.2, .8, null], precipitation_probability: [70, 80, null] },
    daily: { time: ['2026-11-09'], temperature_2m_min: [5], temperature_2m_max: [14],
      sunrise: ['2026-11-09T06:20'], sunset: ['2026-11-09T17:05'] } };
}
function fixture(t: any) {
  const directory = mkdtempSync(join(tmpdir(), 'life-weather-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = at, calls = 0, failure = false, response = body();
  const urls: URL[] = [];
  const fetcher = async (input: any) => {
    calls++; urls.push(new URL(String(input)));
    if (failure) throw Error('synthetic network failure');
    return new Response(JSON.stringify(response));
  };
  const options = { now: () => now, fetch: fetcher as typeof fetch };
  return { directory, options, poller: createLifeWeatherPoller(directory, options), urls,
    now: () => now, advance: (ms: number) => { now += ms; }, calls: () => calls,
    fail: () => { failure = true; }, response: (value: ReturnType<typeof body>) => { response = value; } };
}

test('one shared city cache survives restart, coalesces requests, preserves units and forecasts, and never fetches on chat reads', async t => {
  const f = fixture(t);
  assert.equal(readLifeWeather(f.directory, at).status, 'unknown');
  await Promise.all([f.poller.refresh(), f.poller.refresh()]);
  assert.equal(f.calls(), 1); assert.equal(f.urls[0].searchParams.get('latitude'), '30.2741');
  assert.equal(f.urls[0].searchParams.get('wind_speed_unit'), 'ms');
  assert.equal(f.urls[0].searchParams.get('forecast_hours'), '8');
  const weather = readLifeWeather(f.directory, at);
  assert.equal(weather.status, 'current'); assert.equal(weather.location?.city, '杭州');
  assert.equal(weather.current?.description, '小雨'); assert.equal(weather.current?.temperatureC, 10);
  assert.equal(weather.basis, 'weather_model_estimate'); assert.equal(weather.source, 'Open-Meteo');
  assert.equal(weather.nextHours?.[1].rainProbabilityPct, null, 'unknown is not zero rain probability');
  assert.match(weather.effects.join(), /带伞/); assert.match(weather.effects.join(), /偏冷/);
  await createLifeWeatherPoller(f.directory, f.options).refresh();
  assert.equal(f.calls(), 1, 'restart honours persisted next-refresh time');
  const life = createLifeStore(f.directory);
  const snapshot = life.snapshot(at), batch = life.claim(at, true)!;
  assert.deepEqual(snapshot.weather, weather); assert.deepEqual(batch.weather, weather);
  assert.deepEqual(life.heartbeatContext(at)?.weather, weather);
  assert.match(lifeOptions(batch, f.directory, f.directory).prompt, /所在地天气weather/);
  assert.equal(f.calls(), 1, 'snapshots, claims, audit and prompts never start a weather request');
  assert.equal(f.poller.delay(), WEATHER_REFRESH_MS);
});

test('weather follows the configured character city, without borrowing the previous city or a WeChat user location', async t => {
  const f = fixture(t); await f.poller.refresh();
  writeFileSync(join(f.directory, 'weather.json'), JSON.stringify({ location: { city: '苏州', latitude: 31.3, longitude: 120.6 } }));
  assert.equal(readLifeWeather(f.directory, at).status, 'unknown');
  assert.equal(readLifeWeather(f.directory, at).location?.city, '苏州');
  assert.equal(f.poller.delay(), 0);
  await f.poller.refresh();
  assert.equal(f.urls[1].searchParams.get('latitude'), '31.3');
  assert.equal(readLifeWeather(f.directory, at).location?.city, '苏州');
  writeFileSync(join(f.directory, 'weather.json'), '{invalid');
  assert.equal(readLifeWeather(f.directory, at).status, 'unknown');
  assert.equal(readLifeWeather(f.directory, at).location, undefined);
});

test('refresh failures have bounded retry frequency and old weather becomes stale then unknown', async t => {
  const f = fixture(t); await f.poller.refresh();
  f.advance(WEATHER_REFRESH_MS); f.fail(); await f.poller.refresh();
  const old = readLifeWeather(f.directory, f.now());
  assert.equal(old.status, 'stale'); assert.equal(old.current?.temperatureC, 10);
  assert.equal(old.effects.length, 0); assert.equal(outdoorWeatherReason(old), undefined);
  await f.poller.refresh(); await createLifeWeatherPoller(f.directory, f.options).refresh();
  assert.equal(f.calls(), 2);
  f.advance(76 * 60_000);
  assert.equal(readLifeWeather(f.directory, f.now()).status, 'unknown');
  assert.equal(readLifeWeather(f.directory, f.now()).current, undefined);
});

test('invalid units, timezone, observation times and missing temperature do not become current conditions', async t => {
  for (const invalid of [
    { ...body(), timezone: 'UTC' },
    { ...body(), current_units: { ...body().current_units, wind_speed_10m: 'km/h' } },
    { ...body(), current: { ...body().current, time: '2026-11-10T09:00' } },
    { ...body(), current: { ...body().current, time: '2026-11-09T06:00' } },
    { ...body(), current: { ...body().current, temperature_2m: null as any } },
  ]) {
    const f = fixture(t); f.response(invalid); await f.poller.refresh();
    assert.equal(readLifeWeather(f.directory, at).status, 'unknown');
    assert.equal(f.calls(), 1);
  }
});

test('severe current weather limits optional outdoor leisure and is checked again before accepting an action', async t => {
  const f = fixture(t);
  f.response({ ...body(), current: { ...body().current, weather_code: 95 } }); await f.poller.refresh();
  const weather = readLifeWeather(f.directory, at);
  const state = { activity: { place: 'home', source: 'simulated_routine', until: at + 2 * 3600000 }, resources: { energy: 80, freeMinutes: 120 } };
  const available = availableLifeActions(state, at, state.activity.until, false, weather);
  assert.ok(!available.includes('walk')); assert.ok(!available.includes('outing'));
  assert.ok(available.includes('curiosity')); assert.ok(available.includes('shopping'));
  assert.ok(availableLifeActions(state, at, state.activity.until, false, { ...weather, status: 'stale' }).includes('walk'));
  const life = createLifeStore(f.directory), b = life.claim(at, true)!;
  // This fixture is on a work morning; use a separate home morning for the
  // dispatch check while keeping the cached observation aligned with its clock.
  const homeAt = Date.parse('2026-11-09T08:00:00+08:00');
  const home = createLifeStore(join(f.directory, 'home')), hb = home.claim(homeAt, true)!;
  assert.ok(hb.availableActions?.includes('walk'));
  const cached = JSON.parse(readFileSync(join(f.directory, 'weather-cache.json'), 'utf8'));
  cached.reading.asOf = '2026-11-09T08:00:00+08:00'; cached.reading.fetchedAt = new Date(homeAt).toISOString();
  writeFileSync(join(f.directory, 'home/weather-cache.json'), JSON.stringify(cached));
  assert.equal(home.settle(hb, { replyText: JSON.stringify({ action: 'walk', reason: '想出门走走', detail: {
    activity: '在附近散步', summary: '在附近走了一圈', feeling: '有点精神了', moodDelta: 1, participants: ['self'] } }), commands: [], fileChanges: [] }, true, homeAt + 1000), true);
  assert.equal(home.snapshot(homeAt + 1000).pending, undefined);
  assert.equal(home.snapshot(homeAt + 1000).lastDecision?.outcome, 'deferred');
  assert.ok(b.weather);
});

test('a network timeout preserves unknown weather instead of blocking indefinitely', async t => {
  const f = fixture(t);
  const fetcher = ((_input: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(Error('aborted')), { once: true });
  })) as typeof fetch;
  // Keep the test loop alive while AbortSignal.timeout's unref timer fires.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await createLifeWeatherPoller(f.directory, { fetch: fetcher, now: () => at, timeoutMs: 10 }).refresh(); }
  finally { clearTimeout(keepAlive); }
  assert.equal(readLifeWeather(f.directory, at).status, 'unknown');
});
