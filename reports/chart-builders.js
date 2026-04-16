/**
 * reports/chart-builders.js — Chart.js configuration builders
 * Loaded by the browser UI at /reports/chart-builders.js
 * Exports window.ChartBuilders
 */
(function (global) {
  'use strict';

  const PALETTE = [
    '#4C9BE8', '#E8734C', '#6DBF7E', '#E8C84C', '#9B6DBF',
    '#4CC4E8', '#E84C7A', '#82BF4C', '#E84CBF', '#4CBFB5'
  ];

  function hex2rgba(hex, alpha) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  // Shared defaults injected into every config
  const BASE_OPTIONS = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 300 },
    plugins: {
      legend: { labels: { font: { family: 'Inter, system-ui, sans-serif', size: 12 } } },
      tooltip: { padding: 10, cornerRadius: 6 }
    }
  };

  function mergeOptions(...sources) {
    return sources.reduce((acc, src) => {
      for (const key of Object.keys(src)) {
        if (src[key] && typeof src[key] === 'object' && !Array.isArray(src[key])) {
          acc[key] = mergeOptions(acc[key] || {}, src[key]);
        } else {
          acc[key] = src[key];
        }
      }
      return acc;
    }, {});
  }

  // ── Bar (vertical & horizontal) ──────────────────────────────────────────

  function barConfig({ labels, values, title, horizontal = false }) {
    return {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: title,
          data: values,
          backgroundColor: labels.map((_, i) => hex2rgba(PALETTE[i % PALETTE.length], 0.8)),
          borderColor:      labels.map((_, i) => PALETTE[i % PALETTE.length]),
          borderWidth: 1,
          borderRadius: 3
        }]
      },
      options: mergeOptions(BASE_OPTIONS, {
        indexAxis: horizontal ? 'y' : 'x',
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { color: '#f0f0f0' } },
          y: { grid: { color: '#f0f0f0' }, beginAtZero: true }
        }
      })
    };
  }

  // ── Line / Area ──────────────────────────────────────────────────────────

  function lineConfig({ labels, values, title, fill = false }) {
    return {
      type: 'line',
      data: {
        labels,
        datasets: [{
          label: title,
          data: values,
          borderColor:     PALETTE[0],
          backgroundColor: fill ? hex2rgba(PALETTE[0], 0.15) : 'transparent',
          borderWidth: 2,
          tension: 0.35,
          pointRadius: labels.length > 60 ? 0 : 3,
          pointHoverRadius: 5,
          fill
        }]
      },
      options: mergeOptions(BASE_OPTIONS, {
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { color: '#f0f0f0' } },
          y: { grid: { color: '#f0f0f0' }, beginAtZero: true }
        }
      })
    };
  }

  // ── Pie / Doughnut ───────────────────────────────────────────────────────

  function pieConfig({ labels, values, doughnut = false }) {
    return {
      type: doughnut ? 'doughnut' : 'pie',
      data: {
        labels,
        datasets: [{
          data: values,
          backgroundColor: labels.map((_, i) => hex2rgba(PALETTE[i % PALETTE.length], 0.85)),
          borderColor: '#ffffff',
          borderWidth: 2
        }]
      },
      options: mergeOptions(BASE_OPTIONS, {
        plugins: { legend: { position: 'right' } },
        cutout: doughnut ? '55%' : undefined
      })
    };
  }

  // ── Stacked Bar ──────────────────────────────────────────────────────────

  function stackedBarConfig({ labels, series }) {
    // series: [{ name: string, values: number[] }]
    return {
      type: 'bar',
      data: {
        labels,
        datasets: series.map((s, i) => ({
          label: s.name,
          data: s.values,
          backgroundColor: hex2rgba(PALETTE[i % PALETTE.length], 0.82),
          borderColor:     PALETTE[i % PALETTE.length],
          borderWidth: 1,
          borderRadius: 2
        }))
      },
      options: mergeOptions(BASE_OPTIONS, {
        plugins: { legend: { position: 'top' } },
        scales: {
          x: { stacked: true, grid: { color: '#f0f0f0' } },
          y: { stacked: true, grid: { color: '#f0f0f0' }, beginAtZero: true }
        }
      })
    };
  }

  // ── Scatter ──────────────────────────────────────────────────────────────

  function scatterConfig({ points, xLabel, yLabel, title }) {
    // points: [{ x: number, y: number }]
    return {
      type: 'scatter',
      data: {
        datasets: [{
          label: title,
          data: points,
          backgroundColor: hex2rgba(PALETTE[0], 0.6),
          borderColor:     PALETTE[0],
          pointRadius: 4,
          pointHoverRadius: 6
        }]
      },
      options: mergeOptions(BASE_OPTIONS, {
        plugins: { legend: { display: false } },
        scales: {
          x: { title: { display: true, text: xLabel }, grid: { color: '#f0f0f0' } },
          y: { title: { display: true, text: yLabel }, grid: { color: '#f0f0f0' } }
        }
      })
    };
  }

  // ── Heatmap (matrix) ─────────────────────────────────────────────────────

  function heatmapConfig({ xLabels, yLabels, cells }) {
    // cells: [{ x: string, y: string, v: number }]
    const max = Math.max(...cells.map(c => c.v), 1);
    return {
      type: 'matrix',
      data: {
        datasets: [{
          label: 'Count',
          data: cells,
          backgroundColor(ctx) {
            const v   = ctx.dataset.data[ctx.dataIndex]?.v ?? 0;
            const t   = v / max;
            return hex2rgba(PALETTE[0], 0.1 + t * 0.85);
          },
          borderColor: '#ffffff',
          borderWidth: 2,
          width(ctx)  { const ca = ctx.chart.chartArea; return ca ? (ca.width  / xLabels.length) - 2 : 30; },
          height(ctx) { const ca = ctx.chart.chartArea; return ca ? (ca.height / yLabels.length) - 2 : 30; }
        }]
      },
      options: mergeOptions(BASE_OPTIONS, {
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: () => '',
              label: ctx => `${ctx.raw.x} / ${ctx.raw.y}: ${ctx.raw.v}`
            }
          }
        },
        scales: {
          x: { type: 'category', labels: xLabels, grid: { display: false }, ticks: { maxRotation: 45 } },
          y: { type: 'category', labels: yLabels, grid: { display: false } }
        }
      })
    };
  }

  // ── Public API ───────────────────────────────────────────────────────────

  global.ChartBuilders = {
    barConfig,
    lineConfig,
    pieConfig,
    stackedBarConfig,
    scatterConfig,
    heatmapConfig,
    PALETTE,
    hex2rgba
  };

})(window);
