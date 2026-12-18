import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { REGIONS, RESORTS } from './data/resorts';
import { PRESETS } from './utils/scoring';
import { fetchAllResortsWeather, rescoreCachedResorts, getResortViewForDay } from './utils/weatherApi';
import { Navbar } from './components/Navbar';
import { ResortCard } from './components/ResortCard';
import { DetailModal } from './components/DetailModal';
import { WeightSettingsModal } from './components/WeightSettingsModal';
import { ScoreGauge } from './components/ScoreGauge';
import { WeatherIcon } from './components/WeatherIcon';
import { SkiMap } from './components/SkiMap';
import {
  Search,
  ArrowUpDown,
  Sparkles,
  Snowflake,
  Wind,
  Mountain,
  ChevronRight,
  Sliders,
  Filter,
  MapPin,
  LayoutGrid,
  Calendar
} from 'lucide-react';

const STORAGE_KEY = 'ski_the_day_weights_v1';
const MAJOR_RESORTS = RESORTS.filter((r) => !r.id.startsWith('surfsnow-'));

export default function App() {
  const [viewMode, setViewMode] = useState('grid'); // 'grid' | 'map'
  // 重み設定
  const [weights, setWeights] = useState(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return PRESETS[0].weights;
  });

  const [resortDataList, setResortDataList] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingAll, setLoadingAll] = useState(false);
  const [selectedRegion, setSelectedRegion] = useState('all');
  const [selectedDayIndex, setSelectedDayIndex] = useState(0); // 0 = 現在・今日（実測新雪）, 1..6 = 予報（予測降雪）
  const [sortBy, setSortBy] = useState('score'); // 'score' | 'freshSnow' | 'snowDepth' | 'wind' | 'temp'
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedResortData, setSelectedResortData] = useState(null);
  const [showWeightModal, setShowWeightModal] = useState(false);
  const [lastUpdated, setLastUpdated] = useState('');

  const abortControllerRef = useRef(null);
  const runIdRef = useRef(0);
  const loadedIdsRef = useRef(new Set());
  const weightsRef = useRef(weights);
  weightsRef.current = weights;

  const mergeResortItems = useCallback((items) => {
    if (!items || items.length === 0) return;
    setResortDataList((prev) => {
      const map = new Map(prev.map((item) => [item.resort.id, item]));
      items.forEach((item) => {
        if (item?.resort?.id) {
          map.set(item.resort.id, item);
          loadedIdsRef.current.add(item.resort.id);
        }
      });
      return Array.from(map.values());
    });
  }, []);

  // 対象スキー場群を安全にフェッチ（チャンク完了ごとに即時画面反映・タイムアウト保証）
  const fetchTargets = useCallback(async (targetResorts, currentWeights, opts = {}) => {
    const { forceRefresh = false, showSkeleton = false, isAllBatch = false } = opts;
    if (!targetResorts || targetResorts.length === 0) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    // 進行中の古いリクエストをキャンセルして多重通信・詰まりを防止
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const runId = ++runIdRef.current;

    if (showSkeleton) setLoading(true);
    setRefreshing(true);
    if (isAllBatch) setLoadingAll(true);

    try {
      await fetchAllResortsWeather(targetResorts, currentWeights, {
        forceRefresh,
        signal: controller.signal,
        onChunkLoaded: (chunkItems) => {
          if (runId !== runIdRef.current) return;
          mergeResortItems(chunkItems);
          setLoading(false);
          setLastUpdated(new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }));
        }
      });
    } catch (err) {
      if (err?.name !== 'AbortError') {
        console.error('Error fetching resort data:', err);
      }
    } finally {
      if (runId === runIdRef.current) {
        setLoading(false);
        setRefreshing(false);
        setLoadingAll(false);
      }
    }
  }, [mergeResortItems]);

  // アンマウント時のクリーンアップ
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // 初回マウント＆地域タブ切り替え時: 対象エリア（全エリア時は主要96件）の未取得分だけをオンデマンド取得
  useEffect(() => {
    const targetPool =
      selectedRegion === 'all'
        ? MAJOR_RESORTS
        : [...RESORTS.filter((r) => r.region === selectedRegion)].sort((a, b) => {
            const aMajor = !a.id.startsWith('surfsnow-') ? 0 : 1;
            const bMajor = !b.id.startsWith('surfsnow-') ? 0 : 1;
            return aMajor - bMajor;
          });

    const missing = targetPool.filter((r) => !loadedIdsRef.current.has(r.id));
    if (missing.length > 0) {
      const hasAnyInPool = targetPool.some((r) => loadedIdsRef.current.has(r.id));
      fetchTargets(missing, weightsRef.current, { showSkeleton: !hasAnyInPool });
    } else {
      setLoading(false);
    }
  }, [selectedRegion, fetchTargets]);

  // 検索クエリ入力時: 全391件から該当する未取得スキー場をオンデマンド取得
  useEffect(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return;
    const timer = setTimeout(() => {
      const matchedMissing = RESORTS.filter(
        (r) =>
          !loadedIdsRef.current.has(r.id) &&
          (r.name.toLowerCase().includes(q) ||
            r.prefecture.toLowerCase().includes(q) ||
            r.areaName.toLowerCase().includes(q) ||
            r.tag.toLowerCase().includes(q))
      ).slice(0, 45);
      if (matchedMissing.length > 0) {
        fetchTargets(matchedMissing, weightsRef.current, { showSkeleton: false });
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery, fetchTargets]);

  // 手動更新ボタン: 選択中の地域（または主要スキー場）のみ最新取得
  const handleRefresh = () => {
    const targets =
      selectedRegion === 'all'
        ? MAJOR_RESORTS
        : RESORTS.filter((r) => r.region === selectedRegion);
    fetchTargets(targets, weights, { forceRefresh: true, showSkeleton: false });
  };

  // 全国全391件の残りローカルスキー場を読み込むボタン
  const handleLoadRemainingAll = () => {
    const remaining = RESORTS.filter((r) => !loadedIdsRef.current.has(r.id));
    if (remaining.length > 0) {
      fetchTargets(remaining, weights, { showSkeleton: false, isAllBatch: true });
    }
  };

  // 重み変更時: キャッシュから通信ゼロで即時再計算
  const handleSaveWeights = (newWeights) => {
    setWeights(newWeights);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(newWeights));
    } catch (e) {}
    const rescored = rescoreCachedResorts(RESORTS, newWeights);
    if (rescored.length > 0) {
      mergeResortItems(rescored);
    } else {
      const targets =
        selectedRegion === 'all'
          ? MAJOR_RESORTS
          : RESORTS.filter((r) => r.region === selectedRegion);
      fetchTargets(targets, newWeights, { showSkeleton: false });
    }
  };

  // 7日間の日程タブ候補（データ取得前でもローカル日付から即時生成）
  const forecastDayOptions = useMemo(() => {
    const sampleDaily = resortDataList.find((item) => item.dailyForecast?.length >= 7)?.dailyForecast;
    if (sampleDaily) {
      return sampleDaily.slice(0, 7).map((d, idx) => ({
        idx,
        date: d.date,
        dayName: d.dayName,
        dayOfWeek: d.dayOfWeek,
        shortLabel: idx === 0 ? '現在・今日' : idx === 1 ? '明日' : idx === 2 ? '明後日' : `${idx}日後`
      }));
    }
    const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
    return Array.from({ length: 7 }, (_, idx) => {
      const dt = new Date();
      dt.setDate(dt.getDate() + idx);
      const dayOfWeek = dt.getDay();
      return {
        idx,
        date: `${dt.getMonth() + 1}/${dt.getDate()}`,
        dayName: dayNames[dayOfWeek],
        dayOfWeek,
        shortLabel: idx === 0 ? '現在・今日' : idx === 1 ? '明日' : idx === 2 ? '明後日' : `${idx}日後`
      };
    });
  }, [resortDataList]);

  const activeDayOption = forecastDayOptions[selectedDayIndex] || forecastDayOptions[0];

  // 選択中の日程に応じたデータ変換（0=現在・実測新雪 / 1〜6=予報・予測降雪）
  const dayAdjustedResorts = useMemo(() => {
    return resortDataList.map((item) => getResortViewForDay(item, selectedDayIndex));
  }, [resortDataList, selectedDayIndex]);

  // フィルタリング & ソート
  const filteredAndSortedResorts = useMemo(() => {
    let list = [...dayAdjustedResorts];

    // 地域フィルター
    if (selectedRegion !== 'all') {
      list = list.filter((item) => item.resort.region === selectedRegion);
    }

    // 検索クエリ
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (item) =>
          item.resort.name.toLowerCase().includes(q) ||
          item.resort.prefecture.toLowerCase().includes(q) ||
          item.resort.areaName.toLowerCase().includes(q) ||
          item.resort.tag.toLowerCase().includes(q)
      );
    }

    // ソート
    list.sort((a, b) => {
      if (sortBy === 'score') {
        return b.scoreResult.score - a.scoreResult.score;
      }
      if (sortBy === 'freshSnow') {
        return b.current.freshSnow12h - a.current.freshSnow12h;
      }
      if (sortBy === 'snowDepth') {
        return b.current.snowDepthCm - a.current.snowDepthCm;
      }
      if (sortBy === 'wind') {
        return a.current.windSpeed - b.current.windSpeed; // 風が弱い順
      }
      if (sortBy === 'temp') {
        return a.current.temp - b.current.temp; // 気温が低い順（冷え込み順）
      }
      return 0;
    });

    return list;
  }, [dayAdjustedResorts, selectedRegion, sortBy, searchQuery]);

  // 選択日程のトップスキー場
  const topResort = useMemo(() => {
    if (!dayAdjustedResorts.length) return null;
    return [...dayAdjustedResorts].sort((a, b) => b.scoreResult.score - a.scoreResult.score)[0];
  }, [dayAdjustedResorts]);

  return (
    <div className="min-h-screen bg-slate-100 text-slate-800 pb-20 selection:bg-sky-500 selection:text-white">
      {/* ナビゲーションバー */}
      <Navbar
        weights={weights}
        onOpenWeights={() => setShowWeightModal(true)}
        onRefresh={handleRefresh}
        isRefreshing={refreshing}
        lastUpdated={lastUpdated}
      />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-5 space-y-6">
        {/* 日程セレクターバー: 現在(実測新雪)〜6日先予報(予測降雪) */}
        <section className="bg-white rounded-2xl border border-slate-200 shadow-sm p-3 sm:p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
              <Calendar className="w-4 h-4 text-sky-600" />
              <span>滑走日・予報日を選択</span>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
                selectedDayIndex === 0
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-sky-50 text-sky-700 border-sky-200'
              }`}
            >
              <Snowflake className="w-3 h-3" />
              {selectedDayIndex === 0
                ? '現在・実況：実際の新雪量（直近12h）でスコア算出'
                : `${activeDayOption.date}(${activeDayOption.dayName}) 予報：予測降雪量でスコア算出`}
            </span>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none">
            {forecastDayOptions.map((opt) => {
              const active = selectedDayIndex === opt.idx;
              const isSat = opt.dayOfWeek === 6;
              const isSun = opt.dayOfWeek === 0;
              return (
                <button
                  key={opt.idx}
                  onClick={() => setSelectedDayIndex(opt.idx)}
                  className={`flex flex-col items-center justify-center min-w-[78px] sm:min-w-[92px] px-3 py-2 rounded-xl border transition-all flex-shrink-0 ${
                    active
                      ? 'bg-sky-600 text-white border-sky-600 shadow-md shadow-sky-500/20'
                      : 'bg-slate-50 hover:bg-sky-50/70 text-slate-700 border-slate-200'
                  }`}
                >
                  <span
                    className={`text-[10px] font-bold leading-none mb-1 ${
                      active
                        ? 'text-sky-100'
                        : opt.idx === 0
                        ? 'text-emerald-600'
                        : 'text-slate-400'
                    }`}
                  >
                    {opt.shortLabel}
                  </span>
                  <span className="text-xs sm:text-sm font-black font-outfit leading-tight">
                    {opt.date}
                    <span
                      className={`ml-0.5 text-[11px] ${
                        active
                          ? 'text-white'
                          : isSun
                          ? 'text-rose-500'
                          : isSat
                          ? 'text-sky-600'
                          : 'text-slate-500'
                      }`}
                    >
                      ({opt.dayName})
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* ヒーローセクション: 明るいスノーホワイト＆スカイブルー */}
        {topResort && (
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-white via-sky-50/70 to-white border border-sky-200/90 p-6 sm:p-8 shadow-xl backdrop-blur-xl">
            {/* 背景装飾 */}
            <div className="absolute top-0 right-1/4 w-96 h-96 bg-sky-400/10 rounded-full blur-3xl pointer-events-none" />

            <div className="relative z-10 flex flex-col lg:flex-row items-center justify-between gap-6">
              <div className="space-y-3 max-w-xl text-center lg:text-left">
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-sky-100 border border-sky-300 text-sky-700 text-xs font-black tracking-wider uppercase">
                  <Sparkles className="w-3.5 h-3.5 text-sky-600" />
                  {selectedDayIndex === 0
                    ? '本日の全国最高スコア（現在・実況）'
                    : `${activeDayOption.date}(${activeDayOption.dayName}) 予報の全国最高スコア`}
                </div>

                <h2 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight">
                  {topResort.resort.name}
                </h2>

                <div className="flex items-center justify-center lg:justify-start gap-2 text-xs text-slate-600 font-medium">
                  <span className="font-semibold text-sky-700">{topResort.resort.prefecture}</span>
                  <span>•</span>
                  <span>{topResort.resort.areaName}</span>
                  <span>•</span>
                  <span>標高 {topResort.resort.baseElevation}m〜{topResort.resort.topElevation}m</span>
                </div>

                <p className="text-sm text-slate-700 leading-relaxed pt-1">
                  {topResort.scoreResult.badge.comment}
                </p>

                {/* 主要データ */}
                <div className="flex flex-wrap items-center justify-center lg:justify-start gap-4 pt-2 text-xs">
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-200/90 shadow-sm">
                    <Snowflake className="w-4 h-4 text-sky-600" />
                    <span className="text-slate-600">
                      {topResort.current.isForecast ? '予測降雪: ' : '12h新雪: '}
                    </span>
                    <strong className="text-sky-700 font-bold font-outfit">+{topResort.current.freshSnow12h}cm</strong>
                  </div>
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-200/90 shadow-sm">
                    <Mountain className="w-4 h-4 text-indigo-600" />
                    <span className="text-slate-600">
                      {topResort.current.isForecast ? '予測積雪: ' : '積雪: '}
                    </span>
                    <strong className="text-slate-900 font-bold font-outfit">{topResort.current.snowDepthCm}cm</strong>
                  </div>
                  <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-200/90 shadow-sm">
                    <Wind className="w-4 h-4 text-sky-600" />
                    <span className="text-slate-600">風速: </span>
                    <strong className="text-slate-900 font-bold font-outfit">{topResort.current.windSpeed}m/s</strong>
                  </div>
                </div>
              </div>

              {/* 巨大スコアサークル */}
              <div className="flex items-center gap-6 bg-white/95 p-6 rounded-3xl border border-sky-200 shadow-lg">
                <ScoreGauge
                  score={topResort.scoreResult.score}
                  size={140}
                  strokeWidth={12}
                  badge={topResort.scoreResult.badge}
                />
                <div className="space-y-2 text-center sm:text-left">
                  <div
                    className="px-3 py-1 rounded-lg text-xs font-black uppercase tracking-widest border inline-block"
                    style={{
                      backgroundColor: topResort.scoreResult.badge.bgLight,
                      color: topResort.scoreResult.badge.color,
                      borderColor: topResort.scoreResult.badge.color + '40'
                    }}
                  >
                    {topResort.scoreResult.badge.level}
                  </div>
                  <div className="text-lg font-bold text-slate-900">
                    {topResort.scoreResult.badge.title}
                  </div>
                  <button
                    onClick={() => setSelectedResortData(topResort)}
                    className="flex items-center gap-1 text-xs font-bold text-sky-600 hover:text-sky-800 transition-colors pt-1"
                  >
                    詳細レポートを見る
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* コントロールバー: エリア選択 / ソート / 検索 */}
        <div className="space-y-4">
          {/* 地域セレクタータブ */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-2 scrollbar-none">
            {REGIONS.map((reg) => {
              const active = selectedRegion === reg.id;
              return (
                <button
                  key={reg.id}
                  onClick={() => setSelectedRegion(reg.id)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                    active
                      ? 'bg-sky-500 text-white shadow-md shadow-sky-500/20 scale-102'
                      : 'bg-white text-slate-600 hover:text-slate-900 hover:bg-slate-50 border border-slate-200 shadow-sm'
                  }`}
                >
                  {reg.name}
                </button>
              );
            })}
          </div>

          {/* 検索・ソート */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-white p-3 rounded-2xl border border-slate-200 shadow-sm backdrop-blur-md">
            {/* 検索入力 */}
            <div className="relative flex-1">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                placeholder="スキー場名・県名・地域名で絞り込み..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-sky-500 focus:bg-white transition-colors"
              />
            </div>

            {/* 表示モード切替 & ソートセレクター */}
            <div className="flex items-center gap-2">
              {/* ビュー切替ボタン */}
              <div className="flex items-center bg-slate-100 p-1 rounded-xl border border-slate-200">
                <button
                  onClick={() => setViewMode('grid')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                    viewMode === 'grid'
                      ? 'bg-sky-500 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" />
                  カード
                </button>
                <button
                  onClick={() => setViewMode('map')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                    viewMode === 'map'
                      ? 'bg-sky-500 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <MapPin className="w-3.5 h-3.5" />
                  マップ
                </button>
              </div>

              <span className="text-xs text-slate-500 hidden md:flex items-center gap-1 whitespace-nowrap pl-1 font-medium">
                <ArrowUpDown className="w-3.5 h-3.5 text-sky-600" />
                並び順:
              </span>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                className="bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-700 py-2 px-3 rounded-xl focus:outline-none focus:border-sky-500 cursor-pointer shadow-sm"
              >
                <option value="score">🏆 総合スコア順 (おすすめ)</option>
                <option value="freshSnow">
                  {selectedDayIndex === 0 ? '❄️ 12h新雪量順 (実況)' : '❄️ 予測降雪量順 (予報)'}
                </option>
                <option value="snowDepth">🏔️ 積雪深順</option>
                <option value="temp">🌡️ 気温が低い順 (冷え込み)</option>
                <option value="wind">💨 風が穏やかな順</option>
              </select>
            </div>
          </div>
        </div>

        {/* メインビュー: マップ または カードグリッド */}
        {viewMode === 'map' ? (
          <div className="space-y-4">
            <SkiMap
              resortsData={filteredAndSortedResorts}
              onSelectResort={(d) => setSelectedResortData(d)}
            />
          </div>
        ) : (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 mb-4 px-1">
              <span>
                該当スキー場: <strong className="text-slate-800 font-bold">{filteredAndSortedResorts.length}</strong> 件
                {selectedRegion === 'all' && !searchQuery.trim() && resortDataList.length < RESORTS.length && (
                  <span className="ml-1.5 text-slate-400">
                    （全国登録 {RESORTS.length} 件中・主要ゲレンデ優先表示）
                  </span>
                )}
              </span>
              <span className="text-[11px] text-slate-400">
                ※カードをクリックすると時間別グラフと7日間予測を表示
              </span>
            </div>

            {loading ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <div
                    key={i}
                    className="h-72 rounded-2xl bg-white border border-slate-200 animate-pulse p-6 flex flex-col justify-between shadow-sm"
                  >
                    <div className="space-y-3">
                      <div className="h-4 bg-slate-100 rounded w-1/3" />
                      <div className="h-6 bg-slate-200 rounded w-2/3" />
                    </div>
                    <div className="h-20 bg-slate-100 rounded-xl" />
                    <div className="h-8 bg-slate-100 rounded-xl" />
                  </div>
                ))}
              </div>
            ) : filteredAndSortedResorts.length > 0 ? (
              <div className="space-y-6">
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                  {filteredAndSortedResorts.map((item) => (
                    <ResortCard
                      key={item.resort.id}
                      data={item}
                      onSelect={(d) => setSelectedResortData(d)}
                    />
                  ))}
                </div>

                {selectedRegion === 'all' && !searchQuery.trim() && resortDataList.length < RESORTS.length && (
                  <div className="flex flex-col items-center gap-2 pt-2">
                    <button
                      onClick={handleLoadRemainingAll}
                      disabled={loadingAll || refreshing}
                      className="px-6 py-3 rounded-2xl bg-white hover:bg-sky-50 text-sky-700 font-bold text-xs border border-sky-200 shadow-sm transition-all disabled:opacity-50"
                    >
                      {loadingAll
                        ? `全国スキー場を読み込み中... (${resortDataList.length} / ${RESORTS.length} 件)`
                        : `全国のローカルスキー場もすべて読み込む（残り ${RESORTS.length - resortDataList.length} 件）`}
                    </button>
                    <p className="text-[11px] text-slate-400">
                      ※地域タブを選ぶか検索すると、対象エリアの全スキー場を自動で取得します
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-center py-16 bg-white border border-slate-200 rounded-3xl shadow-sm">
                <Snowflake className="w-12 h-12 text-slate-300 mx-auto mb-3" />
                <p className="text-sm font-bold text-slate-700">該当するスキー場が見つかりませんでした</p>
                <p className="text-xs text-slate-400 mt-1">検索キーワードまたは地域条件を変更してください</p>
              </div>
            )}
          </div>
        )}
      </main>

      {/* 詳細モーダル */}
      {selectedResortData && (
        <DetailModal
          data={selectedResortData}
          weights={weights}
          onClose={() => setSelectedResortData(null)}
        />
      )}

      {/* 重み調整モーダル */}
      {showWeightModal && (
        <WeightSettingsModal
          weights={weights}
          onSave={handleSaveWeights}
          onClose={() => setShowWeightModal(false)}
        />
      )}
    </div>
  );
}
