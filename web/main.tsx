import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity,
  AlertCircle,
  ArrowUpRight,
  Bookmark,
  BookmarkPlus,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  FileCode2,
  FileJson,
  FolderOpen,
  History,
  Home,
  Image,
  Loader2,
  LogOut,
  PanelLeft,
  PanelLeftClose,
  Pause,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  ShieldOff,
  Timer,
  Trash2,
  Undo2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { Fault } from '../src/protocol.js';
import {
  call,
  logoutHostedSession,
  mount,
  mountHosted,
  onSessionExpired,
  type HostedMountHandle,
  type Summary,
  type View,
} from './client.js';
import { isAuthError, isHostedMode } from './hosted.js';

/* ==========================================================================
   Types
   ========================================================================== */

type TickerConfig = NonNullable<View['ticker']>;

interface RevisionEntry {
  revision: number;
  at: string;
  action: string;
  actor: string;
}

interface SnapshotEntry {
  label: string;
  snapshotId: string;
  at: string;
}

interface ToastItem {
  id: number;
  kind: 'info' | 'ok' | 'error';
  message: string;
}

interface BannerState {
  kind: 'error' | 'ok' | 'warn';
  message: string;
}

type InspectorTab = 'activity' | 'history' | 'ticker';

interface GraphPreset {
  id: string;
  title: string;
  formula: string;
  tags: string[];
  accentTag?: string;
  payload: Record<string, unknown>;
}

/* ==========================================================================
   Utilities
   ========================================================================== */

function parseSessionGraphId(pathname: string): string | null {
  const match = pathname.match(/^\/session\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (typeof err === 'string' && err.trim()) return err;
  return 'Request failed.';
}

function shortGraphId(graphId: string) {
  return graphId.slice(0, 12);
}

function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const dismissToast = useCallback(
    (id: number) => setToasts((prev) => prev.filter((t) => t.id !== id)),
    [],
  );
  const pushToast = useCallback(
    (kind: ToastItem['kind'], message: string, durationMs?: number) => {
      const id = ++seq.current;
      setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
      window.setTimeout(() => dismissToast(id), durationMs ?? (kind === 'error' ? 5600 : 3400));
    },
    [dismissToast],
  );
  return { toasts, dismissToast, pushToast };
}

function useGraphDeletion(
  setGraphs: React.Dispatch<React.SetStateAction<Summary[]>>,
  reload: () => Promise<void>,
  pushToast: ReturnType<typeof useToasts>['pushToast'],
  fallback: React.RefObject<HTMLButtonElement | null>,
  activeGraphId?: string,
) {
  const [deleteTarget, setDeleteTarget] = useState<Summary | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  function handleRequestDelete(graph: Summary) {
    setDeleteError(null);
    setDeleteTarget(graph);
  }
  function handleCloseDelete() {
    if (!deletingId) setDeleteTarget(null);
  }
  async function handleConfirmDelete() {
    if (!deleteTarget || deletingId) return;
    const { graphId, revision, title } = deleteTarget;
    setDeletingId(graphId);
    setDeleteError(null);
    try {
      const result = await call('delete_graph', { graphId, expectedRevision: revision, confirm: true });
      if (result.status !== 'applied' || result.deleted !== true || result.graphId !== graphId)
        throw new Error('The workspace did not confirm deletion.');
      const pending = result.cleanupPending === true;
      if (graphId === activeGraphId) {
        window.location.replace(pending ? '/#cleanup-pending' : '/#deleted');
        return;
      }
      setGraphs((list) => list.filter((g) => g.graphId !== graphId));
      setDeleteTarget(null);
      pushToast(
        pending ? 'info' : 'ok',
        'Deleted “' + title + '”.' + (pending ? ' Snapshot cleanup will retry at startup.' : ''),
      );
      requestAnimationFrame(() => fallback.current?.focus());
    } catch (err) {
      const code = err instanceof Fault ? err.code : '';
      if (code === 'REVISION_CONFLICT' || code === 'GRAPH_NOT_FOUND') {
        setDeleteTarget(null);
        pushToast(
          'error',
          code === 'REVISION_CONFLICT'
            ? 'The graph changed. Review its latest revision before deleting it.'
            : 'This graph has already been removed.',
        );
        await reload();
        requestAnimationFrame(() => fallback.current?.focus());
      } else setDeleteError(getErrorMessage(err));
    } finally {
      setDeletingId(null);
    }
  }
  return {
    deleteTarget,
    deletingId,
    deleteError,
    handleRequestDelete,
    handleCloseDelete,
    handleConfirmDelete,
  };
}

function extractResultError(res: Record<string, unknown>): string | null {
  const status = typeof res.status === 'string' ? res.status : '';
  if (status === 'error' || status === 'rolled_back') {
    const msg =
      typeof res.message === 'string' && res.message.trim()
        ? res.message
        : status === 'rolled_back'
          ? 'Operation rolled back due to expression errors.'
          : 'Operation failed.';
    return msg;
  }
  return null;
}

function safeNavigate(url: unknown, fallbackGraphId?: unknown): void {
  if (typeof url === 'string' && url.trim()) {
    try {
      const resolved = new URL(url, window.location.origin);
      if (resolved.origin === window.location.origin) {
        window.location.assign(resolved.pathname + resolved.search + resolved.hash);
        return;
      }
    } catch {
      // fall through to fallback
    }
  }
  if (typeof fallbackGraphId === 'string' && fallbackGraphId.trim()) {
    window.location.assign(`/session/${encodeURIComponent(fallbackGraphId)}`);
  }
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'graph';
}

function triggerDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function decodeBase64ToBlob(raw: string, mimeType: string): Blob {
  const dataPrefixMatch = raw.match(/^data:[^;]+;base64,(.+)$/s);
  const cleaned = (dataPrefixMatch ? dataPrefixMatch[1] : raw).replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatShortDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const sameDay = date.toDateString() === new Date().toDateString();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusPillTone(status: string): 'is-live' | 'is-ok' | 'is-warn' | 'is-error' | 'is-slate' {
  const normalized = status.toLowerCase();
  if (
    normalized === 'applied' ||
    normalized === 'ok' ||
    normalized === 'committed' ||
    normalized === 'valid'
  ) {
    return 'is-ok';
  }
  if (normalized === 'ready' || normalized === 'live') return 'is-live';
  if (
    normalized === 'error' ||
    normalized === 'rolled_back' ||
    normalized === 'rejected' ||
    normalized === 'uncertain' ||
    normalized === 'disconnected'
  ) {
    return 'is-error';
  }
  if (normalized === 'executing' || normalized === 'attaching' || normalized === 'pending') {
    return 'is-warn';
  }
  return 'is-slate';
}

function summarizeValidation(res: Record<string, unknown>): BannerState {
  const errorMessages: string[] = [];
  if (Array.isArray(res.diagnostics)) {
    for (const item of res.diagnostics) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const isErr = rec.isError === true || rec.severity === 'error';
        if (isErr || (rec.isError === undefined && rec.severity === undefined)) {
          const id =
            typeof rec.id === 'string'
              ? rec.id
              : typeof rec.expressionId === 'string'
                ? rec.expressionId
                : '';
          const msg =
            typeof rec.message === 'string'
              ? rec.message
              : typeof rec.errorMessage === 'string'
                ? rec.errorMessage
                : 'Expression error';
          errorMessages.push(id ? `${id}: ${msg}` : msg);
        }
      }
    }
  } else if (res.analysis && typeof res.analysis === 'object') {
    for (const [id, entry] of Object.entries(res.analysis as Record<string, unknown>)) {
      if (entry && typeof entry === 'object' && (entry as Record<string, unknown>).isError === true) {
        const msg = (entry as Record<string, unknown>).errorMessage;
        errorMessages.push(`${id}: ${typeof msg === 'string' && msg ? msg : 'Expression error'}`);
      }
    }
  } else if (Array.isArray(res.errors)) {
    for (const item of res.errors) {
      if (typeof item === 'string') errorMessages.push(item);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const msg =
          typeof rec.message === 'string'
            ? rec.message
            : typeof rec.errorMessage === 'string'
              ? rec.errorMessage
              : 'Error';
        errorMessages.push(msg);
      }
    }
  }

  if (errorMessages.length > 0) {
    const preview = errorMessages.slice(0, 2).join(' · ');
    const more = errorMessages.length > 2 ? ` (+${errorMessages.length - 2} more)` : '';
    return {
      kind: 'error',
      message: `${errorMessages.length} expression issue${errorMessages.length === 1 ? '' : 's'}: ${preview}${more}`,
    };
  }
  const msg =
    typeof res.message === 'string' && res.message.trim()
      ? res.message
      : 'Graph validated with no expression errors.';
  return { kind: 'ok', message: msg };
}

function normalizeImportDocument(parsed: unknown): Record<string, unknown> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON file must contain an object.');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schemaVersion === '1.0' &&
    obj.spec &&
    typeof obj.spec === 'object' &&
    !Array.isArray(obj.spec)
  ) {
    return obj;
  }
  if (obj.schemaVersion === '1.0' && Array.isArray(obj.expressions)) {
    return {
      schemaVersion: '1.0',
      spec: obj,
      title: typeof obj.title === 'string' ? obj.title : undefined,
      description: typeof obj.description === 'string' ? obj.description : undefined,
    };
  }
  throw new Error('Expected a schemaVersion "1.0" graph export document or GraphSpec.');
}

function isSummaryList(value: unknown): value is Summary[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).graphId === 'string' &&
        typeof (item as Record<string, unknown>).title === 'string' &&
        typeof (item as Record<string, unknown>).revision === 'number' &&
        typeof (item as Record<string, unknown>).live === 'boolean',
    )
  );
}

function isRevisionList(value: unknown): value is RevisionEntry[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).revision === 'number' &&
        typeof (item as Record<string, unknown>).at === 'string' &&
        typeof (item as Record<string, unknown>).action === 'string' &&
        typeof (item as Record<string, unknown>).actor === 'string',
    )
  );
}

function isSnapshotList(value: unknown): value is SnapshotEntry[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).label === 'string' &&
        typeof (item as Record<string, unknown>).snapshotId === 'string' &&
        typeof (item as Record<string, unknown>).at === 'string',
    )
  );
}

/* ==========================================================================
   Example Presets (authentic Desmos LaTeX + verified schema shapes)
   ========================================================================== */

const GRAPH_PRESETS: GraphPreset[] = [
  {
    id: 'damped-oscillator',
    title: 'Damped harmonic oscillator',
    formula: 'x(t) = A e^(-γt) cos(ωt)',
    tags: ['Sliders', 'Action'],
    accentTag: 'Ticker',
    payload: {
      title: 'Damped harmonic oscillator',
      description: 'Exponentially damped cosine wave with envelope curves and ticker animation.',
      viewport: { left: -1, right: 16, bottom: -4.5, top: 4.5 },
      settings: { showGrid: true, angleMode: 'radians', xAxisLabel: 't', yAxisLabel: 'x(t)' },
      ticker: {
        handlerLatex: 't\\to\\left\\{t<16:t+0.04,0\\right\\}',
        minStepLatex: '30',
        playing: false,
        open: true,
      },
      expressions: [
        {
          id: 'param_t',
          type: 'expression',
          latex: 't=0',
          sliderBounds: { min: '0', max: '16', step: '0.02' },
        },
        {
          id: 'param_A',
          type: 'expression',
          latex: 'A=3',
          sliderBounds: { min: '0.5', max: '5', step: '0.1' },
        },
        {
          id: 'param_gamma',
          type: 'expression',
          latex: '\\gamma=0.22',
          sliderBounds: { min: '0', max: '1', step: '0.02' },
        },
        {
          id: 'param_omega',
          type: 'expression',
          latex: '\\omega=2.6',
          sliderBounds: { min: '0.5', max: '6', step: '0.1' },
        },
        {
          id: 'wave',
          type: 'expression',
          latex: 'y=Ae^{-\\gamma x}\\cos(\\omega x)\\left\\{x\\ge0\\right\\}',
          color: '#0f766e',
        },
        {
          id: 'env_pos',
          type: 'expression',
          latex: 'y=Ae^{-\\gamma x}\\left\\{x\\ge0\\right\\}',
          color: '#94a3b8',
        },
        {
          id: 'env_neg',
          type: 'expression',
          latex: 'y=-Ae^{-\\gamma x}\\left\\{x\\ge0\\right\\}',
          color: '#94a3b8',
        },
        {
          id: 'mass_pt',
          type: 'expression',
          latex: '\\left(t,Ae^{-\\gamma t}\\cos(\\omega t)\\right)',
          color: '#0f766e',
          label: 'm(t)',
          showLabel: true,
        },
      ],
    },
  },
  {
    id: 'projectile-motion',
    title: 'Projectile motion',
    formula: 'r(t) = (v₀ cos α · t, v₀ sin α · t − ½gt²)',
    tags: ['Parametric', 'Degrees'],
    accentTag: 'Ticker',
    payload: {
      title: 'Projectile motion',
      description: 'Ideal parabolic launch trajectory parameterized by launch speed and angle.',
      viewport: { left: -2, right: 38, bottom: -2.5, top: 20 },
      settings: { showGrid: true, angleMode: 'degrees', xAxisLabel: 'x (m)', yAxisLabel: 'y (m)' },
      ticker: {
        handlerLatex: 't_0\\to\\left\\{t_0<t_f:t_0+0.03,0\\right\\}',
        minStepLatex: '30',
        playing: false,
        open: true,
      },
      expressions: [
        {
          id: 'v0',
          type: 'expression',
          latex: 'v_0=18',
          sliderBounds: { min: '5', max: '30', step: '0.5' },
        },
        {
          id: 'theta',
          type: 'expression',
          latex: '\\alpha=48',
          sliderBounds: { min: '5', max: '85', step: '1' },
        },
        {
          id: 'g',
          type: 'expression',
          latex: 'g=9.8',
          sliderBounds: { min: '1.6', max: '20', step: '0.1' },
        },
        { id: 'tf', type: 'expression', latex: 't_f=\\frac{2v_0\\sin(\\alpha)}{g}' },
        {
          id: 't0',
          type: 'expression',
          latex: 't_0=0.8',
          sliderBounds: { min: '0', max: '6', step: '0.02' },
        },
        {
          id: 'trajectory',
          type: 'expression',
          latex: '\\left(v_0\\cos(\\alpha)t_f t,v_0\\sin(\\alpha)t_f t-0.5g(t_f t)^2\\right)',
          parametricDomain: { min: '0', max: '1' },
          color: '#0f766e',
        },
        {
          id: 'projectile',
          type: 'expression',
          latex: '\\left(v_0\\cos(\\alpha)t_0,v_0\\sin(\\alpha)t_0-0.5gt_0^2\\right)',
          color: '#b45309',
        },
        {
          id: 'ground',
          type: 'expression',
          latex: 'y=0\\left\\{0\\le x\\le v_0\\cos(\\alpha)t_f\\right\\}',
          color: '#64748b',
        },
      ],
    },
  },
  {
    id: 'fourier-square',
    title: 'Fourier square wave',
    formula: 'f(x) = (4/π) Σ sin((2k+1)x) / (2k+1)',
    tags: ['Summation', 'Sliders'],
    accentTag: 'Series',
    payload: {
      title: 'Fourier square wave',
      description: 'Odd-harmonic partial sum converging toward a unit square wave.',
      viewport: { left: -6.5, right: 6.5, bottom: -1.8, top: 1.8 },
      settings: { showGrid: true, angleMode: 'radians', xAxisLabel: 'x', yAxisLabel: 'f(x)' },
      expressions: [
        {
          id: 'harmonics',
          type: 'expression',
          latex: 'N=5',
          sliderBounds: { min: '1', max: '25', step: '1' },
        },
        {
          id: 'fourier_fn',
          type: 'expression',
          latex: 'f(x)=\\frac{4}{\\pi}\\sum_{k=0}^{N-1}\\frac{\\sin((2k+1)x)}{2k+1}',
          color: '#0f766e',
        },
        {
          id: 'target_wave',
          type: 'expression',
          latex: 'y=\\operatorname{sign}(\\sin(x))',
          color: '#94a3b8',
        },
      ],
    },
  },
  {
    id: 'normal-distribution',
    title: 'Normal distribution',
    formula: 'P = ∫[a, b] p(x; μ, σ) dx',
    tags: ['Integral', 'Sliders'],
    accentTag: 'Probability',
    payload: {
      title: 'Normal distribution',
      description: 'Gaussian probability density with shaded interval and definite integral.',
      viewport: { left: -4.8, right: 4.8, bottom: -0.08, top: 0.52 },
      settings: { showGrid: true, angleMode: 'radians', xAxisLabel: 'x', yAxisLabel: 'p(x)' },
      expressions: [
        {
          id: 'mu',
          type: 'expression',
          latex: '\\mu=0',
          sliderBounds: { min: '-4', max: '4', step: '0.1' },
        },
        {
          id: 'sigma',
          type: 'expression',
          latex: '\\sigma=1',
          sliderBounds: { min: '0.3', max: '3', step: '0.05' },
        },
        {
          id: 'bound_a',
          type: 'expression',
          latex: 'a=-1',
          sliderBounds: { min: '-5', max: '5', step: '0.1' },
        },
        {
          id: 'bound_b',
          type: 'expression',
          latex: 'b=1',
          sliderBounds: { min: '-5', max: '5', step: '0.1' },
        },
        {
          id: 'pdf',
          type: 'expression',
          latex:
            'p(x)=\\frac{1}{\\sigma\\sqrt{2\\pi}}e^{-\\frac{1}{2}\\left(\\frac{x-\\mu}{\\sigma}\\right)^2}',
          color: '#0f766e',
        },
        {
          id: 'shaded',
          type: 'expression',
          latex: '0\\le y\\le p(x)\\left\\{a\\le x\\le b\\right\\}',
          color: '#0f766e',
        },
        { id: 'prob', type: 'expression', latex: 'P=\\int_{a}^{b}p(x)dx' },
      ],
    },
  },
  {
    id: 'polar-rose',
    title: 'Polar rose curve',
    formula: 'r = a cos(kθ), θ ∈ [0, 2π]',
    tags: ['Sliders', 'Geometry'],
    accentTag: 'Polar',
    payload: {
      title: 'Polar rose curve',
      description: 'Symmetric polar harmonic curve inside a bounding circle of radius a.',
      viewport: { left: -5, right: 5, bottom: -4, top: 4 },
      settings: { showGrid: true, angleMode: 'radians' },
      expressions: [
        {
          id: 'petals',
          type: 'expression',
          latex: 'k=5',
          sliderBounds: { min: '1', max: '12', step: '1' },
        },
        {
          id: 'radius',
          type: 'expression',
          latex: 'a=3',
          sliderBounds: { min: '0.5', max: '5', step: '0.1' },
        },
        {
          id: 'rose_curve',
          type: 'expression',
          latex: 'r=a\\cos(k\\theta)',
          polarDomain: { min: '0', max: '2\\pi' },
          color: '#0f766e',
        },
        {
          id: 'envelope',
          type: 'expression',
          latex: 'r=a',
          polarDomain: { min: '0', max: '2\\pi' },
          color: '#94a3b8',
        },
      ],
    },
  },
  {
    id: 'linear-regression',
    title: 'Table & linear regression',
    formula: 'y₁ ~ m x₁ + b',
    tags: ['Least squares', 'Data'],
    accentTag: 'Table',
    payload: {
      title: 'Table & linear regression',
      description: 'Editable sample measurements with live ordinary least-squares fit.',
      viewport: { left: -1, right: 7.5, bottom: -1, top: 13.5 },
      settings: { showGrid: true, angleMode: 'radians', xAxisLabel: 'x', yAxisLabel: 'y' },
      expressions: [
        {
          id: 'note_reg',
          type: 'text',
          text: 'Edit table values to recompute the least-squares fit.',
        },
        {
          id: 'data_table',
          type: 'table',
          columns: [
            { latex: 'x_1', values: ['0', '1', '2', '3', '4', '5', '6'] },
            {
              latex: 'y_1',
              values: ['1.2', '2.9', '4.1', '6.2', '7.8', '9.9', '11.4'],
              color: '#0f766e',
            },
          ],
        },
        {
          id: 'fit_line',
          type: 'expression',
          latex: 'y_1\\sim mx_1+b',
          color: '#0f766e',
        },
      ],
    },
  },
];

/* ==========================================================================
   Brand Mark & Mathematically Generated Preset Thumbnails
   ========================================================================== */

function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg
      className="brand-mark"
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
    >
      <rect width="28" height="28" rx="7" fill="#0f766e" />
      <path d="M14 4.5v19M4.5 14h19" stroke="#ffffff" strokeOpacity="0.22" strokeWidth="1.15" />
      <path
        d="M8.5 4.5v19M19.5 4.5v19M4.5 8.5h19M4.5 19.5h19"
        stroke="#ffffff"
        strokeOpacity="0.08"
        strokeWidth="0.8"
      />
      <path
        d="M5.5 19.2C7.8 11.4 10 8.2 12.6 13.4c2.4 4.8 4.9 3.6 9.9-5.8"
        stroke="#ffffff"
        strokeWidth="2.05"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12.6" cy="13.4" r="2.15" fill="#ffffff" />
      <circle cx="12.6" cy="13.4" r="0.85" fill="#0f766e" />
    </svg>
  );
}

function PresetThumbnail({ presetId }: { presetId: string }) {
  const w = 240;
  const h = 108;

  const gridLines = useMemo(() => {
    const lines: React.ReactNode[] = [];
    for (let x = 24; x < w; x += 24) {
      lines.push(<line key={`vx-${x}`} x1={x} y1={0} x2={x} y2={h} stroke="#eaeeec" strokeWidth="1" />);
    }
    for (let y = 18; y < h; y += 18) {
      lines.push(<line key={`hy-${y}`} x1={0} y1={y} x2={w} y2={y} stroke="#eaeeec" strokeWidth="1" />);
    }
    return lines;
  }, []);

  const plot = useMemo(() => {
    const toPoints = (
      xs: number[],
      ys: number[],
      xMin: number,
      xMax: number,
      yMin: number,
      yMax: number,
    ) =>
      xs
        .map((x, idx) => {
          const px = ((x - xMin) / (xMax - xMin)) * w;
          const py = h - ((ys[idx] - yMin) / (yMax - yMin)) * h;
          return `${px.toFixed(1)},${py.toFixed(1)}`;
        })
        .join(' ');

    if (presetId === 'damped-oscillator') {
      const xs: number[] = [];
      const ys: number[] = [];
      const envPos: number[] = [];
      const envNeg: number[] = [];
      const xMin = -0.8;
      const xMax = 15.2;
      const yMin = -3.8;
      const yMax = 3.8;
      for (let i = 0; i <= 140; i += 1) {
        const x = (i / 140) * 15;
        const env = 3 * Math.exp(-0.22 * x);
        xs.push(x);
        ys.push(env * Math.cos(2.6 * x));
        envPos.push(env);
        envNeg.push(-env);
      }
      const axisY = h - ((0 - yMin) / (yMax - yMin)) * h;
      const axisX = ((0 - xMin) / (xMax - xMin)) * w;
      const ptT = 2.4;
      const ptX = ((ptT - xMin) / (xMax - xMin)) * w;
      const ptY = h - ((3 * Math.exp(-0.22 * ptT) * Math.cos(2.6 * ptT) - yMin) / (yMax - yMin)) * h;
      return (
        <>
          <line x1={0} y1={axisY} x2={w} y2={axisY} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={axisX} y1={0} x2={axisX} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
          <polyline
            points={toPoints(xs, envPos, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <polyline
            points={toPoints(xs, envNeg, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <polyline
            points={toPoints(xs, ys, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#0f766e"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
          <circle cx={ptX} cy={ptY} r="3.4" fill="#0f766e" stroke="#ffffff" strokeWidth="1.4" />
        </>
      );
    }

    if (presetId === 'projectile-motion') {
      const v0 = 18;
      const rad = (48 * Math.PI) / 180;
      const g = 9.8;
      const tf = (2 * v0 * Math.sin(rad)) / g;
      const xMin = -2;
      const xMax = 36;
      const yMin = -2;
      const yMax = 14.5;
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i <= 80; i += 1) {
        const t = (i / 80) * tf;
        xs.push(v0 * Math.cos(rad) * t);
        ys.push(v0 * Math.sin(rad) * t - 0.5 * g * t * t);
      }
      const axisY = h - ((0 - yMin) / (yMax - yMin)) * h;
      const axisX = ((0 - xMin) / (xMax - xMin)) * w;
      const t0 = 0.8;
      const px = ((v0 * Math.cos(rad) * t0 - xMin) / (xMax - xMin)) * w;
      const py = h - ((v0 * Math.sin(rad) * t0 - 0.5 * g * t0 * t0 - yMin) / (yMax - yMin)) * h;
      const rx = ((v0 * Math.cos(rad) * tf - xMin) / (xMax - xMin)) * w;
      return (
        <>
          <line x1={0} y1={axisY} x2={w} y2={axisY} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={axisX} y1={0} x2={axisX} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={axisX} y1={axisY} x2={rx} y2={axisY} stroke="#64748b" strokeWidth="1.3" />
          <line
            x1={px}
            y1={py}
            x2={px}
            y2={axisY}
            stroke="#cbd4cf"
            strokeWidth="1"
            strokeDasharray="2.5 2.5"
          />
          <polyline
            points={toPoints(xs, ys, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#0f766e"
            strokeWidth="1.9"
            strokeLinecap="round"
          />
          <circle cx={px} cy={py} r="3.6" fill="#b45309" stroke="#ffffff" strokeWidth="1.4" />
        </>
      );
    }

    if (presetId === 'fourier-square') {
      const xMin = -6.4;
      const xMax = 6.4;
      const yMin = -1.65;
      const yMax = 1.65;
      const xs: number[] = [];
      const ys: number[] = [];
      const sq: number[] = [];
      for (let i = 0; i <= 180; i += 1) {
        const x = xMin + (i / 180) * (xMax - xMin);
        let sum = 0;
        for (let k = 0; k < 5; k += 1) {
          const n = 2 * k + 1;
          sum += Math.sin(n * x) / n;
        }
        xs.push(x);
        ys.push((4 / Math.PI) * sum);
        sq.push(Math.sin(x) >= 0 ? 1 : -1);
      }
      const axisY = h / 2;
      const axisX = w / 2;
      return (
        <>
          <line x1={0} y1={axisY} x2={w} y2={axisY} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={axisX} y1={0} x2={axisX} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
          <polyline
            points={toPoints(xs, sq, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1.1"
          />
          <polyline
            points={toPoints(xs, ys, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#0f766e"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </>
      );
    }

    if (presetId === 'normal-distribution') {
      const xMin = -4.2;
      const xMax = 4.2;
      const yMin = -0.05;
      const yMax = 0.48;
      const pdf = (x: number) => (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-0.5 * x * x);
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i <= 100; i += 1) {
        const x = xMin + (i / 100) * (xMax - xMin);
        xs.push(x);
        ys.push(pdf(x));
      }
      const axisY = h - ((0 - yMin) / (yMax - yMin)) * h;
      const axisX = w / 2;
      const shadePts: string[] = [];
      const mapX = (x: number) => ((x - xMin) / (xMax - xMin)) * w;
      const mapY = (y: number) => h - ((y - yMin) / (yMax - yMin)) * h;
      shadePts.push(`${mapX(-1).toFixed(1)},${axisY.toFixed(1)}`);
      for (let i = 0; i <= 32; i += 1) {
        const x = -1 + (i / 32) * 2;
        shadePts.push(`${mapX(x).toFixed(1)},${mapY(pdf(x)).toFixed(1)}`);
      }
      shadePts.push(`${mapX(1).toFixed(1)},${axisY.toFixed(1)}`);
      return (
        <>
          <line x1={0} y1={axisY} x2={w} y2={axisY} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={axisX} y1={0} x2={axisX} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
          <polygon points={shadePts.join(' ')} fill="#0f766e" fillOpacity="0.18" />
          <line
            x1={mapX(-1)}
            y1={axisY}
            x2={mapX(-1)}
            y2={mapY(pdf(-1))}
            stroke="#0f766e"
            strokeWidth="1"
            strokeDasharray="2.5 2.5"
          />
          <line
            x1={mapX(1)}
            y1={axisY}
            x2={mapX(1)}
            y2={mapY(pdf(1))}
            stroke="#0f766e"
            strokeWidth="1"
            strokeDasharray="2.5 2.5"
          />
          <polyline
            points={toPoints(xs, ys, xMin, xMax, yMin, yMax)}
            fill="none"
            stroke="#0f766e"
            strokeWidth="1.85"
          />
        </>
      );
    }

    if (presetId === 'polar-rose') {
      const cx = w / 2;
      const cy = h / 2;
      const scale = 13.5;
      const pts: string[] = [];
      for (let i = 0; i <= 240; i += 1) {
        const theta = (i / 240) * Math.PI * 2;
        const r = 3 * Math.cos(5 * theta);
        pts.push(
          `${(cx + r * Math.cos(theta) * scale).toFixed(1)},${(cy - r * Math.sin(theta) * scale).toFixed(1)}`,
        );
      }
      return (
        <>
          <line x1={0} y1={cy} x2={w} y2={cy} stroke="#cbd4cf" strokeWidth="1.1" />
          <line x1={cx} y1={0} x2={cx} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
          <circle
            cx={cx}
            cy={cy}
            r={3 * scale}
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <polygon
            points={pts.join(' ')}
            fill="#0f766e"
            fillOpacity="0.09"
            stroke="#0f766e"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />
        </>
      );
    }

    // linear-regression: exact OLS fit on the preset table values
    const xData = [0, 1, 2, 3, 4, 5, 6];
    const yData = [1.2, 2.9, 4.1, 6.2, 7.8, 9.9, 11.4];
    const n = xData.length;
    const meanX = xData.reduce((s, v) => s + v, 0) / n;
    const meanY = yData.reduce((s, v) => s + v, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i += 1) {
      num += (xData[i] - meanX) * (yData[i] - meanY);
      den += (xData[i] - meanX) * (xData[i] - meanX);
    }
    const slope = num / den;
    const intercept = meanY - slope * meanX;
    const xMin = -0.7;
    const xMax = 6.7;
    const yMin = -0.6;
    const yMax = 13.0;
    const mapX = (x: number) => ((x - xMin) / (xMax - xMin)) * w;
    const mapY = (y: number) => h - ((y - yMin) / (yMax - yMin)) * h;
    return (
      <>
        <line x1={0} y1={mapY(0)} x2={w} y2={mapY(0)} stroke="#cbd4cf" strokeWidth="1.1" />
        <line x1={mapX(0)} y1={0} x2={mapX(0)} y2={h} stroke="#cbd4cf" strokeWidth="1.1" />
        <line
          x1={mapX(-0.3)}
          y1={mapY(slope * -0.3 + intercept)}
          x2={mapX(6.3)}
          y2={mapY(slope * 6.3 + intercept)}
          stroke="#0f766e"
          strokeWidth="1.75"
        />
        {xData.map((x, idx) => (
          <circle
            key={x}
            cx={mapX(x)}
            cy={mapY(yData[idx])}
            r="3.2"
            fill="#0f766e"
            stroke="#ffffff"
            strokeWidth="1.2"
          />
        ))}
      </>
    );
  }, [presetId]);

  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      {gridLines}
      {plot}
    </svg>
  );
}

/* ==========================================================================
   Toast Region
   ========================================================================== */

function ToastRegion({ toasts, onDismiss }: { toasts: ToastItem[]; onDismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-region" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast ${toast.kind === 'error' ? 'is-error' : toast.kind === 'ok' ? 'is-ok' : ''}`}
          role={toast.kind === 'error' ? 'alert' : 'status'}
        >
          {toast.kind === 'error' ? (
            <AlertCircle size={14} aria-hidden="true" />
          ) : toast.kind === 'ok' ? (
            <CheckCircle2 size={14} aria-hidden="true" />
          ) : null}
          <span className="toast-text">{toast.message}</span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={() => onDismiss(toast.id)}
            aria-label="Dismiss notification"
          >
            <X size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

/* ==========================================================================
   Delete Graph Confirmation Dialog
   ========================================================================== */

interface DeleteGraphDialogProps {
  graph: Summary;
  isCurrent?: boolean;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function DeleteGraphDialog({
  graph,
  isCurrent = false,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteGraphDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const label = graph.title || 'Untitled graph';
  const shortId = shortGraphId(graph.graphId);
  useEffect(() => {
    const dialog = dialogRef.current!;
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('[data-cancel]')?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="modal-card modal-card-danger"
      role="alertdialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!deleting) onCancel();
      }}
      aria-modal="true"
      aria-labelledby="delete-graph-title"
      aria-describedby="delete-graph-desc"
    >
      <div className="modal-header">
        <div className="modal-heading-group">
          <span className="modal-icon-danger" aria-hidden="true">
            <Trash2 size={15} />
          </span>
          <h2 id="delete-graph-title" className="modal-title">
            Delete graph?
          </h2>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          onClick={onCancel}
          disabled={deleting}
          aria-label="Close delete confirmation"
        >
          <X size={14} />
        </button>
      </div>

      <div className="delete-target-card">
        <div className="delete-target-name" title={label}>
          {label}
        </div>
        <div className="delete-target-meta">
          <span className="mono delete-target-id" title={graph.graphId}>
            {shortId}
          </span>
          <span className="rev-badge">r{graph.revision}</span>
          <span className={`status-pill ${graph.live ? 'is-live' : 'is-slate'}`}>
            {graph.live ? 'Live' : 'Cached'}
          </span>
        </div>
      </div>

      <div id="delete-graph-desc" className="delete-dialog-body">
        <p className="modal-copy">
          This permanently deletes the graph, its revision history and all named snapshots. You cannot
          undo this.
        </p>
        <p className="modal-copy-muted">Your downloaded exports will stay on this device.</p>
        {graph.live && (
          <div className="modal-callout is-warn" role="note">
            <AlertCircle size={14} aria-hidden="true" />
            <span>
              {isCurrent
                ? 'This calculator will close and you’ll return to Saved graphs.'
                : 'The connected calculator will close.'}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="inline-alert" role="alert">
          <div className="inline-alert-content">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="inline-alert-text" title={error}>
              {error}
            </span>
          </div>
        </div>
      )}

      <div className="modal-actions">
        <button data-cancel type="button" className="btn" onClick={onCancel} disabled={deleting}>
          Cancel
        </button>
        <button type="button" className="btn btn-danger" onClick={onConfirm} disabled={deleting}>
          {deleting ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
          <span>{deleting ? 'Deleting…' : 'Delete graph'}</span>
        </button>
      </div>
    </dialog>
  );
}

function HomeScreen() {
  const hostedMode = isHostedMode();
  const [graphs, setGraphs] = useState<Summary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [titleInput, setTitleInput] = useState('');
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const refreshBtnRef = useRef<HTMLButtonElement | null>(null);
  const { toasts, dismissToast, pushToast } = useToasts();

  const loadGraphs = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await call('list_graphs', {});
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      setGraphs(isSummaryList(res.graphs) ? res.graphs : []);
      setSessionExpired(false);
      setError(null);
    } catch (err) {
      if (hostedMode && isAuthError(err)) {
        setSessionExpired(true);
      }
      setError(getErrorMessage(err));
    } finally {
      setLoadingList(false);
    }
  }, [hostedMode]);

  const handleSignOut = useCallback(async () => {
    if (signingOut) return;
    setSigningOut(true);
    setError(null);
    try {
      const redirect = await logoutHostedSession();
      window.location.replace(redirect);
    } catch (err) {
      setError(getErrorMessage(err));
      setSigningOut(false);
    }
  }, [signingOut]);

  const handleSignIn = useCallback(() => {
    window.location.assign(window.location.pathname + window.location.search);
  }, []);

  useEffect(() => {
    if (!hostedMode) return;
    return onSessionExpired(() => {
      setSessionExpired(true);
      setError('Your session has expired. Sign in again to continue.');
    });
  }, [hostedMode]);

  const {
    deleteTarget,
    deletingId,
    deleteError,
    handleRequestDelete,
    handleCloseDelete,
    handleConfirmDelete,
  } = useGraphDeletion(setGraphs, loadGraphs, pushToast, refreshBtnRef);
  useEffect(() => {
    document.title = 'Desmos MCP';
    const hash = window.location.hash;
    if (hash === '#deleted' || hash === '#cleanup-pending') {
      history.replaceState(null, '', '/');
      if (hash === '#cleanup-pending')
        pushToast('info', 'Graph deleted. Snapshot cleanup will retry at startup.', 6000);
      else pushToast('ok', 'Graph deleted.');
    }
    void loadGraphs();
    const refresh = () => void loadGraphs();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [loadGraphs, pushToast]);

  const handleCreateBlank = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (creatingKey || deletingId) return;
      setCreatingKey('blank');
      setError(null);
      try {
        const trimmed = titleInput.trim();
        const res = await call('create_graph', trimmed ? { title: trimmed } : {});
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        safeNavigate(res.url, res.graphId);
      } catch (err) {
        setError(getErrorMessage(err));
        setCreatingKey(null);
      }
    },
    [creatingKey, deletingId, titleInput],
  );

  const handleCreatePreset = useCallback(
    async (preset: GraphPreset) => {
      if (creatingKey || deletingId) return;
      setCreatingKey(preset.id);
      setError(null);
      try {
        const res = await call('create_graph', preset.payload);
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        safeNavigate(res.url, res.graphId);
      } catch (err) {
        setError(getErrorMessage(err));
        setCreatingKey(null);
      }
    },
    [creatingKey, deletingId],
  );

  const handleOpenGraph = useCallback(
    async (graphId: string) => {
      if (openingId || deletingId) return;
      setOpeningId(graphId);
      setError(null);
      try {
        const res = await call('open_graph', { graphId });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        safeNavigate(res.url, res.graphId ?? graphId);
      } catch (err) {
        setError(getErrorMessage(err));
        setOpeningId(null);
      }
    },
    [openingId, deletingId],
  );

  const handleImportFile = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImporting(true);
    setError(null);
    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('Selected file is not valid JSON.');
      }
      const documentPayload = normalizeImportDocument(parsed);
      const res = await call('import_graph', { document: documentPayload });
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      safeNavigate(res.url, res.graphId);
    } catch (err) {
      setError(getErrorMessage(err));
      setImporting(false);
    }
  }, []);

  const hasFilter = searchQuery.trim().length > 0;

  const filteredGraphs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return graphs;
    return graphs.filter(
      (g) => g.title.toLowerCase().includes(q) || g.graphId.toLowerCase().includes(q),
    );
  }, [graphs, searchQuery]);

  const busy = creatingKey !== null || importing || deletingId !== null || signingOut || sessionExpired;

  return (
    <div className="home-shell">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden-input"
        onChange={handleImportFile}
      />

      <header className="home-header">
        <a href="/" className="home-brand">
          <BrandMark size={24} />
          <span className="home-brand-name">Desmos MCP</span>
          <span className="home-brand-tag">{hostedMode ? 'Hosted' : 'Local'}</span>
        </a>

        <div className="home-header-actions">
          <button
            type="button"
            className="btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            {importing ? <Loader2 size={14} className="spin" /> : <Upload size={14} />}
            <span className="label-desktop">Import JSON</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleCreateBlank()}
            disabled={busy}
          >
            {creatingKey === 'blank' ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
            <span>New graph</span>
          </button>
          {hostedMode && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleSignOut()}
              disabled={signingOut}
              title="Sign out"
            >
              {signingOut ? <Loader2 size={14} className="spin" /> : <LogOut size={14} />}
              <span className="label-desktop">Sign out</span>
            </button>
          )}
        </div>
      </header>

      <main className="home-main">
        {sessionExpired && (
          <div className="inline-alert is-warn-alert" role="alert">
            <div className="inline-alert-content">
              <AlertCircle size={15} aria-hidden="true" />
              <span className="inline-alert-text">
                Your session has expired. Sign in again to access your graphs.
              </span>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={handleSignIn}>
              Sign in
            </button>
          </div>
        )}
        {error && !sessionExpired && (
          <div className="inline-alert" role="alert">
            <div className="inline-alert-content">
              <AlertCircle size={15} aria-hidden="true" />
              <span className="inline-alert-text" title={error}>
                {error}
              </span>
            </div>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
            >
              <X size={13} />
            </button>
          </div>
        )}

        <section className="quickstart-card" aria-label="Quick start">
          <div className="quickstart-copy">
            <h1 className="quickstart-title">Interactive graph workspace</h1>
            <p className="quickstart-subtitle">
              Start a blank 2D graph, open a preset, or import a{' '}
              <span className="mono">.desmos.json</span> file.
            </p>
          </div>

          <form className="quickstart-form" onSubmit={handleCreateBlank}>
            <label htmlFor="quickstart-title" className="sr-only">
              Graph title
            </label>
            <input
              id="quickstart-title"
              type="text"
              className="input"
              placeholder="Graph title (optional)"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              disabled={busy}
              maxLength={120}
            />
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {creatingKey === 'blank' ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}
              <span>Create</span>
            </button>
          </form>
        </section>

        <section className="home-section" aria-labelledby="presets-heading">
          <div className="section-header">
            <h2 id="presets-heading" className="section-heading">
              Example presets
              <span className="section-count">{GRAPH_PRESETS.length}</span>
            </h2>
          </div>

          <div className="preset-grid">
            {GRAPH_PRESETS.map((preset) => {
              const isLoading = creatingKey === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`preset-card ${isLoading ? 'is-loading' : ''}`}
                  onClick={() => void handleCreatePreset(preset)}
                  disabled={busy}
                >
                  <div className="preset-thumb">
                    <PresetThumbnail presetId={preset.id} />
                    {isLoading ? (
                      <div className="preset-thumb-overlay">
                        <Loader2 size={20} className="spin" />
                      </div>
                    ) : (
                      <span className="preset-open-chip">
                        Open
                        <ArrowUpRight size={12} />
                      </span>
                    )}
                  </div>

                  <div className="preset-body">
                    <div className="preset-title-row">
                      <span className="preset-title">{preset.title}</span>
                    </div>
                    <div className="preset-formula">{preset.formula}</div>
                    <div className="preset-tags">
                      {preset.accentTag && <span className="tag tag-teal">{preset.accentTag}</span>}
                      {preset.tags.map((tag) => (
                        <span key={tag} className="tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="home-section" aria-labelledby="sessions-heading">
          <div className="section-header">
            <h2 id="sessions-heading" className="section-heading">
              Saved graphs
              {!loadingList && (
                <span
                  className="section-count"
                  aria-label={
                    hasFilter
                      ? `${filteredGraphs.length} of ${graphs.length} graphs shown`
                      : `${graphs.length} saved graphs`
                  }
                >
                  {hasFilter ? `${filteredGraphs.length} / ${graphs.length}` : graphs.length}
                </span>
              )}
            </h2>

            <div
              className={`section-tools ${graphs.length > 4 || searchQuery.length > 0 ? 'has-search' : ''}`}
            >
              {(graphs.length > 4 || searchQuery.length > 0) && (
                <div className="search-wrap">
                  <Search size={13} className="search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    className="input input-sm"
                    placeholder="Filter graphs…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Filter saved graphs"
                  />
                </div>
              )}
              <button
                ref={refreshBtnRef}
                type="button"
                className="icon-btn"
                onClick={() => void loadGraphs()}
                disabled={loadingList || deletingId !== null}
                title="Refresh graphs"
                aria-label="Refresh saved graphs"
              >
                <RefreshCw size={14} className={loadingList ? 'spin' : undefined} />
              </button>
            </div>
          </div>

          <div className="sessions-card">
            {loadingList ? (
              <div className="empty-box">
                <Loader2 size={16} className="spin" />
                <span>Loading graphs…</span>
              </div>
            ) : graphs.length === 0 ? (
              <div className="empty-box">
                <FolderOpen size={18} aria-hidden="true" />
                <span>No saved graphs yet. Create a blank graph, pick a preset, or import JSON.</span>
              </div>
            ) : filteredGraphs.length === 0 ? (
              <div className="empty-box">
                <span>No graphs match “{searchQuery.trim()}”.</span>
                <button type="button" className="btn btn-sm" onClick={() => setSearchQuery('')}>
                  Clear filter
                </button>
              </div>
            ) : (
              filteredGraphs.map((g) => {
                const isOpening = openingId === g.graphId;
                const isDeleting = deletingId === g.graphId;
                const label = g.title || 'Untitled graph';
                const shortId = shortGraphId(g.graphId);
                return (
                  <div key={g.graphId} className={`sessions-row ${isDeleting ? 'is-deleting' : ''}`}>
                    <div className="sessions-row-main">
                      <span
                        className={`status-dot ${g.live ? 'is-live' : ''}`}
                        title={g.live ? 'Live session' : 'Saved snapshot'}
                      />
                      <span className="sessions-row-title" title={label}>
                        {label}
                      </span>
                    </div>

                    <span className="sessions-row-id" title={g.graphId}>
                      {shortId}
                    </span>

                    <div className="sessions-row-meta">
                      <span className="rev-badge">r{g.revision}</span>
                      <span className={`status-pill ${g.live ? 'is-live' : 'is-slate'}`}>
                        {g.live ? 'Live' : 'Cached'}
                      </span>
                    </div>

                    <div className="sessions-row-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleOpenGraph(g.graphId)}
                        disabled={isOpening || openingId !== null || deletingId !== null}
                      >
                        {isOpening ? <Loader2 size={12} className="spin" /> : null}
                        <span>Open</span>
                        {!isOpening && <ArrowUpRight size={12} />}
                      </button>
                      <button
                        type="button"
                        className="btn-delete-graph"
                        onClick={() => handleRequestDelete(g)}
                        disabled={openingId !== null || deletingId !== null}
                        title={`Delete ${label} (${shortId})`}
                        aria-label={`Delete ${label} (${shortId})`}
                      >
                        {isDeleting ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </main>

      {deleteTarget && (
        <DeleteGraphDialog
          graph={deleteTarget}
          deleting={deletingId === deleteTarget.graphId}
          error={deleteError}
          onCancel={handleCloseDelete}
          onConfirm={() => void handleConfirmDelete()}
        />
      )}

      <ToastRegion toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

/* ==========================================================================
   SESSION WORKSPACE (/session/<graphId>)
   ========================================================================== */

function SessionWorkspace({ urlGraphId }: { urlGraphId: string }) {
  const hostedMode = isHostedMode();
  const calcContainerRef = useRef<HTMLDivElement | null>(null);
  const hostedHandleRef = useRef<HostedMountHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const sidebarRefreshBtnRef = useRef<HTMLButtonElement | null>(null);

  const [view, setView] = useState<View | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [mountAttempt, setMountAttempt] = useState(0);
  const [confirmDiscardRefresh, setConfirmDiscardRefresh] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [hostedSessionExpired, setHostedSessionExpired] = useState(false);

  const [graphs, setGraphs] = useState<Summary[]>([]);
  const [loadingGraphs, setLoadingGraphs] = useState(false);

  const [revisions, setRevisions] = useState<RevisionEntry[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [snapshotLabel, setSnapshotLabel] = useState('');
  const [confirmRestoreKey, setConfirmRestoreKey] = useState<string | null>(null);

  const [leftOpen, setLeftOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab | null>(null);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [newGraphModalOpen, setNewGraphModalOpen] = useState(false);
  const [newGraphTitle, setNewGraphTitle] = useState('');

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const { toasts, dismissToast, pushToast } = useToasts();

  // Ticker draft form state (preserves typing when external view updates arrive)
  const [tickerHandler, setTickerHandler] = useState('');
  const [tickerMinStep, setTickerMinStep] = useState('30');
  const [tickerOpen, setTickerOpen] = useState(true);
  const [tickerPlaying, setTickerPlaying] = useState(false);
  const [tickerDirty, setTickerDirty] = useState(false);

  const activeGraphId = view?.graphId || urlGraphId;
  const activeTitle = view?.title || 'Graph session';

  const loadGraphs = useCallback(async () => {
    setLoadingGraphs(true);
    try {
      const res = await call('list_graphs', {});
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      setGraphs(isSummaryList(res.graphs) ? res.graphs : []);
    } catch (err) {
      pushToast('error', getErrorMessage(err));
    } finally {
      setLoadingGraphs(false);
    }
  }, [pushToast]);

  const {
    deleteTarget,
    deletingId,
    deleteError,
    handleRequestDelete,
    handleCloseDelete,
    handleConfirmDelete,
  } = useGraphDeletion(setGraphs, loadGraphs, pushToast, sidebarRefreshBtnRef, activeGraphId);

  // Mount embedded calculator once per session container (StrictMode-safe)
  useEffect(() => {
    const el = calcContainerRef.current;
    if (!el) return;

    let cancelled = false;
    let instance: { destroy(): void } | null = null;
    hostedHandleRef.current = null;
    setMountError(null);

    if (hostedMode) {
      mountHosted(el, (nextState: View) => {
        if (!cancelled) {
          setView(nextState);
          if (nextState.hosted?.sessionExpired) setHostedSessionExpired(true);
          else if (nextState.ready) setHostedSessionExpired(false);
        }
      })
        .then((mounted) => {
          if (cancelled) {
            mounted.destroy();
            return;
          }
          instance = mounted;
          hostedHandleRef.current = mounted;
        })
        .catch((err) => {
          if (!cancelled) {
            setMountError(getErrorMessage(err));
          }
        });
    } else {
      mount(el, (nextState: View) => {
        if (!cancelled) {
          setView(nextState);
        }
      })
        .then((mounted) => {
          if (cancelled) {
            mounted.destroy();
            return;
          }
          instance = mounted;
        })
        .catch((err) => {
          if (!cancelled) {
            setMountError(getErrorMessage(err));
          }
        });
    }

    return () => {
      cancelled = true;
      hostedHandleRef.current = null;
      instance?.destroy();
    };
  }, [hostedMode, mountAttempt]);

  useEffect(() => {
    if (!hostedMode) return;
    return onSessionExpired(() => {
      setHostedSessionExpired(true);
    });
  }, [hostedMode]);

  useEffect(() => {
    if (!hostedMode || !view?.hosted?.dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hostedMode, view?.hosted?.dirty]);

  // Keep document title synchronized
  useEffect(() => {
    document.title = view?.title ? `${view.title} — Desmos MCP` : 'Desmos MCP';
  }, [view?.title]);

  // Sync ticker editor fields when external ticker updates arrive and form is clean
  useEffect(() => {
    if (tickerDirty) return;
    if (view?.ticker) {
      setTickerHandler(view.ticker.handlerLatex);
      setTickerMinStep(view.ticker.minStepLatex);
      setTickerOpen(view.ticker.open);
      setTickerPlaying(view.ticker.playing);
    }
  }, [view?.ticker, tickerDirty]);

  // Close menus on outside click or Escape
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (sessionMenuOpen && sessionMenuRef.current && !sessionMenuRef.current.contains(target)) {
        setSessionMenuOpen(false);
      }
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(target)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (deleteTarget) return;
      if (newGraphModalOpen) {
        setNewGraphModalOpen(false);
        return;
      }
      if (sessionMenuOpen) setSessionMenuOpen(false);
      if (exportMenuOpen) setExportMenuOpen(false);
      if (confirmRestoreKey) setConfirmRestoreKey(null);
      if (window.innerWidth <= 960) {
        setLeftOpen(false);
        setInspectorTab(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [sessionMenuOpen, exportMenuOpen, newGraphModalOpen, confirmRestoreKey, deleteTarget]);

  const loadHistory = useCallback(async () => {
    if (!activeGraphId) return;
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const [revRes, snapRes] = await Promise.all([
        call('list_revisions', { graphId: activeGraphId }),
        call('list_snapshots', { graphId: activeGraphId }),
      ]);
      const revErr = extractResultError(revRes);
      if (revErr) throw new Error(revErr);
      const snapErr = extractResultError(snapRes);
      if (snapErr) throw new Error(snapErr);

      setRevisions(isRevisionList(revRes.revisions) ? revRes.revisions : []);
      setSnapshots(isSnapshotList(snapRes.snapshots) ? snapRes.snapshots : []);
    } catch (err) {
      setHistoryError(getErrorMessage(err));
    } finally {
      setLoadingHistory(false);
    }
  }, [activeGraphId]);

  // Initial graphs fetch
  useEffect(() => {
    void loadGraphs();
  }, [loadGraphs]);

  // Refresh history whenever tab is open or revision changes
  useEffect(() => {
    if (inspectorTab === 'history') {
      void loadHistory();
    }
  }, [inspectorTab, view?.revision, loadHistory]);

  // Refresh graphs when opening selector or left sidebar (and when revisions commit while sidebar is open)
  useEffect(() => {
    if (sessionMenuOpen || leftOpen) {
      void loadGraphs();
    }
  }, [sessionMenuOpen, leftOpen, view?.revision, loadGraphs]);

  // Clear pending inline restore confirmation when leaving history
  useEffect(() => {
    if (inspectorTab !== 'history') {
      setConfirmRestoreKey(null);
    }
  }, [inspectorTab]);

  const runAction = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      if (busyAction) return;
      setBusyAction(key);
      try {
        await fn();
      } catch (err) {
        const msg = getErrorMessage(err);
        setBanner({ kind: 'error', message: msg });
        pushToast('error', msg);
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, pushToast],
  );

  const handleTogglePause = useCallback(() => {
    if (!view?.graphId) return;
    const nextPaused = !view.paused;
    void runAction('pause', async () => {
      if (hostedMode && hostedHandleRef.current) {
        await hostedHandleRef.current.togglePause(nextPaused);
      } else {
        const res = await call('pause_access', { graphId: view.graphId, paused: nextPaused });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
      }
      pushToast('ok', nextPaused ? 'Agent access paused.' : 'Agent access resumed.');
    });
  }, [hostedMode, view, runAction, pushToast]);

  const handleSaveChanges = useCallback(() => {
    if (!hostedMode || !hostedHandleRef.current) return;
    void runAction('save', async () => {
      setBanner(null);
      const saved = await hostedHandleRef.current!.saveChanges();
      if (saved) {
        setConfirmDiscardRefresh(false);
        pushToast('ok', 'Changes saved.');
        if (inspectorTab === 'history') void loadHistory();
      }
    });
  }, [hostedMode, runAction, pushToast, inspectorTab, loadHistory]);

  const handleRefreshReplica = useCallback(() => {
    if (!hostedMode || !hostedHandleRef.current) return;
    if (view?.hosted?.dirty || view?.hosted?.hasPlaybackPreview) {
      setConfirmDiscardRefresh(true);
      return;
    }
    setConfirmDiscardRefresh(false);
    setBanner(null);
    void runAction('refresh', async () => {
      await hostedHandleRef.current!.refresh();
      if (inspectorTab === 'history') void loadHistory();
    });
  }, [
    hostedMode,
    view?.hosted?.dirty,
    view?.hosted?.hasPlaybackPreview,
    runAction,
    inspectorTab,
    loadHistory,
  ]);

  const handleConfirmDiscardRefresh = useCallback(() => {
    if (!hostedMode || !hostedHandleRef.current) return;
    setConfirmDiscardRefresh(false);
    setBanner(null);
    void runAction('refresh', async () => {
      await hostedHandleRef.current!.refresh({ forceDiscardDraft: true });
      if (inspectorTab === 'history') void loadHistory();
    });
  }, [hostedMode, runAction, inspectorTab, loadHistory]);

  const handleDiscardDraft = useCallback(() => {
    if (!hostedMode || !hostedHandleRef.current) return;
    setConfirmDiscardRefresh(false);
    setBanner(null);
    void runAction('discard', async () => {
      await hostedHandleRef.current!.discardDraft();
      pushToast('ok', 'Draft discarded.');
    });
  }, [hostedMode, runAction, pushToast]);

  const handleTogglePreviewPlayback = useCallback(() => {
    if (!hostedMode || !hostedHandleRef.current || !view?.hosted) return;
    const nextPlaying = !view.hosted.previewPlaying;
    void runAction('preview-toggle', async () => {
      await hostedHandleRef.current!.setPreviewPlaying(nextPlaying);
    });
  }, [hostedMode, view?.hosted, runAction]);

  const handleSignOut = useCallback(async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      const redirect = await logoutHostedSession();
      window.location.replace(redirect);
    } catch (err) {
      setBanner({ kind: 'error', message: getErrorMessage(err) });
      pushToast('error', getErrorMessage(err));
      setSigningOut(false);
    }
  }, [signingOut, pushToast]);

  const handleSignIn = useCallback(() => {
    window.location.assign(window.location.pathname + window.location.search);
  }, []);

  const handleUndo = useCallback(() => {
    if (!view?.ready) return;
    void runAction('undo', async () => {
      const exec = () =>
        call('undo_graph', {
          graphId: view.graphId,
          expectedRevision: view.revision,
        });
      if (hostedMode && hostedHandleRef.current) {
        const ok = await hostedHandleRef.current.applyServerAction(exec, 'undo_graph');
        if (!ok) return;
      } else {
        const res = await exec();
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
      }
      setBanner(null);
      pushToast('ok', 'Undid last change.');
      if (inspectorTab === 'history') void loadHistory();
    });
  }, [hostedMode, view, runAction, pushToast, inspectorTab, loadHistory]);

  const handleRedo = useCallback(() => {
    if (!view?.ready) return;
    void runAction('redo', async () => {
      const exec = () =>
        call('redo_graph', {
          graphId: view.graphId,
          expectedRevision: view.revision,
        });
      if (hostedMode && hostedHandleRef.current) {
        const ok = await hostedHandleRef.current.applyServerAction(exec, 'redo_graph');
        if (!ok) return;
      } else {
        const res = await exec();
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
      }
      setBanner(null);
      pushToast('ok', 'Redid change.');
      if (inspectorTab === 'history') void loadHistory();
    });
  }, [hostedMode, view, runAction, pushToast, inspectorTab, loadHistory]);

  const handleSaveSnapshot = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!activeGraphId) return;
      const trimmed = snapshotLabel.trim();
      if (!trimmed) return;
      void runAction('snapshot', async () => {
        const res = await call('save_snapshot', { graphId: activeGraphId, label: trimmed });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        setSnapshotLabel('');
        pushToast('ok', `Saved snapshot “${trimmed}”.`);
        await loadHistory();
      });
    },
    [activeGraphId, snapshotLabel, runAction, pushToast, loadHistory],
  );

  const handleRestoreRevision = useCallback(
    (revision: number) => {
      if (!view?.ready) return;
      void runAction(`rev-${revision}`, async () => {
        const exec = () =>
          call('restore_revision', {
            graphId: view.graphId,
            expectedRevision: view.revision,
            revision,
          });
        if (hostedMode && hostedHandleRef.current) {
          const ok = await hostedHandleRef.current.applyServerAction(
            exec,
            `restore_revision r${revision}`,
          );
          if (!ok) return;
        } else {
          const res = await exec();
          const errMsg = extractResultError(res);
          if (errMsg) throw new Error(errMsg);
        }
        setConfirmRestoreKey(null);
        setBanner(null);
        pushToast('ok', `Restored revision r${revision}.`);
        await loadHistory();
      });
    },
    [hostedMode, view, runAction, pushToast, loadHistory],
  );

  const handleRestoreSnapshot = useCallback(
    (snap: SnapshotEntry) => {
      if (!view?.ready) return;
      void runAction(`snap-${snap.snapshotId}`, async () => {
        const exec = () =>
          call('restore_snapshot', {
            graphId: view.graphId,
            expectedRevision: view.revision,
            snapshotId: snap.snapshotId,
          });
        if (hostedMode && hostedHandleRef.current) {
          const ok = await hostedHandleRef.current.applyServerAction(
            exec,
            `restore_snapshot ${snap.label}`,
          );
          if (!ok) return;
        } else {
          const res = await exec();
          const errMsg = extractResultError(res);
          if (errMsg) throw new Error(errMsg);
        }
        setConfirmRestoreKey(null);
        setBanner(null);
        pushToast('ok', `Restored snapshot “${snap.label}”.`);
        await loadHistory();
      });
    },
    [hostedMode, view, runAction, pushToast, loadHistory],
  );

  const handleExportJson = useCallback(() => {
    setExportMenuOpen(false);
    void runAction('export-json', async () => {
      const res = await call('export_graph', { graphId: activeGraphId });
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      if (!res.document || typeof res.document !== 'object') {
        throw new Error('Server did not return a graph document to export.');
      }
      const blob = new Blob([JSON.stringify(res.document, null, 2)], {
        type: 'application/json',
      });
      triggerDownload(blob, `${slugify(activeTitle)}.desmos.json`);
      pushToast('ok', 'Exported JSON.');
    });
  }, [activeGraphId, activeTitle, runAction, pushToast]);

  const handleExportImage = useCallback(
    (format: 'png' | 'svg') => {
      setExportMenuOpen(false);
      void runAction(`export-${format}`, async () => {
        const res = await call('export_image', { graphId: activeGraphId, format });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        if (typeof res.data !== 'string' || !res.data.trim()) {
          throw new Error(`No ${format.toUpperCase()} image data returned.`);
        }
        const mime = format === 'svg' ? 'image/svg+xml' : 'image/png';
        const blob = decodeBase64ToBlob(res.data, mime);
        triggerDownload(blob, `${slugify(activeTitle)}.${format}`);
        pushToast('ok', `Exported ${format.toUpperCase()}.`);
      });
    },
    [activeGraphId, activeTitle, runAction, pushToast],
  );

  const handleValidate = useCallback(() => {
    setExportMenuOpen(false);
    void runAction('validate', async () => {
      const res = await call('validate_graph', { graphId: activeGraphId });
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      const summary = summarizeValidation(res);
      setBanner(summary);
      pushToast(summary.kind === 'error' ? 'error' : 'ok', summary.message);
    });
  }, [activeGraphId, runAction, pushToast]);

  const handleImportFile = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      void runAction('import', async () => {
        const text = await file.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new Error('Selected file is not valid JSON.');
        }
        const documentPayload = normalizeImportDocument(parsed);
        const res = await call('import_graph', { document: documentPayload });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        safeNavigate(res.url, res.graphId);
      });
    },
    [runAction],
  );

  const handleOpenGraph = useCallback(
    (graphId: string) => {
      setSessionMenuOpen(false);
      if (graphId === activeGraphId) {
        if (window.innerWidth <= 960) setLeftOpen(false);
        return;
      }
      void runAction(`open-${graphId}`, async () => {
        const res = await call('open_graph', { graphId });
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        safeNavigate(res.url, res.graphId ?? graphId);
      });
    },
    [activeGraphId, runAction],
  );

  const handleCreateGraph = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = newGraphTitle.trim();
      void runAction('create', async () => {
        const res = await call('create_graph', trimmed ? { title: trimmed } : {});
        const errMsg = extractResultError(res);
        if (errMsg) throw new Error(errMsg);
        setNewGraphModalOpen(false);
        setNewGraphTitle('');
        safeNavigate(res.url, res.graphId);
      });
    },
    [newGraphTitle, runAction],
  );

  const handleToggleTickerPlay = useCallback(() => {
    if (hostedMode && hostedHandleRef.current && view?.hosted) {
      handleTogglePreviewPlayback();
      return;
    }
    if (!view?.ready || !view.ticker) return;
    const next: TickerConfig = {
      ...view.ticker,
      playing: !view.ticker.playing,
    };
    void runAction('ticker-toggle', async () => {
      const res = await call('configure_ticker', {
        graphId: view.graphId,
        expectedRevision: view.revision,
        ticker: next,
      });
      const errMsg = extractResultError(res);
      if (errMsg) throw new Error(errMsg);
      setTickerDirty(false);
      pushToast('ok', next.playing ? 'Ticker started.' : 'Ticker paused.');
    });
  }, [hostedMode, view, handleTogglePreviewPlayback, runAction, pushToast]);

  const handleApplyTicker = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!view?.ready) return;
      const handler = tickerHandler.trim();
      if (!handler) {
        setBanner({ kind: 'error', message: 'Enter a ticker action handler in LaTeX.' });
        return;
      }
      const minStep = tickerMinStep.trim() || '30';
      const ticker: TickerConfig = {
        handlerLatex: handler,
        minStepLatex: minStep,
        playing: tickerPlaying,
        open: tickerOpen,
      };
      void runAction('ticker-save', async () => {
        const exec = () =>
          call('configure_ticker', {
            graphId: view.graphId,
            expectedRevision: view.revision,
            ticker,
          });
        if (hostedMode && hostedHandleRef.current) {
          const ok = await hostedHandleRef.current.applyServerAction(exec, 'configure_ticker');
          if (!ok) return;
        } else {
          const res = await exec();
          const errMsg = extractResultError(res);
          if (errMsg) throw new Error(errMsg);
        }
        setTickerDirty(false);
        setBanner(null);
        pushToast('ok', 'Ticker updated.');
      });
    },
    [hostedMode, view, tickerHandler, tickerMinStep, tickerPlaying, tickerOpen, runAction, pushToast],
  );

  const toggleInspector = useCallback((tab: InspectorTab) => {
    setInspectorTab((prev) => (prev === tab ? null : tab));
    setSessionMenuOpen(false);
    setExportMenuOpen(false);
  }, []);

  // Derive honest status label & visual tone directly from View
  const hostedState = hostedMode ? view?.hosted : undefined;
  const hasDraft = Boolean(hostedState?.dirty || hostedState?.hasPlaybackPreview);
  const isSessionExpired = hostedMode && (hostedSessionExpired || Boolean(hostedState?.sessionExpired));

  const connectionStatus = useMemo(() => {
    if (mountError) return { label: 'Error', dotClass: 'is-error', pillClass: 'is-error' };
    if (isSessionExpired) {
      return { label: 'Session expired', dotClass: 'is-error', pillClass: 'is-error' };
    }
    if (!view) return { label: 'Connecting', dotClass: 'is-warn', pillClass: 'is-warn' };
    if (view.error && !view.ready)
      return { label: 'Error', dotClass: 'is-error', pillClass: 'is-error' };
    if (view.paused) return { label: 'Paused', dotClass: 'is-paused', pillClass: 'is-warn' };
    if (hostedMode && view.ready) {
      if (hostedState?.dirty) return { label: 'Draft', dotClass: 'is-warn', pillClass: 'is-warn' };
      if (hostedState?.hasPlaybackPreview) {
        return { label: 'Preview', dotClass: 'is-warn', pillClass: 'is-warn' };
      }
      return { label: 'Replica', dotClass: 'is-live', pillClass: 'is-live' };
    }
    if (view.error) return { label: 'Error', dotClass: 'is-error', pillClass: 'is-error' };
    if (view.ready) return { label: 'Live', dotClass: 'is-live', pillClass: 'is-live' };
    const normalized = view.status.toLowerCase();
    const label = view.status
      ? view.status.charAt(0).toUpperCase() + view.status.slice(1)
      : 'Connecting';
    if (normalized === 'disconnected' || normalized === 'uncertain') {
      return { label, dotClass: 'is-error', pillClass: 'is-error' };
    }
    if (normalized === 'executing' || normalized === 'attaching') {
      return { label, dotClass: 'is-warn', pillClass: 'is-warn' };
    }
    return { label, dotClass: '', pillClass: 'is-slate' };
  }, [
    mountError,
    isSessionExpired,
    view,
    hostedMode,
    hostedState?.dirty,
    hostedState?.hasPlaybackPreview,
  ]);

  const orderedActivity = useMemo(() => {
    if (!view?.activity) return [];
    return [...view.activity].reverse();
  }, [view?.activity]);

  const orderedRevisions = useMemo(() => {
    return [...revisions].sort((a, b) => b.revision - a.revision);
  }, [revisions]);

  const canMutate =
    Boolean(view?.ready) &&
    busyAction === null &&
    !isSessionExpired &&
    (!hostedMode || (!hasDraft && !hostedState?.saving && !hostedState?.refreshing));
  const rawActiveBanner: BannerState | null =
    banner ?? (view?.error ? { kind: 'error', message: view.error } : null);
  const activeBanner: BannerState | null =
    isSessionExpired ||
    (hostedState?.conflict && rawActiveBanner?.message === hostedState.conflict.message) ||
    (hostedState &&
      hostedState.unsupported.length > 0 &&
      rawActiveBanner?.message === hostedState.unsupported[0])
      ? null
      : rawActiveBanner;
  const tickerNumericMs = Number(tickerMinStep.trim());
  const tickerBelowFloor =
    tickerMinStep.trim() !== '' && Number.isFinite(tickerNumericMs) && tickerNumericMs < 16;

  return (
    <div className="workspace-shell">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden-input"
        onChange={handleImportFile}
      />

      {/* Compact Top Toolbar */}
      <header className="topbar">
        <div className="topbar-group topbar-group-left">
          <a
            href="/"
            className="topbar-home"
            title="All graphs & presets"
            aria-label="All graphs and presets"
          >
            <BrandMark size={20} />
          </a>

          <button
            type="button"
            className={`icon-btn ${leftOpen ? 'is-active' : ''}`}
            onClick={() => {
              setLeftOpen((prev) => !prev);
              setSessionMenuOpen(false);
              setExportMenuOpen(false);
            }}
            aria-label={leftOpen ? 'Hide sessions sidebar' : 'Show sessions sidebar'}
            aria-pressed={leftOpen}
            title="Sessions sidebar"
          >
            {leftOpen ? <PanelLeftClose size={15} /> : <PanelLeft size={15} />}
          </button>

          <span className="topbar-sep" aria-hidden="true" />

          {/* Session selector dropdown */}
          <div className="menu-anchor" ref={sessionMenuRef}>
            <button
              type="button"
              className="session-trigger"
              onClick={() => {
                setSessionMenuOpen((prev) => !prev);
                setExportMenuOpen(false);
              }}
              aria-expanded={sessionMenuOpen}
              aria-haspopup="menu"
              title={`${activeTitle} (${activeGraphId})`}
            >
              <span className={`status-dot ${connectionStatus.dotClass}`} aria-hidden="true" />
              <span className="session-trigger-title">{activeTitle}</span>
              {view && <span className="rev-badge">r{view.revision}</span>}
              <ChevronDown size={13} style={{ flexShrink: 0, color: 'var(--ink-muted)' }} />
            </button>

            {sessionMenuOpen && (
              <div className="menu-popover is-left" role="menu" aria-label="Switch graph session">
                <div className="menu-section-label">Sessions</div>
                <div className="menu-scroll">
                  {loadingGraphs && graphs.length === 0 ? (
                    <div className="menu-empty">Loading sessions…</div>
                  ) : graphs.length === 0 ? (
                    <div className="menu-empty">No saved graphs</div>
                  ) : (
                    graphs.map((g) => (
                      <button
                        key={g.graphId}
                        type="button"
                        role="menuitem"
                        className={`menu-item ${g.graphId === activeGraphId ? 'is-selected' : ''}`}
                        onClick={() => handleOpenGraph(g.graphId)}
                      >
                        <span className="menu-item-main">
                          <span className={`status-dot ${g.live ? 'is-live' : ''}`} />
                          <span className="menu-item-label">{g.title || 'Untitled graph'}</span>
                        </span>
                        <span className="menu-item-hint">r{g.revision}</span>
                      </button>
                    ))
                  )}
                </div>

                <div className="menu-divider" />

                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setSessionMenuOpen(false);
                    setNewGraphModalOpen(true);
                  }}
                >
                  <span className="menu-item-main">
                    <Plus size={14} />
                    <span>New blank graph…</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setSessionMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                >
                  <span className="menu-item-main">
                    <Upload size={14} />
                    <span>Import JSON…</span>
                  </span>
                </button>
                <a href="/" role="menuitem" className="menu-item">
                  <span className="menu-item-main">
                    <Home size={14} />
                    <span>All graphs &amp; presets</span>
                  </span>
                </a>
              </div>
            )}
          </div>

          <span className={`status-pill topbar-status-pill ${connectionStatus.pillClass}`}>
            {connectionStatus.label}
          </span>
        </div>

        <div className="topbar-group topbar-group-right">
          {/* Ticker contextual pill */}
          <div
            className={`ticker-pill ${
              (hostedMode ? hostedState?.previewPlaying : view?.ticker?.playing) ? 'is-playing' : ''
            }`}
            aria-label={hostedMode ? 'Local playback preview controls' : 'Simulation ticker controls'}
          >
            {(hostedMode ? hostedState?.hasPlayableContent : Boolean(view?.ticker)) && (
              <>
                <button
                  type="button"
                  className="ticker-pill-btn"
                  onClick={handleToggleTickerPlay}
                  disabled={
                    hostedMode ? !view?.ready || busyAction !== null || isSessionExpired : !canMutate
                  }
                  title={
                    hostedMode
                      ? hostedState?.previewPlaying
                        ? 'Pause local preview'
                        : 'Play local preview'
                      : view?.ticker?.playing
                        ? 'Pause ticker'
                        : 'Play ticker'
                  }
                  aria-label={
                    hostedMode
                      ? hostedState?.previewPlaying
                        ? 'Pause local preview'
                        : 'Play local preview'
                      : view?.ticker?.playing
                        ? 'Pause ticker'
                        : 'Play ticker'
                  }
                >
                  {busyAction === 'ticker-toggle' || busyAction === 'preview-toggle' ? (
                    <Loader2 size={13} className="spin" />
                  ) : (hostedMode ? hostedState?.previewPlaying : view?.ticker?.playing) ? (
                    <Pause size={13} />
                  ) : (
                    <Play size={13} />
                  )}
                </button>
                <span className="ticker-pill-divider" aria-hidden="true" />
              </>
            )}
            <button
              type="button"
              className={`ticker-pill-btn ${inspectorTab === 'ticker' ? 'is-active' : ''}`}
              onClick={() => toggleInspector('ticker')}
              aria-pressed={inspectorTab === 'ticker'}
              title="Configure ticker"
              aria-label="Configure ticker"
            >
              <Timer size={13} />
              <span className="label-wide">Ticker</span>
            </button>
          </div>

          {/* Pause / resume agent access */}
          <button
            type="button"
            className={`btn btn-sm ${view?.paused ? 'btn-warn' : ''}`}
            onClick={handleTogglePause}
            disabled={!view?.graphId || busyAction !== null || isSessionExpired}
            aria-pressed={Boolean(view?.paused)}
            title={view?.paused ? 'Resume agent editing access' : 'Pause agent editing access'}
          >
            {busyAction === 'pause' ? (
              <Loader2 size={13} className="spin" />
            ) : view?.paused ? (
              <ShieldOff size={13} />
            ) : (
              <Shield size={13} />
            )}
            <span className="label-desktop">{view?.paused ? 'Resume' : 'Pause agent'}</span>
          </button>

          <span className="topbar-sep" aria-hidden="true" />

          {/* Undo / Redo */}
          <button
            type="button"
            className="icon-btn"
            onClick={handleUndo}
            disabled={!canMutate}
            title="Undo"
            aria-label="Undo"
          >
            {busyAction === 'undo' ? <Loader2 size={14} className="spin" /> : <Undo2 size={14} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={handleRedo}
            disabled={!canMutate}
            title="Redo"
            aria-label="Redo"
          >
            {busyAction === 'redo' ? <Loader2 size={14} className="spin" /> : <Redo2 size={14} />}
          </button>

          {/* Export / Import / Validate dropdown */}
          <div className="menu-anchor" ref={exportMenuRef}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setExportMenuOpen((prev) => !prev);
                setSessionMenuOpen(false);
              }}
              aria-expanded={exportMenuOpen}
              aria-haspopup="menu"
              title="Export, import, and validate"
            >
              {busyAction?.startsWith('export-') ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Download size={13} />
              )}
              <span className="label-desktop">Export</span>
              <ChevronDown size={12} style={{ color: 'var(--ink-muted)' }} />
            </button>

            {exportMenuOpen && (
              <div className="menu-popover is-right" role="menu" aria-label="Export and file actions">
                <div className="menu-section-label">Image</div>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => handleExportImage('png')}
                  disabled={busyAction !== null}
                >
                  <span className="menu-item-main">
                    <Image size={14} />
                    <span>Export PNG</span>
                  </span>
                  <span className="menu-item-hint">.png</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => handleExportImage('svg')}
                  disabled={busyAction !== null}
                >
                  <span className="menu-item-main">
                    <FileCode2 size={14} />
                    <span>Export SVG</span>
                  </span>
                  <span className="menu-item-hint">.svg</span>
                </button>

                <div className="menu-divider" />
                <div className="menu-section-label">Specification</div>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={handleExportJson}
                  disabled={busyAction !== null}
                >
                  <span className="menu-item-main">
                    <FileJson size={14} />
                    <span>Export JSON</span>
                  </span>
                  <span className="menu-item-hint">.json</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setExportMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                  disabled={busyAction !== null}
                >
                  <span className="menu-item-main">
                    <Upload size={14} />
                    <span>Import JSON…</span>
                  </span>
                </button>

                <div className="menu-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={handleValidate}
                  disabled={busyAction !== null}
                >
                  <span className="menu-item-main">
                    <CheckCircle2 size={14} />
                    <span>Validate graph</span>
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* Right Inspector toggles */}
          <div className="seg-group" role="group" aria-label="Workspace panels">
            <button
              type="button"
              className={`seg-btn ${inspectorTab === 'history' ? 'is-active' : ''}`}
              onClick={() => toggleInspector('history')}
              aria-pressed={inspectorTab === 'history'}
              title="Revision history and snapshots"
            >
              <History size={13} />
              <span className="label-wide">History</span>
            </button>
            <button
              type="button"
              className={`seg-btn ${inspectorTab === 'activity' ? 'is-active' : ''}`}
              onClick={() => toggleInspector('activity')}
              aria-pressed={inspectorTab === 'activity'}
              title="Agent activity log"
            >
              <Activity size={13} />
              <span className="label-wide">Activity</span>
              {view && view.activity.length > 0 && (
                <span className="seg-count">{view.activity.length}</span>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Hosted replica sync & preview bar */}
      {hostedMode && (
        <div className="hosted-bar" role="region" aria-label="Hosted graph sync controls">
          <div className="hosted-bar-status">
            <span className="hosted-bar-label">
              {view?.live ? 'Live calculator' : 'Saved graph'}
              {hostedState?.lastSyncedAt ? ` · Synced ${formatTime(hostedState.lastSyncedAt)}` : ''}
            </span>
            {hostedState?.dirty && (
              <span
                className={`status-pill ${hostedState.unsupported.length > 0 ? 'is-error' : 'is-warn'}`}
              >
                {hostedState.unsupported.length > 0
                  ? 'Unsupported draft edit'
                  : hostedState.pendingOpsCount > 0
                    ? `Unsaved draft · ${hostedState.pendingOpsCount}`
                    : 'Unsaved draft'}
              </span>
            )}
            {!hostedState?.dirty && hostedState?.hasPlaybackPreview && (
              <span className="status-pill is-warn">Playback preview</span>
            )}
            {hostedState?.committedPlaying && !hostedState.previewPlaying && (
              <span className="status-pill is-slate">Preview paused</span>
            )}
          </div>

          <div className="hosted-bar-actions">
            {hasDraft && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={handleDiscardDraft}
                disabled={busyAction !== null || Boolean(hostedState?.saving)}
              >
                <RotateCcw size={12} />
                <span>Discard</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleRefreshReplica}
              disabled={
                busyAction !== null ||
                Boolean(hostedState?.saving || hostedState?.refreshing) ||
                isSessionExpired
              }
              title="Refresh from authoritative graph"
            >
              <RefreshCw
                size={12}
                className={hostedState?.refreshing || busyAction === 'refresh' ? 'spin' : undefined}
              />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={handleSaveChanges}
              disabled={
                !view?.ready ||
                !hostedState?.dirty ||
                (hostedState?.unsupported.length ?? 0) > 0 ||
                busyAction !== null ||
                Boolean(hostedState?.saving || hostedState?.refreshing) ||
                isSessionExpired
              }
              title={
                hostedState?.unsupported.length
                  ? 'Resolve unsupported edits before saving'
                  : hostedState?.dirty
                    ? 'Save semantic diff via batch_mutate'
                    : 'No unsaved edits'
              }
            >
              {hostedState?.saving || busyAction === 'save' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <Save size={12} />
              )}
              <span>{hostedState?.saving ? 'Saving…' : 'Save changes'}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => void handleSignOut()}
              disabled={signingOut}
              title="Sign out"
            >
              {signingOut ? <Loader2 size={12} className="spin" /> : <LogOut size={12} />}
              <span className="label-desktop">Sign out</span>
            </button>
          </div>
        </div>
      )}

      {/* Hosted session-expired strip (preserves visible draft) */}
      {isSessionExpired && (
        <div className="workspace-banner is-warn" role="alert">
          <div className="workspace-banner-main">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="workspace-banner-msg">
              {hasDraft
                ? 'Your session expired. Your unsaved draft is still visible—sign in again to save or refresh.'
                : 'Your session expired. Sign in again to continue.'}
            </span>
          </div>
          <button type="button" className="btn btn-primary btn-xs" onClick={handleSignIn}>
            Sign in
          </button>
        </div>
      )}

      {/* Hosted revision-conflict panel (never silently overwrites) */}
      {hostedMode && hostedState?.conflict && !isSessionExpired && (
        <div className="hosted-conflict-panel" role="alert">
          <div className="hosted-conflict-body">
            <div className="hosted-conflict-title">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{hostedState.conflict.message}</span>
            </div>
            {(hostedState.conflict.serverChanges.length > 0 ||
              hostedState.conflict.draftChanges.length > 0 ||
              hostedState.conflict.reason) && (
              <div className="hosted-conflict-details">
                {hostedState.conflict.serverChanges.length > 0 && (
                  <span>Server: {hostedState.conflict.serverChanges.slice(0, 3).join(' · ')}</span>
                )}
                {hostedState.conflict.draftChanges.length > 0 && (
                  <span>Draft: {hostedState.conflict.draftChanges.slice(0, 3).join(' · ')}</span>
                )}
                {!hostedState.conflict.canRebase && hostedState.conflict.reason && (
                  <span>{hostedState.conflict.reason}</span>
                )}
              </div>
            )}
          </div>
          <div className="hosted-conflict-actions">
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => hostedHandleRef.current?.dismissConflict()}
            >
              Keep draft
            </button>
            {hostedState.conflict.canRebase && hostedState.conflict.latestRevision !== null && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void hostedHandleRef.current?.resolveConflictRebase()}
              >
                Rebase onto r{hostedState.conflict.latestRevision}
              </button>
            )}
            <button
              type="button"
              className="btn btn-warn btn-xs"
              onClick={() => void hostedHandleRef.current?.resolveConflictDiscard()}
            >
              Discard &amp; load{' '}
              {hostedState.conflict.latestRevision !== null
                ? `r${hostedState.conflict.latestRevision}`
                : 'latest'}
            </button>
          </div>
        </div>
      )}

      {/* Hosted unsupported draft edits warning */}
      {hostedMode && hostedState && hostedState.unsupported.length > 0 && !isSessionExpired && (
        <div className="workspace-banner is-error" role="alert">
          <div className="workspace-banner-main">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="workspace-banner-msg">
              Cannot save: {hostedState.unsupported.slice(0, 2).join(' · ')}
              {hostedState.unsupported.length > 2
                ? ` (+${hostedState.unsupported.length - 2} more)`
                : ''}
            </span>
          </div>
          <button type="button" className="btn btn-xs" onClick={handleDiscardDraft}>
            Discard
          </button>
        </div>
      )}

      {/* Confirm discarding unsaved draft on Refresh */}
      {hostedMode && confirmDiscardRefresh && hasDraft && (
        <div className="workspace-banner is-warn" role="alertdialog" aria-label="Discard unsaved draft?">
          <div className="workspace-banner-main">
            <AlertCircle size={14} aria-hidden="true" />
            <span className="workspace-banner-msg">
              Discard your unsaved draft and refresh from the server?
            </span>
          </div>
          <div className="hosted-inline-actions">
            <button type="button" className="btn btn-xs" onClick={() => setConfirmDiscardRefresh(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-warn btn-xs" onClick={handleConfirmDiscardRefresh}>
              Discard &amp; refresh
            </button>
          </div>
        </div>
      )}

      {/* Slim contextual banner (only visible on error or validation check) */}
      {activeBanner && (
        <div
          className={`workspace-banner is-${activeBanner.kind}`}
          role={activeBanner.kind === 'error' ? 'alert' : 'status'}
        >
          <div className="workspace-banner-main">
            {activeBanner.kind === 'ok' ? (
              <CheckCircle2 size={14} aria-hidden="true" />
            ) : (
              <AlertCircle size={14} aria-hidden="true" />
            )}
            <span className="workspace-banner-msg" title={activeBanner.message}>
              {activeBanner.message}
            </span>
          </div>
          {banner && (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => setBanner(null)}
              aria-label="Dismiss message"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      {/* Main workspace body */}
      <div className="workspace-body">
        {(leftOpen || inspectorTab !== null) && (
          <div
            className="drawer-scrim"
            onClick={() => {
              setLeftOpen(false);
              setInspectorTab(null);
            }}
            aria-hidden="true"
          />
        )}

        {/* Collapsible Left Sessions Sidebar */}
        {leftOpen && (
          <aside className="sidebar sidebar-left" aria-label="Graph sessions">
            <div className="sidebar-header">
              <span className="sidebar-title-group">
                <span className="sidebar-title">Sessions</span>
                {(!loadingGraphs || graphs.length > 0) && (
                  <span className="section-count" aria-label={`${graphs.length} saved graphs`}>
                    {graphs.length}
                  </span>
                )}
              </span>
              <div className="sidebar-header-actions">
                <button
                  ref={sidebarRefreshBtnRef}
                  type="button"
                  className="icon-btn icon-btn-sm"
                  onClick={() => void loadGraphs()}
                  disabled={loadingGraphs || busyAction === 'delete'}
                  title="Refresh sessions"
                  aria-label="Refresh sessions"
                >
                  <RefreshCw size={13} className={loadingGraphs ? 'spin' : undefined} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  onClick={() => setLeftOpen(false)}
                  title="Close sidebar"
                  aria-label="Close sessions sidebar"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            <div className="sidebar-actions-bar">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setNewGraphModalOpen(true)}
                disabled={busyAction !== null}
              >
                <Plus size={13} />
                <span>New</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={busyAction !== null}
              >
                <Upload size={13} />
                <span>Import</span>
              </button>
            </div>

            <div className="sidebar-scroll">
              {loadingGraphs && graphs.length === 0 ? (
                <div className="panel-empty">Loading graphs…</div>
              ) : graphs.length === 0 ? (
                <div className="panel-empty">No saved graphs.</div>
              ) : (
                <div className="nav-session-list">
                  {graphs.map((g) => {
                    const isCurrent = g.graphId === activeGraphId;
                    const isDeleting = deletingId === g.graphId;
                    const label = g.title || 'Untitled graph';
                    const shortId = shortGraphId(g.graphId);
                    return (
                      <div
                        key={g.graphId}
                        className={`nav-session-row ${isCurrent ? 'is-active' : ''} ${isDeleting ? 'is-deleting' : ''}`}
                      >
                        <button
                          type="button"
                          className="nav-session-item"
                          onClick={() => handleOpenGraph(g.graphId)}
                          disabled={busyAction !== null}
                          aria-current={isCurrent ? 'page' : undefined}
                          title={
                            isCurrent
                              ? `${label} (${shortId}) — current graph`
                              : `Open ${label} (${shortId})`
                          }
                        >
                          <span className="nav-session-main">
                            <span
                              className={`status-dot ${g.live ? 'is-live' : ''}`}
                              title={g.live ? 'Live' : 'Cached'}
                            />
                            <span className="nav-session-title">{label}</span>
                          </span>
                          <span className={`rev-badge ${isCurrent ? 'is-teal' : ''}`}>
                            r{g.revision}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn-delete-graph btn-delete-graph-sidebar"
                          onClick={() => handleRequestDelete(g)}
                          disabled={busyAction !== null}
                          title={`Delete ${label} (${shortId})`}
                          aria-label={`Delete ${label} (${shortId})`}
                        >
                          {isDeleting ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="sidebar-footer">
              <a href="/" className="sidebar-footer-link">
                <Home size={13} />
                <span>Home &amp; presets</span>
              </a>
            </div>
          </aside>
        )}

        {/* Full-bleed embedded calculator stage (never unmounted on UI changes) */}
        <main className="calc-stage">
          <div ref={calcContainerRef} className="calc-mount" />

          {mountError && (
            <div className="calc-overlay" role="alert">
              <div className="calc-overlay-card">
                <AlertCircle size={22} style={{ color: 'var(--danger)' }} aria-hidden="true" />
                <h2 className="calc-overlay-title">Calculator failed to initialize</h2>
                <p className="calc-overlay-text">{mountError}</p>
                <div className="calc-overlay-actions">
                  <a href="/" className="btn">
                    <Home size={13} />
                    <span>Back to home</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setMountAttempt((n) => n + 1)}
                  >
                    <RefreshCw size={13} />
                    <span>Retry</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {!mountError && !view?.ready && isSessionExpired && (
            <div className="calc-overlay" role="alert">
              <div className="calc-overlay-card">
                <AlertCircle size={22} style={{ color: 'var(--warn)' }} aria-hidden="true" />
                <h2 className="calc-overlay-title">Session expired</h2>
                <p className="calc-overlay-text">Sign in again to view and edit this graph.</p>
                <div className="calc-overlay-actions">
                  <a href="/" className="btn">
                    <Home size={13} />
                    <span>Dashboard</span>
                  </a>
                  <button type="button" className="btn btn-primary" onClick={handleSignIn}>
                    <span>Sign in</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {!mountError && !view && !isSessionExpired && (
            <div className="calc-overlay" role="status" aria-live="polite">
              <div className="calc-overlay-card">
                <Loader2 size={20} className="spin" style={{ color: 'var(--teal)' }} />
                <h2 className="calc-overlay-title">Connecting to workspace</h2>
                <p className="calc-overlay-text mono">{activeGraphId}</p>
              </div>
            </div>
          )}

          {hostedMode && !mountError && !isSessionExpired && view && !view.ready && view.error && (
            <div className="calc-overlay" role="alert">
              <div className="calc-overlay-card">
                <AlertCircle size={22} style={{ color: 'var(--danger)' }} aria-hidden="true" />
                <h2 className="calc-overlay-title">Could not load graph</h2>
                <p className="calc-overlay-text">{view.error}</p>
                <div className="calc-overlay-actions">
                  <a href="/" className="btn">
                    <Home size={13} />
                    <span>Dashboard</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void hostedHandleRef.current?.refresh({ forceDiscardDraft: true })}
                    disabled={Boolean(hostedState?.refreshing)}
                  >
                    <RefreshCw size={13} className={hostedState?.refreshing ? 'spin' : undefined} />
                    <span>Retry</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </main>

        {/* Collapsible Right Inspector Sidebar */}
        {inspectorTab !== null && (
          <aside className="sidebar sidebar-right" aria-label="Workspace inspector">
            <div className="sidebar-header" style={{ paddingLeft: 4 }}>
              <div className="inspector-tabs" role="tablist" aria-label="Inspector views">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'activity'}
                  className={`inspector-tab ${inspectorTab === 'activity' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('activity')}
                >
                  Activity
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'history'}
                  className={`inspector-tab ${inspectorTab === 'history' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('history')}
                >
                  History
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'ticker'}
                  className={`inspector-tab ${inspectorTab === 'ticker' ? 'is-active' : ''}`}
                  onClick={() => setInspectorTab('ticker')}
                >
                  Ticker
                </button>
              </div>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={() => setInspectorTab(null)}
                title="Close panel"
                aria-label="Close inspector panel"
              >
                <X size={13} />
              </button>
            </div>

            <div className="sidebar-scroll" role="tabpanel">
              {inspectorTab === 'activity' && (
                <div className="inspector-section">
                  <div className="inspector-section-head">
                    <span className="inspector-label">Session log</span>
                    <span className="tabular" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                      {orderedActivity.length}
                    </span>
                  </div>

                  {hostedMode && (
                    <div className="field-hint">
                      Local actions in this view. Remote edits appear after Refresh.
                    </div>
                  )}

                  {orderedActivity.length === 0 ? (
                    <div className="panel-empty">No activity recorded yet.</div>
                  ) : (
                    <div className="feed-list">
                      {orderedActivity.map((item, idx) => {
                        const actorLower = item.actor.toLowerCase();
                        const isAgent = actorLower.includes('agent') || actorLower.includes('mcp');
                        return (
                          <div key={`${item.at}-${item.action}-${idx}`} className="feed-item">
                            <div className="feed-item-top">
                              <span className="feed-item-action" title={item.action}>
                                {item.action}
                              </span>
                              <span className={`status-pill ${statusPillTone(item.status)}`}>
                                {item.status}
                              </span>
                            </div>
                            <div className="feed-item-meta">
                              <span className="feed-actor">
                                {isAgent ? <Bot size={12} /> : <User size={12} />}
                                <span>{item.actor}</span>
                              </span>
                              <span className="tabular" title={item.at}>
                                {formatTime(item.at)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {inspectorTab === 'history' && (
                <>
                  <div className="inspector-section">
                    <div className="inspector-section-head">
                      <span className="inspector-label">Snapshots</span>
                      <span className="tabular" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                        {snapshots.length}
                      </span>
                    </div>

                    <form className="snapshot-form" onSubmit={handleSaveSnapshot}>
                      <input
                        type="text"
                        className="input input-sm"
                        placeholder="Snapshot label…"
                        value={snapshotLabel}
                        onChange={(e) => setSnapshotLabel(e.target.value)}
                        maxLength={80}
                        aria-label="Snapshot label"
                      />
                      <button
                        type="submit"
                        className="btn btn-primary btn-sm"
                        disabled={!activeGraphId || !snapshotLabel.trim() || busyAction !== null}
                      >
                        {busyAction === 'snapshot' ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <BookmarkPlus size={13} />
                        )}
                        <span>Save</span>
                      </button>
                    </form>

                    {snapshots.length === 0 ? (
                      <div className="panel-empty">No named snapshots yet.</div>
                    ) : (
                      <div className="feed-list">
                        {snapshots.map((snap) => {
                          const confirmKey = `snap:${snap.snapshotId}`;
                          const confirming = confirmRestoreKey === confirmKey;
                          return (
                            <div key={snap.snapshotId} className="feed-item">
                              <div className="feed-item-top">
                                <span
                                  className="feed-item-title"
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                                  title={snap.label}
                                >
                                  <Bookmark size={12} style={{ color: 'var(--teal)', flexShrink: 0 }} />
                                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {snap.label}
                                  </span>
                                </span>
                                {!confirming && (
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => setConfirmRestoreKey(confirmKey)}
                                    disabled={!canMutate}
                                  >
                                    Restore
                                  </button>
                                )}
                              </div>
                              <div className="feed-item-meta">
                                <span className="tabular" title={snap.at}>
                                  {formatShortDateTime(snap.at)}
                                </span>
                              </div>
                              {confirming && (
                                <div className="feed-confirm">
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    onClick={() => handleRestoreSnapshot(snap)}
                                    disabled={!canMutate}
                                  >
                                    {busyAction === `snap-${snap.snapshotId}` ? (
                                      <Loader2 size={11} className="spin" />
                                    ) : (
                                      <Check size={11} />
                                    )}
                                    <span>Confirm restore</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-xs"
                                    onClick={() => setConfirmRestoreKey(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="inspector-section">
                    <div className="inspector-section-head">
                      <span className="inspector-label">Revisions</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={handleUndo}
                          disabled={!canMutate}
                          title="Undo"
                          aria-label="Undo"
                        >
                          <Undo2 size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={handleRedo}
                          disabled={!canMutate}
                          title="Redo"
                          aria-label="Redo"
                        >
                          <Redo2 size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-sm"
                          onClick={() => void loadHistory()}
                          disabled={loadingHistory}
                          title="Refresh history"
                          aria-label="Refresh history"
                        >
                          <RefreshCw size={12} className={loadingHistory ? 'spin' : undefined} />
                        </button>
                      </div>
                    </div>

                    {historyError && (
                      <div
                        className="inline-alert"
                        role="alert"
                        style={{ padding: '6px 8px', fontSize: 11.5 }}
                      >
                        <span className="inline-alert-text">{historyError}</span>
                      </div>
                    )}

                    {loadingHistory && orderedRevisions.length === 0 ? (
                      <div className="panel-empty">Loading revisions…</div>
                    ) : orderedRevisions.length === 0 ? (
                      <div className="panel-empty">No revisions recorded yet.</div>
                    ) : (
                      <div className="feed-list">
                        {orderedRevisions.map((rev) => {
                          const isCurrent = view?.revision === rev.revision;
                          const confirmKey = `rev:${rev.revision}`;
                          const confirming = confirmRestoreKey === confirmKey;
                          return (
                            <div
                              key={rev.revision}
                              className={`feed-item ${isCurrent ? 'is-current' : ''}`}
                            >
                              <div className="feed-item-top">
                                <span
                                  style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}
                                >
                                  <span className={`rev-badge ${isCurrent ? 'is-teal' : ''}`}>
                                    r{rev.revision}
                                  </span>
                                  <span className="feed-item-action" title={rev.action}>
                                    {rev.action}
                                  </span>
                                </span>
                                {isCurrent ? (
                                  <span className="tag tag-teal">Current</span>
                                ) : !confirming ? (
                                  <button
                                    type="button"
                                    className="btn btn-xs"
                                    onClick={() => setConfirmRestoreKey(confirmKey)}
                                    disabled={!canMutate}
                                    title={`Restore revision r${rev.revision}`}
                                  >
                                    <RotateCcw size={11} />
                                    <span>Restore</span>
                                  </button>
                                ) : null}
                              </div>
                              <div className="feed-item-meta">
                                <span className="feed-actor">{rev.actor}</span>
                                <span className="tabular" title={rev.at}>
                                  {formatShortDateTime(rev.at)}
                                </span>
                              </div>
                              {confirming && (
                                <div className="feed-confirm">
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    onClick={() => handleRestoreRevision(rev.revision)}
                                    disabled={!canMutate}
                                  >
                                    {busyAction === `rev-${rev.revision}` ? (
                                      <Loader2 size={11} className="spin" />
                                    ) : (
                                      <Check size={11} />
                                    )}
                                    <span>Confirm restore</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-xs"
                                    onClick={() => setConfirmRestoreKey(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}

              {inspectorTab === 'ticker' && (
                <form className="inspector-section" onSubmit={handleApplyTicker}>
                  <div className="inspector-section-head">
                    <span className="inspector-label">Ticker configuration</span>
                    <span
                      className={`status-pill ${
                        !view?.ticker ? 'is-slate' : view.ticker.playing ? 'is-live' : 'is-slate'
                      }`}
                    >
                      {!view?.ticker ? 'Unconfigured' : view.ticker.playing ? 'Running' : 'Stopped'}
                    </span>
                  </div>

                  {hostedMode && (
                    <div className="field-hint">
                      Apply commits to the cloud graph. Topbar play/pause runs a local preview only.
                    </div>
                  )}

                  <div className="field">
                    <label htmlFor="ticker-handler" className="field-label">
                      Action handler (LaTeX)
                    </label>
                    <input
                      id="ticker-handler"
                      type="text"
                      className="input mono"
                      placeholder="t\to t+0.03"
                      value={tickerHandler}
                      onChange={(e) => {
                        setTickerHandler(e.target.value);
                        setTickerDirty(true);
                      }}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="ticker-minstep" className="field-label">
                      Minimum step (ms or LaTeX)
                    </label>
                    <input
                      id="ticker-minstep"
                      type="text"
                      className="input mono"
                      placeholder="30"
                      value={tickerMinStep}
                      onChange={(e) => {
                        setTickerMinStep(e.target.value);
                        setTickerDirty(true);
                      }}
                    />
                    <span
                      className="field-hint"
                      style={tickerBelowFloor ? { color: 'var(--warn)' } : undefined}
                    >
                      {tickerBelowFloor
                        ? 'Values below 16 ms are clamped by the server floor.'
                        : 'Server enforces a ≥ 16 ms minimum interval.'}
                    </span>
                  </div>

                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={tickerOpen}
                      onChange={(e) => {
                        setTickerOpen(e.target.checked);
                        setTickerDirty(true);
                      }}
                    />
                    <span>Show ticker bar in calculator</span>
                  </label>

                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={tickerPlaying}
                      onChange={(e) => {
                        setTickerPlaying(e.target.checked);
                        setTickerDirty(true);
                      }}
                    />
                    <span>Playing</span>
                  </label>

                  <div className="ticker-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={!canMutate}>
                      {busyAction === 'ticker-save' ? (
                        <Loader2 size={13} className="spin" />
                      ) : (
                        <Check size={13} />
                      )}
                      <span>Apply ticker</span>
                    </button>
                    {tickerDirty && view?.ticker && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setTickerHandler(view.ticker!.handlerLatex);
                          setTickerMinStep(view.ticker!.minStepLatex);
                          setTickerOpen(view.ticker!.open);
                          setTickerPlaying(view.ticker!.playing);
                          setTickerDirty(false);
                        }}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </form>
              )}
            </div>

            {inspectorTab === 'activity' && (
              <div className="sidebar-footer">
                <span className={`status-pill ${view?.paused ? 'is-warn' : 'is-live'}`}>
                  {view?.paused ? 'Agent paused' : 'Agent allowed'}
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={handleTogglePause}
                  disabled={!view?.graphId || busyAction !== null || isSessionExpired}
                >
                  {view?.paused ? <Shield size={11} /> : <ShieldOff size={11} />}
                  <span>{view?.paused ? 'Resume' : 'Pause'}</span>
                </button>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* New blank graph dialog */}
      {newGraphModalOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setNewGraphModalOpen(false);
          }}
        >
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="new-graph-title">
            <div className="modal-header">
              <h2 id="new-graph-title" className="modal-title">
                New blank graph
              </h2>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                onClick={() => setNewGraphModalOpen(false)}
                aria-label="Close dialog"
              >
                <X size={14} />
              </button>
            </div>
            <form
              onSubmit={handleCreateGraph}
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <div className="field">
                <label htmlFor="modal-graph-title" className="field-label">
                  Title
                </label>
                <input
                  id="modal-graph-title"
                  type="text"
                  className="input"
                  placeholder="Untitled graph"
                  value={newGraphTitle}
                  onChange={(e) => setNewGraphTitle(e.target.value)}
                  maxLength={120}
                  autoFocus
                />
              </div>
              <div className="modal-actions">
                <button type="button" className="btn" onClick={() => setNewGraphModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
                  {busyAction === 'create' ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
                  <span>Create</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deleteTarget && (
        <DeleteGraphDialog
          graph={deleteTarget}
          isCurrent={deleteTarget.graphId === activeGraphId}
          deleting={deletingId !== null}
          error={deleteError}
          onCancel={handleCloseDelete}
          onConfirm={() => void handleConfirmDelete()}
        />
      )}

      <ToastRegion toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

/* ==========================================================================
   Bootstrap
   ========================================================================== */

function App() {
  const sessionGraphId = parseSessionGraphId(window.location.pathname);
  return sessionGraphId ? <SessionWorkspace urlGraphId={sessionGraphId} /> : <HomeScreen />;
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Missing #root mount element.');
}

createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
