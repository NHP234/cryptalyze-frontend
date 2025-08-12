import { useEffect, useRef, useState, useCallback } from 'react';
import { createChart, ColorType } from 'lightweight-charts';
import type { IChartApi, UTCTimestamp, CandlestickData, HistogramData } from 'lightweight-charts';

const API_BASE = import.meta.env.VITE_API_BASE ?? 'http://localhost:8080';
const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Interval = typeof INTERVALS[number];
type Row = [number, number, number, number, number, number];

function intervalMs(interval: Interval): number {
  switch (interval) {
    case '1m': return 60_000;
    case '5m': return 300_000;
    case '15m': return 900_000;
    case '1h': return 3_600_000;
    case '4h': return 14_400_000;
    case '1d': return 86_400_000;
    default: return 60_000;
  }
}

async function fetchKlines(symbol: string, interval: Interval, limit = 2000): Promise<Row[]> {
  const step = intervalMs(interval);
  const to = Math.floor(Date.now() / step) * step;
  const from = to - limit * step;
  const url = `${API_BASE}/api/klines/query?symbol=${symbol}&interval=${interval}&from=${from}&to=${to}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
  return res.json();
}

export default function App() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ReturnType<IChartApi['addCandlestickSeries']> | null>(null);
  const volumeSeriesRef = useRef<ReturnType<IChartApi['addHistogramSeries']> | null>(null);
  const lastTimeRef = useRef<UTCTimestamp | null>(null);
  const didInitialFitRef = useRef<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);

  const [symbol, setSymbol] = useState<string>('BTCUSDT');
  const [interval, setInterval] = useState<Interval>('1h');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState<boolean>(true);

  // init chart
  useEffect(() => {
    if (!containerRef.current) return;

    const chart = createChart(containerRef.current, {
      height: 480,
      layout: { textColor: '#DDD', background: { type: ColorType.Solid, color: '#0E1116' } },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
      grid: { horzLines: { color: '#2B2E39' }, vertLines: { color: '#2B2E39' } },
    });
    chartRef.current = chart;

    const cs = chart.addCandlestickSeries({
      upColor: '#26a69a',
      downColor: '#ef5350',
      borderUpColor: '#26a69a',
      borderDownColor: '#ef5350',
      wickUpColor: '#26a69a',
      wickDownColor: '#ef5350',
    });
    const vs = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      color: '#4A90E2',
    });
    vs.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });

    candleSeriesRef.current = cs;
    volumeSeriesRef.current = vs;

    const resize = () => {
      if (!containerRef.current || !chartRef.current) return;
      const { clientWidth, clientHeight } = containerRef.current;
      chartRef.current.applyOptions({ width: clientWidth, height: clientHeight });
    };
    resize();
    window.addEventListener('resize', resize);

    return () => {
      window.removeEventListener('resize', resize);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
    };
  }, []);

  // full load (only on symbol/interval change or manual Reload)
  const load = useCallback(async () => {
    if (!candleSeriesRef.current || !volumeSeriesRef.current) return;
    setLoading(true);
    setError(null);
    try {
      const rows = await fetchKlines(symbol, interval, 2000);

      const candles: CandlestickData<UTCTimestamp>[] = rows.map(
        ([t, o, h, l, c]) => ({
          time: Math.floor(t / 1000) as UTCTimestamp,
          open: o, high: h, low: l, close: c,
        })
      );
      const volumes: HistogramData<UTCTimestamp>[] = rows.map(
        ([t, , , , , v]) => ({
          time: Math.floor(t / 1000) as UTCTimestamp,
          value: v,
        })
      );

      candleSeriesRef.current.setData(candles);
      volumeSeriesRef.current.setData(volumes);

      // giữ ổn định: chỉ scroll về cuối lần đầu tiên
      if (!didInitialFitRef.current) {
        chartRef.current?.timeScale().scrollToRealTime();
        didInitialFitRef.current = true;
      }

      lastTimeRef.current = candles.length ? candles[candles.length - 1].time : null;
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load data');
    } finally {
      setLoading(false);
    }
  }, [symbol, interval]);

  // append-only: nạp mới vào DB (nhẹ) rồi chỉ query phần tăng thêm và update()
  const appendNew = useCallback(async () => {
    if (!candleSeriesRef.current || !volumeSeriesRef.current) return;
    const step = intervalMs(interval);
    const to = Math.floor(Date.now() / step) * step;
    const last = lastTimeRef.current;
    if (last == null) return;

    const fromMs = (last * 1000) + step;
    if (fromMs > to) return;

    try {
      // nạp phần mới vào DB (ít nhất đủ 1-2 nến)
      await fetch(`${API_BASE}/api/klines/fetch?symbol=${symbol}&interval=${interval}&limit=2`, { method: 'POST' });

      const res = await fetch(`${API_BASE}/api/klines/query?symbol=${symbol}&interval=${interval}&from=${fromMs}&to=${to}`);
      if (!res.ok) return;
      const rows: Row[] = await res.json();

      for (const [t, o, h, l, c, v] of rows) {
        const time = Math.floor(t / 1000) as UTCTimestamp;
        candleSeriesRef.current.update({ time, open: o, high: h, low: l, close: c });
        volumeSeriesRef.current.update({ time, value: v });
        lastTimeRef.current = time;
      }
      // không fitContent → không giật; nếu đang ở cuối, giữ ổn định
    } catch {
      // ignore errors during append
    }
  }, [symbol, interval]);

  // initial load when symbol/interval changes
  useEffect(() => {
    didInitialFitRef.current = false; // cho phép scrollToRealTime một lần
    load();
  }, [load]);

  // aligned polling to candle boundary → ổn định, không giật
  useEffect(() => {
    if (!auto) return;
    const schedule = () => {
      const step = intervalMs(interval);
      const delay = step - (Date.now() % step) + 250; // trễ nhẹ để đảm bảo nến đóng
      pollTimerRef.current = window.setTimeout(async () => {
        await appendNew();
        schedule();
      }, delay) as unknown as number;
    };
    schedule();
    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [auto, appendNew, interval]);

  // manual actions
  const fetchRange = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const step = intervalMs(interval);
      const to = Math.floor(Date.now() / step) * step;
      const from = to - 2000 * step;
      const url = `${API_BASE}/api/klines/fetch-range?symbol=${symbol}&interval=${interval}&from=${from}&to=${to}`;
      const res = await fetch(url, { method: 'POST' });
      if (!res.ok) throw new Error(`fetch-range failed: ${res.status}`);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'fetch-range failed');
    } finally {
      setLoading(false);
    }
  }, [symbol, interval, load]);

  const fetchLatest = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const url = `${API_BASE}/api/klines/fetch?symbol=${symbol}&interval=${interval}&limit=2`;
      const res = await fetch(url, { method: 'POST' });
      if (!res.ok) throw new Error(`fetch failed: ${res.status}`);
      await appendNew(); // chỉ append phần tăng thêm, không setData
    } catch (e: any) {
      setError(e?.message ?? 'fetch failed');
    } finally {
      setLoading(false);
    }
  }, [symbol, interval, appendNew]);

  return (
    <div style={{ height: '100vh', display: 'grid', gridTemplateRows: 'auto 1fr' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: 12 }}>
        <input
          value={symbol}
          onChange={(e) => setSymbol(e.target.value.toUpperCase())}
          style={{ padding: '6px 10px' }}
          placeholder="Symbol (e.g., BTCUSDT)"
        />
        <select
          value={interval}
          onChange={(e) => setInterval(e.target.value as Interval)}
          style={{ padding: '6px 10px' }}
        >
          {INTERVALS.map((i) => (
            <option key={i} value={i}>{i}</option>
          ))}
        </select>
        <button onClick={load} disabled={loading} style={{ padding: '6px 10px' }}>
          {loading ? 'Loading...' : 'Reload'}
        </button>
        <button onClick={fetchRange} disabled={loading} style={{ padding: '6px 10px' }}>
          Seed 2000
        </button>
        <button onClick={fetchLatest} disabled={loading} style={{ padding: '6px 10px' }}>
          Fetch latest
        </button>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 8 }}>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          Auto (aligned to candle)
        </label>
        {error && <span style={{ color: '#ef5350' }}>{error}</span>}
      </div>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
    </div>
  );
}