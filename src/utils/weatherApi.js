import { calculateFactorScores, calculateTotalScore } from './scoring';
import liveSnowReports from '../data/snow-reports.json';

// メモリ＋localStorage 永続キャッシュ
const cache = new Map();
const CACHE_STORAGE_KEY = 'ski_the_day_weather_cache_v2';
const CACHE_TTL = 30 * 60 * 1000; // 30分
const FETCH_TIMEOUT_MS = 12000; // 12秒で確実にタイムアウト（ヘッダ・本文ダウンロード両方を保護）

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 起動時に localStorage からキャッシュを復元
const loadPersistentCache = () => {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const now = Date.now();
    // 最大6時間以内のデータならフォールバック用も含めメモリへ復元
    const MAX_STALE_MS = 6 * 60 * 60 * 1000;
    Object.entries(parsed).forEach(([key, entry]) => {
      if (entry && entry.timestamp && entry.data && now - entry.timestamp < MAX_STALE_MS) {
        cache.set(key, entry);
      }
    });
  } catch (e) {
    // localStorage が使えない・壊れている場合は無視
  }
};

// キャッシュを軽量化して localStorage へ保存（必要時間範囲のみ保持して容量節約）
const trimWeatherDataForStorage = (data) => {
  if (!data?.hourly?.time?.length) return data;
  const nowTime = Date.now();
  let curIdx = 0;
  let minDiff = Infinity;
  data.hourly.time.forEach((t, i) => {
    const diff = Math.abs(new Date(t).getTime() - nowTime);
    if (diff < minDiff) {
      minDiff = diff;
      curIdx = i;
    }
  });
  const start = Math.max(0, curIdx - 14);
  const end = Math.min(data.hourly.time.length, curIdx + 36);
  const sliceArr = (arr) => (Array.isArray(arr) ? arr.slice(start, end) : []);

  return {
    hourly: {
      time: sliceArr(data.hourly.time),
      temperature_2m: sliceArr(data.hourly.temperature_2m),
      snowfall: sliceArr(data.hourly.snowfall),
      snow_depth: sliceArr(data.hourly.snow_depth),
      weather_code: sliceArr(data.hourly.weather_code),
      wind_speed_10m: sliceArr(data.hourly.wind_speed_10m),
      wind_gusts_10m: sliceArr(data.hourly.wind_gusts_10m)
    },
    daily: data.daily
  };
};

let persistTimer = null;
const schedulePersistCache = () => {
  if (typeof localStorage === 'undefined') return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      const obj = {};
      // 最新順で最大200件まで保存（localStorage 5MB上限内に安全収容）
      const entries = Array.from(cache.entries())
        .filter(([, v]) => v && !v.isFallback)
        .sort((a, b) => b[1].timestamp - a[1].timestamp)
        .slice(0, 200);
      entries.forEach(([k, v]) => {
        obj[k] = { timestamp: v.timestamp, data: trimWeatherDataForStorage(v.data) };
      });
      localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) {
      // 容量超過時は古いキャッシュをクリアして無視
      try {
        localStorage.removeItem(CACHE_STORAGE_KEY);
      } catch (_) {}
    }
  }, 500);
};

loadPersistentCache();

// タイムアウト付き JSON fetch（ヘッダ取得〜本文JSON読み込み完了まで保護・外部 AbortSignal にも対応）
const fetchJsonWithTimeout = async (url, timeoutMs = FETCH_TIMEOUT_MS, externalSignal = null) => {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (res.status === 429) {
      return { status: 429, data: null };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    return { status: res.status, data };
  } catch (err) {
    if (timedOut) {
      throw new Error(`Timeout after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
};

export const fetchResortWeather = async (resort, weights) => {
  const cacheKey = `weather_${resort.id}`;
  const cached = cache.get(cacheKey);
  const now = Date.now();

  let data = null;
  let isFallback = false;
  if (cached && now - cached.timestamp < CACHE_TTL) {
    data = cached.data;
    isFallback = !!cached.isFallback;
  } else {
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${resort.lat}&longitude=${resort.lng}&elevation=${resort.topElevation}&hourly=temperature_2m,snowfall,snow_depth,weather_code,wind_speed_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max&wind_speed_unit=ms&timezone=Asia%2FTokyo&forecast_days=7`;
      const result = await fetchJsonWithTimeout(url);
      if (result.status === 429) throw new Error('HTTP 429');
      data = result.data;
      cache.set(cacheKey, { timestamp: now, data, isFallback: false });
      schedulePersistCache();
    } catch (err) {
      console.warn(`Failed to fetch weather for ${resort.name}, using fallback data:`, err);
      if (cached?.data) {
        data = cached.data;
      } else {
        data = generateMockWeather(resort);
        isFallback = true;
      }
    }
  }

  return processWeatherData(resort, data, weights, { isFallback });
};

/**
 * キャッシュ済みデータを使ってスコアのみ即時再計算（通信ゼロ）
 */
export const rescoreCachedResorts = (resorts, weights) => {
  const rescored = [];
  resorts.forEach((resort) => {
    const cached = cache.get(`weather_${resort.id}`);
    if (cached?.data) {
      rescored.push(processWeatherData(resort, cached.data, weights, { isFallback: !!cached.isFallback }));
    }
  });
  return rescored;
};

/**
 * 対象スキー場の天気を高速＆安全にチャンク取得 (Open-Meteo Multi-location API)
 * - 1チャンク15件・最大2並列でレート制限(429)とタイムアウトを防止
 * - 10秒タイムアウトで絶対に「更新中」のまま止まらない
 * - onChunkLoaded コールバックで取得完了したチャンクから即時画面反映
 */
export const fetchAllResortsWeather = async (resorts, weights, options = {}) => {
  const { forceRefresh = false, onChunkLoaded = null, signal = null } = options;
  const now = Date.now();
  const BATCH_SIZE = 15;
  const results = new Array(resorts.length);

  // 1. キャッシュチェック
  const uncachedResorts = [];
  const cachedImmediate = [];
  resorts.forEach((resort, idx) => {
    const cacheKey = `weather_${resort.id}`;
    const cached = cache.get(cacheKey);
    if (!forceRefresh && cached && !cached.isFallback && now - cached.timestamp < CACHE_TTL) {
      const processed = processWeatherData(resort, cached.data, weights, { isFallback: false });
      results[idx] = processed;
      cachedImmediate.push(processed);
    } else {
      uncachedResorts.push({ resort, originalIndex: idx });
    }
  });

  if (cachedImmediate.length > 0 && onChunkLoaded) {
    onChunkLoaded(cachedImmediate);
  }

  if (uncachedResorts.length === 0) {
    return results.filter(Boolean);
  }

  // 2. 未キャッシュ分を軽量チャンク（最大15件ずつ）に分割して取得
  const chunks = [];
  for (let i = 0; i < uncachedResorts.length; i += BATCH_SIZE) {
    chunks.push(uncachedResorts.slice(i, i + BATCH_SIZE));
  }

  const fetchChunk = async (chunk) => {
    if (signal?.aborted) return;

    const lats = chunk.map((c) => c.resort.lat).join(',');
    const lngs = chunk.map((c) => c.resort.lng).join(',');
    const elevations = chunk.map((c) => c.resort.topElevation).join(',');

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lngs}&elevation=${elevations}&hourly=temperature_2m,snowfall,snow_depth,weather_code,wind_speed_10m,wind_gusts_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,snowfall_sum,wind_speed_10m_max&wind_speed_unit=ms&timezone=Asia%2FTokyo&forecast_days=7`;

    let dataArray = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return;
      try {
        const result = await fetchJsonWithTimeout(url, FETCH_TIMEOUT_MS, signal);
        if (result.status === 429 && attempt === 0) {
          console.warn('Open-Meteo 429 rate limit, retrying after 1.5s...');
          await sleep(1500);
          continue;
        }
        if (result.status === 429) throw new Error('HTTP 429');
        dataArray = Array.isArray(result.data) ? result.data : [result.data];
        break;
      } catch (err) {
        if (err.name === 'AbortError' && signal?.aborted) return;
        if (attempt === 0) {
          console.warn(`Batch weather fetch attempt 1 failed (${err.message}), retrying...`);
          await sleep(600);
        } else {
          console.warn('Batch weather fetch failed, using cached/fallback:', err.message);
        }
      }
    }

    if (signal?.aborted) return;

    const chunkProcessed = [];
    if (dataArray) {
      chunk.forEach(({ resort, originalIndex }, idx) => {
        const itemData = dataArray[idx];
        if (itemData?.hourly) {
          cache.set(`weather_${resort.id}`, { timestamp: now, data: itemData, isFallback: false });
          const processed = processWeatherData(resort, itemData, weights, { isFallback: false });
          results[originalIndex] = processed;
          chunkProcessed.push(processed);
        } else {
          const stale = cache.get(`weather_${resort.id}`);
          const fallbackData = stale?.data || generateMockWeather(resort);
          const processed = processWeatherData(resort, fallbackData, weights, { isFallback: !stale?.data });
          results[originalIndex] = processed;
          chunkProcessed.push(processed);
        }
      });
      schedulePersistCache();
    } else {
      // タイムアウト・通信失敗時は古いキャッシュまたは推定データで即時表示（画面を止めない）
      chunk.forEach(({ resort, originalIndex }) => {
        const stale = cache.get(`weather_${resort.id}`);
        const fallbackData = stale?.data || generateMockWeather(resort);
        const processed = processWeatherData(resort, fallbackData, weights, { isFallback: !stale?.data });
        results[originalIndex] = processed;
        chunkProcessed.push(processed);
      });
    }

    if (chunkProcessed.length > 0 && onChunkLoaded && !signal?.aborted) {
      onChunkLoaded(chunkProcessed);
    }
  };

  // 最大並列数2＋わずかな間隔で安全に順次フェッチ（APIレート制限429と詰まりを防止）
  const CONCURRENCY = 2;
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    if (signal?.aborted) break;
    const batch = chunks.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(fetchChunk));
    if (i + CONCURRENCY < chunks.length && !signal?.aborted) {
      await sleep(150);
    }
  }

  return results.filter(Boolean);
};

// Open-Meteo の時間別データから直近12時間の降雪量やスコアを算出
export const processWeatherData = (resort, data, weights, meta = {}) => {
  const hourly = data.hourly;
  const currentIso = new Date().toISOString();
  
  // 現在時刻に一番近い hourly インデックスを見つける
  let currentIndex = 0;
  if (hourly?.time?.length) {
    const nowTime = new Date().getTime();
    let minDiff = Infinity;
    hourly.time.forEach((t, i) => {
      const diff = Math.abs(new Date(t).getTime() - nowTime);
      if (diff < minDiff) {
        minDiff = diff;
        currentIndex = i;
      }
    });
  }

  // 朝〜昼のスキー活動時間（例: 9:00〜14:00）を特定
  // 現在から過去12時間の降雪量 (snowfallはcm単位で返ってくる)
  const past12hStartIndex = Math.max(0, currentIndex - 11);
  let freshSnow12h = 0;
  if (hourly?.snowfall) {
    for (let i = past12hStartIndex; i <= currentIndex; i++) {
      freshSnow12h += hourly.snowfall[i] || 0;
    }
  }

  // snow_depth はメートル単位なので cm に変換
  let snowDepthM = hourly?.snow_depth ? (hourly.snow_depth[currentIndex] ?? 0) : 0;
  const openMeteoSnowDepthCm = Math.round(snowDepthM * 100);
  let snowDepthCm = openMeteoSnowDepthCm;

  // 早期オープン人工雪ゲレンデの実測積雪データ反映
  const liveReport = liveSnowReports[resort.id];
  let isArtificialActive = false;
  let artificialNote = '';

  if (liveReport && liveReport.status === 'OPEN') {
    snowDepthCm = Math.max(snowDepthCm, liveReport.snowDepthCm || 50);
    isArtificialActive = true;
    artificialNote = liveReport.note || '人工雪コース滑走可能';
  } else if (resort.isArtificial && (resort.baseArtificialDepthCm || 0) > 0) {
    snowDepthCm = Math.max(snowDepthCm, resort.baseArtificialDepthCm);
    isArtificialActive = true;
    artificialNote = '人工造雪コースオープン中';
  }

  const temp = Math.round((hourly?.temperature_2m?.[currentIndex] ?? -4) * 10) / 10;
  const windSpeed = Math.round((hourly?.wind_speed_10m?.[currentIndex] ?? 3) * 10) / 10;
  const windGust = Math.round((hourly?.wind_gusts_10m?.[currentIndex] ?? 5) * 10) / 10;
  const weatherCode = hourly?.weather_code?.[currentIndex] ?? 71;

  // 直近24時間の時間別予報 (08:00〜翌日)
  const next24Hours = [];
  const hoursToShow = 24;
  for (let i = 0; i < hoursToShow && currentIndex + i < (hourly?.time?.length || 0); i++) {
    const idx = currentIndex + i;
    const timeStr = hourly.time[idx];
    const hourDate = new Date(timeStr);
    
    // その時点の過去12h降雪
    let snowWindow = 0;
    for (let k = Math.max(0, idx - 11); k <= idx; k++) {
      snowWindow += hourly.snowfall?.[k] || 0;
    }

    const hFactors = calculateFactorScores({
      freshSnow12h: Math.round(snowWindow * 10) / 10,
      snowDepthCm: Math.round((hourly.snow_depth?.[idx] || 0) * 100),
      temp: hourly.temperature_2m?.[idx] ?? 0,
      windSpeed: hourly.wind_speed_10m?.[idx] ?? 0,
      windGust: hourly.wind_gusts_10m?.[idx] ?? 0,
      weatherCode: hourly.weather_code?.[idx] ?? 0
    });
    const hResult = calculateTotalScore(hFactors, weights);

    next24Hours.push({
      time: hourDate.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }),
      hour: hourDate.getHours(),
      dateStr: `${hourDate.getMonth() + 1}/${hourDate.getDate()}`,
      temp: Math.round(hourly.temperature_2m?.[idx] || 0),
      snowfall: Math.round((hourly.snowfall?.[idx] || 0) * 10) / 10,
      windSpeed: Math.round(hourly.wind_speed_10m?.[idx] || 0),
      weatherCode: hourly.weather_code?.[idx] || 0,
      weatherInfo: hFactors.weatherInfo,
      score: hResult.score,
      badge: hResult.badge
    });
  }

  // 7日間のデイリー予報
  const dailyForecast = [];
  const daily = data.daily;
  if (daily?.time?.length) {
    daily.time.forEach((dStr, idx) => {
      const dDate = new Date(dStr);
      const dayName = ['日', '月', '火', '水', '木', '金', '土'][dDate.getDay()];
      const dSnowSum = daily.snowfall_sum?.[idx] || 0;
      const dTempMax = Math.round(daily.temperature_2m_max?.[idx] || 0);
      const dTempMin = Math.round(daily.temperature_2m_min?.[idx] || 0);
      const dWindMax = Math.round(daily.wind_speed_10m_max?.[idx] || 0);
      const dWeatherCode = daily.weather_code?.[idx] || 0;

      const dFactors = calculateFactorScores({
        freshSnow12h: dSnowSum,
        snowDepthCm: snowDepthCm,
        temp: (dTempMax + dTempMin) / 2,
        windSpeed: dWindMax * 0.7,
        windGust: dWindMax,
        weatherCode: dWeatherCode
      });
      const dResult = calculateTotalScore(dFactors, weights, {
        isArtificial: isArtificialActive,
        artificialNote
      });

      dailyForecast.push({
        date: `${dDate.getMonth() + 1}/${dDate.getDate()}`,
        dayName,
        isToday: idx === 0,
        weatherCode: dWeatherCode,
        weatherInfo: dFactors.weatherInfo,
        tempMax: dTempMax,
        tempMin: dTempMin,
        snowfallSum: Math.round(dSnowSum * 10) / 10,
        windMax: dWindMax,
        score: dResult.score,
        badge: dResult.badge
      });
    });
  }

  // 現時点の総合スコア
  const factors = calculateFactorScores({
    freshSnow12h: Math.round(freshSnow12h * 10) / 10,
    snowDepthCm,
    temp,
    windSpeed,
    windGust,
    weatherCode
  });
  const scoreResult = calculateTotalScore(factors, weights, {
    isArtificial: isArtificialActive,
    artificialNote
  });

  return {
    resort,
    current: {
      freshSnow12h: Math.round(freshSnow12h * 10) / 10,
      snowDepthCm,
      openMeteoSnowDepthCm,
      temp,
      windSpeed,
      windGust,
      weatherCode,
      weatherInfo: factors.weatherInfo,
      time: new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }),
      isArtificial: isArtificialActive,
      artificialNote,
      isFallback: !!meta.isFallback
    },
    factors,
    scoreResult,
    next24Hours,
    dailyForecast
  };
};

// 万が一のオフライン用フォールバック
function generateMockWeather(resort) {
  const times = [];
  const temps = [];
  const snowfalls = [];
  const snowDepths = [];
  const weatherCodes = [];
  const windSpeeds = [];
  const windGusts = [];

  const nowMonth = new Date().getMonth() + 1;
  const isWinter = nowMonth >= 12 || nowMonth <= 3;
  const isLateFall = nowMonth === 11;
  const baseSnowDepth = isWinter ? (resort.region === 'hokkaido' ? 1.6 : 1.1) : (isLateFall ? 0.05 : 0);
  const baseTemp = isWinter ? -6 : nowMonth === 10 ? 4 : nowMonth === 11 ? -1 : 12;

  for (let i = 0; i < 48; i++) {
    const d = new Date();
    d.setHours(d.getHours() + i);
    times.push(d.toISOString());
    temps.push(baseTemp + Math.sin(i / 4) * 3);
    snowfalls.push(isWinter ? (i % 4 === 0 ? 1.2 : 0) : 0);
    snowDepths.push(baseSnowDepth);
    weatherCodes.push(isWinter ? 71 : 2);
    windSpeeds.push(3.5 + Math.cos(i / 3) * 1.5);
    windGusts.push(6.0);
  }

  return {
    hourly: {
      time: times,
      temperature_2m: temps,
      snowfall: snowfalls,
      snow_depth: snowDepths,
      weather_code: weatherCodes,
      wind_speed_10m: windSpeeds,
      wind_gusts_10m: windGusts
    },
    daily: {
      time: [0, 1, 2, 3, 4, 5, 6].map(offset => {
        const d = new Date();
        d.setDate(d.getDate() + offset);
        return d.toISOString().split('T')[0];
      }),
      weather_code: [73, 71, 1, 75, 2, 0, 71],
      temperature_2m_max: [-2, -1, 1, -3, 0, 2, -1],
      temperature_2m_min: [-8, -7, -5, -10, -6, -4, -7],
      snowfall_sum: [12, 6, 0, 20, 2, 0, 5],
      wind_speed_10m_max: [5, 4, 3, 9, 4, 3, 5]
    }
  };
}
