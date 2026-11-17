import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const MINUTE = 60_000;
export const WEATHER_REFRESH_MS = 15 * MINUTE;
// City reference, not a home address or the location of a WeChat user.
export const DEFAULT_LIFE_LOCATION = { city: '杭州', latitude: 30.2741, longitude: 120.1551 };
export type LifeLocation = typeof DEFAULT_LIFE_LOCATION;
interface WeatherReading {
  location: LifeLocation; fetchedAt: string; asOf: string;
  current: { description: string; code: number | null; temperatureC: number | null; feelsLikeC: number | null;
    precipitationMm: number | null; intervalSeconds: number | null; windMs: number | null; gustMs: number | null; isDay: boolean | null };
  nextHours: { at: string; temperatureC: number | null; precipitationMm: number | null; rainProbabilityPct: number | null }[];
  today?: { date: string; minC: number | null; maxC: number | null; sunrise: string; sunset: string };
}
interface WeatherCache { location: LifeLocation; checkedAt: number; nextAt: number; reading?: WeatherReading; error?: string }
export interface LifeWeather extends Partial<Omit<WeatherReading, 'location'>> {
  status: 'current' | 'stale' | 'unknown'; location?: LifeLocation;
  source: 'Open-Meteo'; basis: 'weather_model_estimate'; effects: string[]; error?: string;
}
const codes: Record<number, string> = { 0: '晴', 1: '晴间少云', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '小毛毛雨', 53: '毛毛雨', 55: '强毛毛雨', 56: '轻冻雨', 57: '冻雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '轻冻雨', 67: '冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '米雪', 80: '小阵雨', 81: '阵雨',
  82: '强阵雨', 85: '小阵雪', 86: '强阵雪', 95: '雷雨', 96: '雷雨伴冰雹', 97: '强雷雨', 99: '强雷雨伴冰雹' };
const numeric = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;
const localTime = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(v)
  && Number.isFinite(Date.parse(`${v}+08:00`)) ? `${v}+08:00` : '';
const same = (a?: LifeLocation, b?: LifeLocation) => !!a && !!b && a.city === b.city && a.latitude === b.latitude && a.longitude === b.longitude;
function readCache(directory: string): WeatherCache | undefined {
  try { return JSON.parse(readFileSync(join(directory, 'weather-cache.json'), 'utf8')); } catch { return; }
}
export function lifeLocation(directory: string): LifeLocation {
  let value: LifeLocation;
  try { value = JSON.parse(readFileSync(join(directory, 'weather.json'), 'utf8')).location; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_LIFE_LOCATION }; throw Error('天气地点配置无效'); }
  if (!value || typeof value.city !== 'string' || !value.city.trim() || value.city.length > 80
    || numeric(value.latitude, -90, 90) === null || numeric(value.longitude, -180, 180) === null) throw Error('天气地点配置无效');
  return { city: value.city.trim(), latitude: value.latitude, longitude: value.longitude };
}
function effects(weather: LifeWeather): string[] {
  if (weather.status !== 'current' || !weather.current) return [];
  const c = weather.current, result: string[] = [];
  if ((c.precipitationMm ?? 0) >= .1 || (c.code ?? 0) >= 51) result.push('出门留意带伞和路面，休闲可考虑室内安排');
  if (c.feelsLikeC !== null && c.feelsLikeC < 12) result.push('室外偏冷，出门可加衣，吃喝可偏热一些');
  if (c.feelsLikeC !== null && c.feelsLikeC >= 30) result.push('室外偏热，活动时留意补水和休息');
  if ((c.gustMs ?? 0) >= 12) result.push('阵风较大，出门留意防风');
  if (weather.nextHours?.some(h => (h.rainProbabilityPct ?? 0) >= 60 || (h.precipitationMm ?? 0) >= .5)) result.push('后续几小时有降水可能，提前考虑出门安排；预报不等于已经下雨');
  return result;
}

// Every chat and heartbeat reads the same small, persistent cache. Never fetch
// from a conversation, and never silently use another city's last result.
export function readLifeWeather(directory: string, now = Date.now()): LifeWeather {
  const unknown: LifeWeather = { status: 'unknown', source: 'Open-Meteo', basis: 'weather_model_estimate', effects: [] };
  try {
    const location = lifeLocation(directory), cache = readCache(directory), r = cache?.reading;
    const age = now - Date.parse(r?.asOf ?? ''), fetchedAge = now - Date.parse(r?.fetchedAt ?? '');
    if (!r || !same(cache?.location, location) || !same(r.location, location) || !r.current || !Array.isArray(r.nextHours)
      || !Number.isFinite(age) || age < -5 * MINUTE || age > 90 * MINUTE || fetchedAge < 0 || !Number.isFinite(fetchedAge))
      return { ...unknown, location, error: cache?.error ?? '尚无有效的所在地天气' };
    const value: LifeWeather = { ...r, status: !cache?.error && age <= 30 * MINUTE && fetchedAge <= 30 * MINUTE ? 'current' : 'stale',
      source: 'Open-Meteo', basis: 'weather_model_estimate', effects: [], ...(cache?.error ? { error: cache.error } : {}) };
    if (value.today?.date !== new Date(now + 8 * 3600000).toISOString().slice(0, 10)) value.today = undefined;
    value.effects = effects(value);
    return value;
  } catch { return { ...unknown, error: '天气地点配置无效' }; }
}

// This only limits optional outdoor leisure, not the saved weekly work shift.
export function outdoorWeatherReason(weather?: LifeWeather): string | undefined {
  if (weather?.status !== 'current' || !weather.current) return;
  const c = weather.current;
  if ((c.code ?? 0) >= 95) return '雷雨时暂缓可选的户外闲逛';
  if ((c.precipitationMm ?? 0) >= 5 || [65, 67, 75, 82, 86].includes(c.code ?? -1)) return '较强雨雪时暂缓可选的户外闲逛';
  if ((c.gustMs ?? 0) >= 20) return '强阵风时暂缓可选的户外闲逛';
  if (c.feelsLikeC !== null && (c.feelsLikeC <= -5 || c.feelsLikeC >= 38)) return '室外体感不适合长时间闲逛';
}

function parseReading(body: any, location: LifeLocation, now: number): WeatherReading {
  const c = body?.current, h = body?.hourly, d = body?.daily, asOf = localTime(c?.time), age = now - Date.parse(asOf);
  if (body?.timezone !== 'Asia/Shanghai' || !asOf || age < -5 * MINUTE || age > 60 * MINUTE
    || body.current_units?.temperature_2m !== '°C' || body.current_units?.wind_speed_10m !== 'm/s'
    || body.current_units?.precipitation !== 'mm' || !Array.isArray(h?.time)
    || numeric(c?.temperature_2m, -80, 65) === null) throw Error('天气服务返回的数据或时间无效');
  const code = Number.isInteger(c.weather_code) ? numeric(c.weather_code, 0, 99) : null;
  const numberAt = (field: string, index: number, min: number, max: number) => numeric(h[field]?.[index], min, max);
  const today = Array.isArray(d?.time) ? d.time.indexOf(asOf.slice(0, 10)) : -1;
  return { location, asOf, fetchedAt: new Date(now).toISOString(),
    current: { description: codes[code ?? -1] ?? '天气现象未提供', code, temperatureC: numeric(c.temperature_2m, -80, 65),
      feelsLikeC: numeric(c.apparent_temperature, -100, 80), precipitationMm: numeric(c.precipitation, 0, 500), intervalSeconds: numeric(c.interval, 1, 3600),
      windMs: numeric(c.wind_speed_10m, 0, 150), gustMs: numeric(c.wind_gusts_10m, 0, 200), isDay: c.is_day === 1 ? true : c.is_day === 0 ? false : null },
    nextHours: h.time.map((time: unknown, i: number) => ({ at: localTime(time), temperatureC: numberAt('temperature_2m', i, -80, 65),
      precipitationMm: numberAt('precipitation', i, 0, 500), rainProbabilityPct: numberAt('precipitation_probability', i, 0, 100) }))
      .filter((p: { at: string }) => p.at && Date.parse(p.at) > Date.parse(asOf)).slice(0, 6),
    ...(today < 0 ? {} : { today: { date: d.time[today], minC: numeric(d.temperature_2m_min?.[today], -80, 65),
      maxC: numeric(d.temperature_2m_max?.[today], -80, 65), sunrise: localTime(d.sunrise?.[today]), sunset: localTime(d.sunset?.[today]) } }) };
}

// Hosted by the existing life daemon. One request per 15 minutes, including
// failures/restarts; no new process, paid model, geocoding or per-peer cache.
export function createLifeWeatherPoller(directory: string, options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {}) {
  const request = options.fetch ?? globalThis.fetch, clock = options.now ?? Date.now;
  let pending: Promise<void> | undefined;
  function delay(now = clock()) {
    try { const cache = readCache(directory); return same(cache?.location, lifeLocation(directory)) && Number.isFinite(cache?.nextAt)
      ? Math.max(0, cache!.nextAt - now) : 0; } catch { return WEATHER_REFRESH_MS; }
  }
  async function load(signal?: AbortSignal) {
    const now = clock();
    let location: LifeLocation;
    try { location = lifeLocation(directory); } catch { return; }
    const prior = readCache(directory);
    const cache: WeatherCache = { location, checkedAt: now, nextAt: now + WEATHER_REFRESH_MS,
      ...(same(prior?.location, location) ? { reading: prior?.reading } : {}) };
    const url = new URL('https://api.open-meteo.com/v1/forecast');
    url.search = new URLSearchParams({ latitude: String(location.latitude), longitude: String(location.longitude), timezone: 'Asia/Shanghai',
      current: 'temperature_2m,apparent_temperature,weather_code,precipitation,wind_speed_10m,wind_gusts_10m,is_day',
      hourly: 'temperature_2m,precipitation_probability,precipitation', daily: 'temperature_2m_min,temperature_2m_max,sunrise,sunset',
      temperature_unit: 'celsius', precipitation_unit: 'mm', wind_speed_unit: 'ms', forecast_days: '2', forecast_hours: '8' }).toString();
    try {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 6000);
      const response = await request(url, { redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
      if (!response.ok) throw Error(`天气服务 HTTP ${response.status}`);
      cache.reading = parseReading(await response.json(), location, clock());
    } catch (error) {
      if (signal?.aborted) return;
      cache.error = (error as Error)?.message?.startsWith('天气服务') ? (error as Error).message : '天气更新暂时失败';
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.weather-${randomUUID()}.tmp`);
    try { writeFileSync(temporary, JSON.stringify(cache), { mode: 0o600 }); renameSync(temporary, join(directory, 'weather-cache.json')); }
    finally { rmSync(temporary, { force: true }); }
  }
  return { delay, async refresh(signal?: AbortSignal) {
    if (pending) return pending;
    if (delay() > 0) return;
    pending = load(signal);
    try { await pending; } finally { pending = undefined; }
  } };
}
