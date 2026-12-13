import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp, type SettingsSection } from '../app/state';
import {
  emptyFilters,
  queryKeys,
  useCatalog,
  useClient,
  useDocuments,
  useHomeSummary,
  useSidebar,
  type BackupStatus,
  type DocumentFlag,
  type DocumentRecord,
  type HomeCategorySlice,
  type MailStatus,
  type SortOrder,
  type TelegramStatus,
  type WatchFolderStatus,
} from '../client';
import { requestImport } from '../import/actions';
import { InboxOrganizer } from '../inbox/InboxOrganizer';
import { toggleStar } from '../library/actions';
import { enterPassword } from '../reader/actions';
import { AddMenu } from '../shell/Topbar';
import { Avatar, Button, FolderIcon, Icon, Logo, formatBytes, formatDocDate } from '../ui';
import './home.css';

const WIDGETS_KEY = 'folio.homeWidgets';

export interface HomeWidgets {
  pulse: boolean;
  upcoming: boolean;
  household: boolean;
  vault: boolean;
}

const DEFAULT_WIDGETS: HomeWidgets = {
  pulse: true,
  upcoming: true,
  household: true,
  vault: true,
};

function loadWidgets(): HomeWidgets {
  try {
    const raw = localStorage.getItem(WIDGETS_KEY);
    if (!raw) return DEFAULT_WIDGETS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_WIDGETS;
    const o = parsed as Record<string, unknown>;
    return {
      pulse: typeof o.pulse === 'boolean' ? o.pulse : true,
      upcoming: typeof o.upcoming === 'boolean' ? o.upcoming : true,
      household: typeof o.household === 'boolean' ? o.household : true,
      vault: typeof o.vault === 'boolean' ? o.vault : true,
    };
  } catch {
    return DEFAULT_WIDGETS;
  }
}

function saveWidgets(widgets: HomeWidgets): void {
  try {
    localStorage.setItem(WIDGETS_KEY, JSON.stringify(widgets));
  } catch {
    // storage unavailable
  }
}

type DeskTab = 'recent' | 'starred' | 'review';
type PulseTab = 'mix' | 'activity';
type ActivityMetric = 'added' | 'docDate';

const CHART_COLORS = [
  'var(--home-chart-a)',
  'var(--home-chart-b)',
  'var(--home-chart-c)',
  'var(--home-chart-d)',
  'var(--home-chart-e)',
  'var(--home-chart-f)',
] as const;

const FLAG_SHORT: Record<DocumentFlag, string> = {
  indexing: 'Indexing',
  needsPassword: 'Locked',
  previewUnavailable: 'No preview',
  poorScan: 'Poor scan',
  originalMissing: 'Missing file',
  ocrUnavailable: 'No OCR',
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function greetingForHour(hour = new Date().getHours()): string {
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function formatRelativeImport(ms: number): string {
  const now = new Date();
  const d = new Date(ms);
  const startNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startThen = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startNow - startThen) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return `${days}d ago`;
  return d.getFullYear() === now.getFullYear()
    ? `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`
    : `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

function formatMonthKey(ym: string, style: 'short' | 'full' = 'short'): string {
  const [y, m] = ym.split('-').map(Number);
  const name = MONTHS_SHORT[(m || 1) - 1] ?? ym;
  if (style === 'full') return `${name} ${y}`;
  return name.slice(0, 1);
}

function sliceKey(c: HomeCategorySlice): string {
  return c.categoryId ?? '__uncategorized';
}

function sliceColor(c: HomeCategorySlice, index: number): string {
  if (c.categoryId === null) return 'var(--home-chart-f)';
  return CHART_COLORS[index % (CHART_COLORS.length - 1)];
}

function emblemAccent(doc: DocumentRecord, categoryName?: string): string {
  if (doc.flags.includes('needsPassword') || doc.flags.includes('originalMissing')) return 'var(--home-chart-a)';
  const key = (categoryName ?? '').toLowerCase();
  if (key.includes('receipt') || key.includes('invoice')) return 'var(--home-chart-a)';
  if (key.includes('policy') || key.includes('statement') || key.includes('medical')) return 'var(--home-chart-b)';
  if (key.includes('contract') || key.includes('legal')) return 'var(--home-chart-c)';
  if (key.includes('report') || key.includes('finance') || key.includes('tax')) return 'var(--home-chart-d)';
  if (key.includes('travel')) return 'var(--home-chart-e)';
  return 'var(--home-chart-f)';
}

function MiniPaperEmblem({ doc, categoryName }: { doc: DocumentRecord; categoryName?: string }) {
  const stripe = emblemAccent(doc, categoryName);
  const isReceipt = (categoryName ?? '').toLowerCase().includes('receipt');
  const isFinance =
    (categoryName ?? '').toLowerCase().includes('statement') || (categoryName ?? '').toLowerCase().includes('report');

  return (
    <svg width="26" height="32" viewBox="0 0 26 32" className="home-emblem" aria-hidden="true">
      <path
        d="M2 3a2 2 0 0 1 2-2h13l7 7v21a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V3z"
        fill="var(--bg-card)"
        stroke="var(--line)"
        strokeWidth="1.2"
      />
      <path d="M17 1v5a2 2 0 0 0 2 2h5" fill="var(--bg-well)" stroke="var(--line)" strokeWidth="1" />
      <rect x="6" y="7" width="9" height="3" rx="1" fill={stripe} />
      {isReceipt ? (
        <>
          <line x1="6" y1="15" x2="15" y2="15" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.3" />
          <line x1="6" y1="19" x2="18" y2="19" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.3" />
          <rect x="6" y="23" width="14" height="2.5" rx="1" fill={stripe} />
        </>
      ) : isFinance ? (
        <polyline
          points="6,23 10,19 14,21 20,14"
          fill="none"
          stroke={stripe}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <line x1="6" y1="15" x2="19" y2="15" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.3" />
          <line x1="6" y1="19" x2="17" y2="19" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.3" />
          <line x1="6" y1="23" x2="14" y2="23" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.3" />
        </>
      )}
    </svg>
  );
}

interface VaultSummary {
  warn: boolean;
  headline: string;
  detail: string;
  target: SettingsSection;
}

function summarizeVault(
  backup?: BackupStatus,
  mail?: MailStatus,
  telegram?: TelegramStatus,
  watch?: WatchFolderStatus | null,
): VaultSummary {
  if (mail?.state === 'needsReconnect') {
    return { warn: true, headline: 'Action needed', detail: 'Mail needs reconnect', target: 'mail' };
  }
  if (telegram?.state === 'needsReconnect') {
    return { warn: true, headline: 'Action needed', detail: 'Telegram needs reconnect', target: 'telegram' };
  }
  if (watch && !watch.available) {
    return { warn: true, headline: 'Action needed', detail: 'Watch folder unavailable', target: 'import' };
  }
  if (backup && (backup.lastVerifiedAt === null || backup.stale)) {
    return {
      warn: true,
      headline: backup.lastVerifiedAt === null ? 'No backup' : 'Backup due',
      detail: backup.lastVerifiedAt === null ? 'Back up your library' : 'Backup overdue',
      target: 'backup',
    };
  }
  const active: string[] = [];
  if (backup?.lastVerifiedAt) active.push('Backup ok');
  if (mail?.state === 'connected') active.push('Mail');
  if (telegram?.state === 'connected') active.push('Telegram');
  if (watch?.available) active.push('Watch');
  return {
    warn: false,
    headline: 'Healthy',
    detail: active.length > 0 ? active.join(' · ') : 'Local vault ready',
    target: 'backup',
  };
}

export function HomeView() {
  const client = useClient();
  const catalog = useCatalog();
  const { data: sidebar } = useSidebar();
  const { data: summary } = useHomeSummary();
  const open = useApp((s) => s.open);
  const setScope = useApp((s) => s.setScope);
  const openLibraryWithFilters = useApp((s) => s.openLibraryWithFilters);
  const openSettings = useApp((s) => s.openSettings);

  const [widgets, setWidgets] = useState<HomeWidgets>(loadWidgets);
  const [customizing, setCustomizing] = useState(false);
  const customizeRef = useRef<HTMLDivElement>(null);

  const [deskTab, setDeskTab] = useState<DeskTab>('recent');
  const [recentSort, setRecentSort] = useState<SortOrder>('recentlyAdded');
  const [upcomingOpen, setUpcomingOpen] = useState(true);
  const [pulseTab, setPulseTab] = useState<PulseTab>('mix');
  const [activityMetric, setActivityMetric] = useState<ActivityMetric>('added');
  const [selectedSlice, setSelectedSlice] = useState<string | null>(null);
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);
  const [organizing, setOrganizing] = useState(false);

  // Live intake & backup statuses (shared query keys with Settings)
  const backup = useQuery({ queryKey: queryKeys.backupStatus, queryFn: () => client.getBackupStatus() });
  const mail = useQuery({ queryKey: queryKeys.mailStatus, queryFn: () => client.getMailStatus() });
  const telegram = useQuery({ queryKey: queryKeys.telegramStatus, queryFn: () => client.getTelegramStatus() });
  const watch = useQuery({ queryKey: queryKeys.watchFolder, queryFn: () => client.getWatchFolder() });

  const recentQuery = useDocuments({
    scope: { kind: 'recent' },
    filters: emptyFilters(),
    sort: recentSort,
    limit: 6,
  });
  const starredQuery = useDocuments({
    scope: { kind: 'starred' },
    filters: emptyFilters(),
    sort: 'newest',
    limit: 6,
  });

  // Close Customize popover on outside click or Escape
  useEffect(() => {
    if (!customizing) return;
    const onPointer = (e: globalThis.MouseEvent) => {
      if (!customizeRef.current?.contains(e.target as Node)) setCustomizing(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setCustomizing(false);
      }
    };
    document.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [customizing]);

  const toggleWidget = (key: keyof HomeWidgets) => {
    setWidgets((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      saveWidgets(next);
      return next;
    });
  };

  const docCount = summary?.documentCount ?? sidebar?.status.documentCount ?? 0;
  const totalBytes = summary?.totalBytes ?? 0;
  const inboxCount = summary?.inboxCount ?? sidebar?.inboxCount ?? 0;
  const addedThisMonth = summary?.addedThisMonth ?? 0;
  const addedLastMonth = summary?.addedLastMonth ?? 0;
  const indexedCount = summary?.indexedCount ?? docCount;
  const pendingJobs = summary?.pendingJobs ?? sidebar?.status.pendingJobs ?? 0;
  const needsReviewCount = summary?.needsReviewCount ?? 0;
  const attention = summary?.attention;
  const flaggedDocs = attention?.totalFlaggedDocs ?? 0;
  const needsPassword = attention?.needsPassword ?? 0;

  const delta = addedThisMonth - addedLastMonth;
  const deltaText =
    addedLastMonth === 0 && addedThisMonth === 0
      ? 'Quiet month so far'
      : delta > 0
        ? `+${delta} vs last month`
        : delta < 0
          ? `${delta} vs last month`
          : 'Same as last month';

  const indexText =
    pendingJobs === 0 && indexedCount === docCount
      ? '100% indexed'
      : `${indexedCount}/${docCount} indexed · ${pendingJobs} pending`;

  const vaultSummary = summarizeVault(backup.data, mail.data, telegram.data, watch.data);

  const deskItems: DocumentRecord[] = useMemo(() => {
    if (deskTab === 'recent') return (recentQuery.data?.items ?? []).slice(0, 6);
    if (deskTab === 'starred') return (starredQuery.data?.items ?? []).slice(0, 6);
    return (summary?.needsReviewItems ?? []).slice(0, 6);
  }, [deskTab, recentQuery.data?.items, starredQuery.data?.items, summary?.needsReviewItems]);

  const deskScopeTarget = deskTab === 'starred' ? ({ kind: 'starred' } as const) : deskTab === 'review' ? ({ kind: 'inbox' } as const) : ({ kind: 'recent' } as const);

  const categories = summary?.categories ?? [];
  const totalCategoryCount = categories.reduce((sum, c) => sum + c.count, 0);
  const activeCatIndex = categories.findIndex((c) => sliceKey(c) === selectedSlice);
  const activeCat = activeCatIndex >= 0 ? categories[activeCatIndex] : undefined;

  const activity = summary?.activity ?? [];
  const maxActivity = Math.max(
    1,
    ...activity.map((p) => (activityMetric === 'added' ? p.addedCount : p.docDateCount)),
  );
  const activeMonthPoint = activity.find((p) => p.month === selectedMonth);
  const totalActivity = activity.reduce((sum, p) => sum + (activityMetric === 'added' ? p.addedCount : p.docDateCount), 0);

  const people = sidebar?.people ?? [];
  const topFolders = useMemo(
    () =>
      [...(sidebar?.folders ?? [])]
        .sort((a, b) => b.documentCount - a.documentCount || a.name.localeCompare(b.name))
        .slice(0, 4),
    [sidebar?.folders],
  );
  const savedViews = (sidebar?.savedViews ?? []).slice(0, 4);

  return (
    <div className="home-root">
      <div className="home-inner">
        {/* 1. Editorial Header */}
        <header className="home-head">
          <div className="home-head-copy">
            <h1 className="home-greeting">{greetingForHour()}</h1>
            <p className="home-subtitle mono">
              {docCount} {docCount === 1 ? 'document' : 'documents'} · {formatBytes(totalBytes)} local · All originals preserved
            </p>
          </div>
          <div className="home-actions">
            <Button icon="scan" onClick={() => requestImport('scan')}>
              Scan
            </Button>
            <Button icon="receipt" onClick={() => requestImport('receipt')}>
              Scan receipt
            </Button>
            <Button icon="phone" onClick={() => requestImport('phone')}>
              Phone capture
            </Button>
            <AddMenu />
            <div className="home-customize-wrap" ref={customizeRef}>
              <Button
                icon="sliders"
                aria-expanded={customizing}
                aria-haspopup="dialog"
                onClick={() => setCustomizing((v) => !v)}
              >
                Customize
              </Button>
              {customizing && (
                <div className="home-popover" role="dialog" aria-label="Customize home widgets">
                  <div className="home-popover-title">Visible Home Widgets</div>
                  <label className="home-popover-item">
                    <span>Library Pulse</span>
                    <input
                      type="checkbox"
                      checked={widgets.pulse}
                      onChange={() => toggleWidget('pulse')}
                    />
                  </label>
                  <label className="home-popover-item">
                    <span>Upcoming &amp; Reminders</span>
                    <input
                      type="checkbox"
                      checked={widgets.upcoming}
                      onChange={() => toggleWidget('upcoming')}
                    />
                  </label>
                  <label className="home-popover-item">
                    <span>Household &amp; Quick Jump</span>
                    <input
                      type="checkbox"
                      checked={widgets.household}
                      onChange={() => toggleWidget('household')}
                    />
                  </label>
                  <label className="home-popover-item">
                    <span>Vault &amp; Live Intakes</span>
                    <input
                      type="checkbox"
                      checked={widgets.vault}
                      onChange={() => toggleWidget('vault')}
                    />
                  </label>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* 2. Unified 4-Cell Horizon Strip */}
        <section className="home-card home-horizon" aria-label="Library overview">
          <div className="home-hcell">
            <div className="home-hcell-top">
              <span className="home-hcell-label">Waiting in Inbox</span>
              {(flaggedDocs > 0 || needsPassword > 0) && (
                <button
                  type="button"
                  className="home-attention-pill"
                  onClick={() => setDeskTab('review')}
                >
                  {needsPassword > 0 ? `${needsPassword} locked` : `${flaggedDocs} need attention`}
                </button>
              )}
            </div>
            <div className="home-hcell-bottom">
              <span className="home-hcell-value mono">{inboxCount}</span>
              <button
                type="button"
                className="home-link-btn"
                onClick={() => {
                  if (inboxCount > 0) setOrganizing(true);
                  else setScope({ kind: 'inbox' });
                }}
              >
                Organize with AI →
              </button>
            </div>
          </div>

          <div className="home-hcell">
            <div className="home-hcell-top">
              <span className="home-hcell-label">Added This Month</span>
            </div>
            <div className="home-hcell-bottom">
              <span className="home-hcell-value mono">{addedThisMonth}</span>
              <span className="home-hcell-meta">{deltaText}</span>
            </div>
          </div>

          <div className="home-hcell">
            <div className="home-hcell-top">
              <span className="home-hcell-label">Storage &amp; Index</span>
            </div>
            <div className="home-hcell-bottom">
              <span className="home-hcell-value is-sm mono">{formatBytes(totalBytes)}</span>
              <span className="home-hcell-meta">{indexText}</span>
            </div>
          </div>

          <div className="home-hcell">
            <div className="home-hcell-top">
              <span className="home-hcell-label">Vault &amp; Intakes</span>
            </div>
            <button
              type="button"
              className="home-hcell-vault"
              onClick={() => openSettings(vaultSummary.target)}
            >
              <span className={`home-health-badge${vaultSummary.warn ? ' is-warn' : ''}`}>
                <span className={`home-status-dot ${vaultSummary.warn ? 'is-warn' : 'is-ok'}`} aria-hidden="true" />
                {vaultSummary.headline}
              </span>
              <span className="home-hcell-meta">{vaultSummary.detail}</span>
            </button>
          </div>
        </section>

        {/* 3. Asymmetric 2-Column Editorial Grid */}
        <div className="home-grid">
          {/* Left Column */}
          <div className="home-col">
            <section className="home-card home-desk" aria-label="Document desk">
              <div className="home-card-head">
                <div className="home-desk-controls">
                  <div className="home-seg" role="tablist" aria-label="Document desk">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={deskTab === 'recent'}
                      className="home-seg-btn"
                      onClick={() => setDeskTab('recent')}
                    >
                      Recent
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={deskTab === 'starred'}
                      className="home-seg-btn"
                      onClick={() => setDeskTab('starred')}
                    >
                      Starred
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={deskTab === 'review'}
                      className="home-seg-btn"
                      onClick={() => setDeskTab('review')}
                    >
                      Needs Review
                      {needsReviewCount > 0 && <span className="home-seg-count mono">{needsReviewCount}</span>}
                    </button>
                  </div>
                  {deskTab === 'recent' && (
                    <div className="home-sort-seg" role="group" aria-label="Recent sort order">
                      <button
                        type="button"
                        className="home-sort-btn"
                        aria-pressed={recentSort === 'recentlyAdded'}
                        onClick={() => setRecentSort('recentlyAdded')}
                      >
                        Added
                      </button>
                      <button
                        type="button"
                        className="home-sort-btn"
                        aria-pressed={recentSort === 'newest'}
                        onClick={() => setRecentSort('newest')}
                      >
                        Doc date
                      </button>
                    </div>
                  )}
                </div>
                <div className="home-desk-right">
                  <button
                    type="button"
                    className="home-link-btn"
                    onClick={() => setScope(deskScopeTarget)}
                  >
                    Open Library →
                  </button>
                </div>
              </div>

              {summary && summary.documentCount === 0 && deskTab === 'recent' ? (
                <div className="home-onboarding">
                  <Logo size={26} />
                  <p className="home-empty-title">Start your library</p>
                  <p className="home-empty-text">
                    Add files or scan your first paper. Folio keeps your originals untouched and indexes everything locally.
                  </p>
                  <div className="home-onboarding-actions">
                    <AddMenu />
                    <Button icon="scan" onClick={() => requestImport('scan')}>
                      Scan
                    </Button>
                  </div>
                </div>
              ) : deskItems.length === 0 ? (
                <div className="home-empty">
                  <p className="home-empty-title">
                    {deskTab === 'recent'
                      ? 'No recent documents in the last 30 days'
                      : deskTab === 'starred'
                        ? 'No starred documents yet'
                        : 'Inbox and attention queue are clear'}
                  </p>
                  <p className="home-empty-text">
                    {deskTab === 'recent'
                      ? 'Documents you import or scan appear here for quick access.'
                      : deskTab === 'starred'
                        ? 'Star important contracts, policies, or receipts to keep them close.'
                        : 'All incoming files and recovery checks are up to date.'}
                  </p>
                </div>
              ) : (
                <div className="home-doc-list" role="list" aria-label="Document desk items">
                  {deskItems.map((doc) => {
                    const folderName = doc.folderId
                      ? catalog.folders.get(doc.folderId)?.name
                      : doc.reviewState === 'inbox'
                        ? 'Inbox'
                        : 'Unfiled';
                    const category = doc.categoryId ? catalog.categories.get(doc.categoryId) : undefined;
                    const primaryPerson = doc.people[0] ? catalog.people.get(doc.people[0].personId) : undefined;
                    const needsPwd = doc.flags.includes('needsPassword');
                    const dateLabel =
                      deskTab === 'recent' && recentSort === 'recentlyAdded'
                        ? formatRelativeImport(doc.addedAt)
                        : formatDocDate(doc.date);

                    return (
                      <div key={doc.id} className="home-doc-row" role="listitem">
                        <button
                          type="button"
                          className="home-doc-open"
                          data-doc-id={doc.id}
                          onClick={() => open(doc.id)}
                        >
                          <MiniPaperEmblem doc={doc} categoryName={category?.name} />
                          <span className="home-doc-text">
                            <span className="home-doc-title trunc">{doc.title}</span>
                            <span className="home-doc-meta">
                              <span className="trunc">
                                {folderName}
                                {category ? ` · ${category.name}` : ''}
                                {` · ${doc.format}`}
                              </span>
                              {doc.flags.slice(0, 1).map((f) => (
                                <span key={f} className="home-doc-flag">
                                  {FLAG_SHORT[f]}
                                </span>
                              ))}
                            </span>
                          </span>
                          <span className="home-doc-aside">
                            {primaryPerson && (
                              <Avatar name={primaryPerson.name} seed={primaryPerson.id} size={20} />
                            )}
                            <span className="home-doc-date mono">{dateLabel}</span>
                          </span>
                        </button>
                        <span className="home-doc-actions">
                          {needsPwd && (
                            <Button
                              className="home-unlock-btn"
                              icon="lock"
                              onClick={() => enterPassword(doc)}
                            >
                              Unlock
                            </Button>
                          )}
                          <button
                            type="button"
                            className={`home-star-btn${doc.starred ? ' is-starred' : ''}`}
                            aria-pressed={doc.starred}
                            aria-label={doc.starred ? `Remove star from ${doc.title}` : `Star ${doc.title}`}
                            onClick={() => void toggleStar(client, doc)}
                          >
                            <Icon name="star" size={14} filled={doc.starred} />
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {widgets.upcoming && (
              <section className="home-card home-upcoming" aria-label="Upcoming and reminders">
                <button
                  type="button"
                  className="home-upcoming-toggle"
                  aria-expanded={upcomingOpen}
                  onClick={() => setUpcomingOpen((v) => !v)}
                >
                  <span className="home-upcoming-head">
                    <h2 className="home-card-title">Upcoming &amp; Reminders</h2>
                    <span className="home-badge">Future-ready</span>
                  </span>
                  <Icon name={upcomingOpen ? 'up' : 'down'} size={14} />
                </button>
                {upcomingOpen && (
                  <div className="home-upcoming-body">
                    <Icon name="calendar" size={16} />
                    <div>
                      <div className="home-upcoming-copy-title">No deadlines or renewal cutoffs tracked yet</div>
                      <p className="home-upcoming-copy-sub">
                        Lease notice periods, insurance renewals, passport validity checks, and warranty cutoffs will surface here as clause reminders arrive.
                      </p>
                    </div>
                  </div>
                )}
              </section>
            )}
          </div>

          {/* Right Column */}
          <div className="home-col">
            {widgets.pulse && (
              <section className="home-card home-pulse" aria-label="Library pulse">
                <div className="home-card-head">
                  <h2 className="home-card-title">Library Pulse</h2>
                  <div className="home-seg" role="tablist" aria-label="Library pulse view">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pulseTab === 'mix'}
                      className="home-seg-btn"
                      onClick={() => setPulseTab('mix')}
                    >
                      Mix
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pulseTab === 'activity'}
                      className="home-seg-btn"
                      onClick={() => setPulseTab('activity')}
                    >
                      Activity
                    </button>
                  </div>
                </div>

                {pulseTab === 'mix' ? (
                  categories.length === 0 || totalCategoryCount === 0 ? (
                    <div className="home-empty">
                      <p className="home-empty-title">No category mix yet</p>
                      <p className="home-empty-text">Import or categorize documents to see your library composition.</p>
                    </div>
                  ) : (
                    <>
                      <div className="home-mix-bar" role="img" aria-label="Library category composition">
                        {categories.map((cat, idx) => {
                          const key = sliceKey(cat);
                          const pct = Math.max(1, Math.round((cat.count / totalCategoryCount) * 100));
                          const dimmed = selectedSlice !== null && selectedSlice !== key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`home-mix-seg${dimmed ? ' is-dim' : ''}`}
                              style={{ width: `${pct}%`, background: sliceColor(cat, idx) }}
                              aria-label={`${cat.name}: ${cat.count} documents`}
                              aria-pressed={selectedSlice === key}
                              onClick={() => setSelectedSlice((cur) => (cur === key ? null : key))}
                            />
                          );
                        })}
                      </div>

                      {activeCat && (
                        <div className="home-mix-detail">
                          <span>
                            <strong>{activeCat.name}</strong> · {activeCat.count} {activeCat.count === 1 ? 'doc' : 'docs'} (
                            {Math.round((activeCat.count / Math.max(1, totalCategoryCount)) * 100)}% ·{' '}
                            {formatBytes(activeCat.bytes)})
                          </span>
                          <button
                            type="button"
                            className="home-link-btn"
                            onClick={() => {
                              if (activeCat.categoryId) {
                                openLibraryWithFilters({ ...emptyFilters(), categoryIds: [activeCat.categoryId] });
                              } else {
                                setScope({ kind: 'library' });
                              }
                            }}
                          >
                            Filter Library →
                          </button>
                        </div>
                      )}

                      <div className="home-mix-legend">
                        {categories.map((cat, idx) => {
                          const key = sliceKey(cat);
                          const selected = selectedSlice === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className={`home-legend-item${selected ? ' is-selected' : ''}`}
                              aria-pressed={selected}
                              onClick={() => setSelectedSlice((cur) => (cur === key ? null : key))}
                            >
                              <span className="home-legend-left">
                                <span className="home-swatch" style={{ background: sliceColor(cat, idx) }} />
                                <span className="trunc">{cat.name}</span>
                              </span>
                              <span className="home-legend-count mono">{cat.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )
                ) : (
                  <>
                    <div className="home-activity-top">
                      <div className="home-sort-seg" role="group" aria-label="Activity metric">
                        <button
                          type="button"
                          className="home-sort-btn"
                          aria-pressed={activityMetric === 'added'}
                          onClick={() => setActivityMetric('added')}
                        >
                          Added
                        </button>
                        <button
                          type="button"
                          className="home-sort-btn"
                          aria-pressed={activityMetric === 'docDate'}
                          onClick={() => setActivityMetric('docDate')}
                        >
                          Doc date
                        </button>
                      </div>
                      {activeMonthPoint ? (
                        <span className="home-activity-pill mono">
                          {formatMonthKey(activeMonthPoint.month, 'full')}:{' '}
                          {activityMetric === 'added' ? activeMonthPoint.addedCount : activeMonthPoint.docDateCount} docs
                        </span>
                      ) : (
                        <span className="mono">{totalActivity} total (12 mo)</span>
                      )}
                    </div>

                    <div className="home-activity-chart">
                      <svg
                        viewBox="0 0 360 124"
                        className="home-activity-svg"
                        role="img"
                        aria-label="12-month filing activity"
                      >
                        <line x1="4" y1="96" x2="356" y2="96" stroke="var(--line)" strokeWidth="1" />
                        {activity.map((point, idx) => {
                          const count = activityMetric === 'added' ? point.addedCount : point.docDateCount;
                          const x = 6 + idx * 29.5;
                          const barH = count === 0 ? 3 : Math.max(6, Math.round((count / maxActivity) * 76));
                          const y = 96 - barH;
                          const isSelected = selectedMonth === point.month;
                          const fill = isSelected
                            ? 'var(--accent)'
                            : count === 0
                              ? 'var(--line)'
                              : 'var(--home-chart-c)';
                          const opacity = selectedMonth && !isSelected ? 0.35 : 0.92;
                          return (
                            <g
                              key={point.month}
                              className="home-bar-hit"
                              role="button"
                              tabIndex={0}
                              aria-label={`${formatMonthKey(point.month, 'full')}: ${count} ${count === 1 ? 'document' : 'documents'}`}
                              aria-pressed={isSelected}
                              onClick={() => setSelectedMonth((cur) => (cur === point.month ? null : point.month))}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setSelectedMonth((cur) => (cur === point.month ? null : point.month));
                                }
                              }}
                            >
                              <rect x={x} y={y} width="17" height={barH} rx="3.5" fill={fill} opacity={opacity} />
                              <text
                                x={x + 8.5}
                                y="114"
                                textAnchor="middle"
                                fontSize="11"
                                fill="var(--ink-3)"
                              >
                                {formatMonthKey(point.month, 'short')}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  </>
                )}
              </section>
            )}

            {widgets.household && (
              <section className="home-card home-household" aria-label="Household and quick jump">
                <h2 className="home-card-title">Household &amp; Quick Jump</h2>
                {people.length > 0 && (
                  <div className="home-people-row">
                    {people.map((person) => (
                      <button
                        key={person.id}
                        type="button"
                        className="home-person-chip"
                        onClick={() => setScope({ kind: 'person', id: person.id })}
                      >
                        <Avatar name={person.name} seed={person.id} size={20} />
                        <span className="home-person-name">{person.name}</span>
                        <span className="home-person-count mono">{person.documentCount}</span>
                      </button>
                    ))}
                  </div>
                )}

                {topFolders.length > 0 || savedViews.length > 0 ? (
                  <div className="home-jump-grid">
                    {topFolders.map((folder) => (
                      <button
                        key={folder.id}
                        type="button"
                        className="home-jump-btn"
                        onClick={() => setScope({ kind: 'folder', id: folder.id })}
                      >
                        <span className="home-jump-lead">
                          <FolderIcon size={15} />
                          <span className="trunc">{folder.name}</span>
                        </span>
                        <span className="home-jump-meta mono">{folder.documentCount}</span>
                      </button>
                    ))}
                    {savedViews.map((view) => (
                      <button
                        key={view.id}
                        type="button"
                        className="home-jump-btn"
                        onClick={() => setScope({ kind: 'savedView', id: view.id })}
                      >
                        <span className="home-jump-lead">
                          <Icon name="view" size={14} />
                          <span className="trunc">{view.name}</span>
                        </span>
                        <span className="home-jump-meta">View</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="home-empty-text">Add folders, people, or saved views for 1-click navigation.</p>
                )}
              </section>
            )}

            {widgets.vault && (
              <section className="home-card home-vault" aria-label="Vault and live intakes">
                <h2 className="home-card-title">Vault &amp; Live Intakes</h2>
                <div className="home-vault-list">
                  <VaultRow
                    label="Encrypted Backup"
                    tone={
                      !backup.data
                        ? 'off'
                        : backup.data.lastVerifiedAt === null || backup.data.stale
                          ? 'warn'
                          : 'ok'
                    }
                    summary={
                      !backup.data
                        ? 'Checking…'
                        : backup.data.lastVerifiedAt === null
                          ? 'No verified backup'
                          : backup.data.stale
                            ? `Overdue · ${formatRelativeImport(backup.data.lastVerifiedAt)}`
                            : `Verified ${formatRelativeImport(backup.data.lastVerifiedAt)}`
                    }
                    onClick={() => openSettings('backup')}
                  />
                  <VaultRow
                    label="Gmail Intake"
                    tone={
                      !mail.data
                        ? 'off'
                        : mail.data.state === 'connected'
                          ? 'ok'
                          : mail.data.state === 'needsReconnect'
                            ? 'warn'
                            : 'off'
                    }
                    summary={
                      !mail.data
                        ? 'Checking…'
                        : mail.data.state === 'connected'
                          ? `Connected · ${mail.data.imported} imported`
                          : mail.data.state === 'needsReconnect'
                            ? 'Needs reconnect'
                            : 'Off'
                    }
                    onClick={() => openSettings('mail')}
                  />
                  <VaultRow
                    label="Telegram Bot"
                    tone={
                      !telegram.data
                        ? 'off'
                        : telegram.data.state === 'connected'
                          ? 'ok'
                          : telegram.data.state === 'needsReconnect' || telegram.data.state === 'pairing'
                            ? 'warn'
                            : 'off'
                    }
                    summary={
                      !telegram.data
                        ? 'Checking…'
                        : telegram.data.state === 'connected'
                          ? `${telegram.data.botUsername ? `@${telegram.data.botUsername}` : 'Connected'} · ${telegram.data.imported} imported`
                          : telegram.data.state === 'pairing'
                            ? 'Waiting to pair'
                            : telegram.data.state === 'needsReconnect'
                              ? 'Needs reconnect'
                              : 'Off'
                    }
                    onClick={() => openSettings('telegram')}
                  />
                  <VaultRow
                    label="Watch Folder"
                    tone={
                      watch.data === undefined
                        ? 'off'
                        : watch.data === null
                          ? 'off'
                          : watch.data.available
                            ? 'ok'
                            : 'warn'
                    }
                    summary={
                      watch.data === undefined
                        ? 'Checking…'
                        : watch.data === null
                          ? 'Not configured'
                          : watch.data.available
                            ? `Active · ${watch.data.imported} imported`
                            : 'Folder unavailable'
                    }
                    onClick={() => openSettings('import')}
                  />
                </div>
              </section>
            )}
          </div>
        </div>
      </div>

      {organizing && <InboxOrganizer onClose={() => setOrganizing(false)} />}
    </div>
  );
}

function VaultRow({
  label,
  tone,
  summary,
  onClick,
}: {
  label: string;
  tone: 'ok' | 'warn' | 'off';
  summary: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="home-vault-row" onClick={onClick}>
      <span className="home-vault-lead">
        <span className={`home-status-dot is-${tone}`} aria-hidden="true" />
        <span>{label}</span>
      </span>
      <span className="home-vault-status trunc">{summary}</span>
    </button>
  );
}
