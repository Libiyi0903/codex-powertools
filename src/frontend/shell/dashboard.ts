import { createDom } from './dom.ts';
import { dashboardControls } from './dashboard-controls.ts';
import { segmentedControl } from './segmented-control.ts';
import { mountSettings } from './settings.ts';
import { mountRadar } from '../reset-radar/radar-panel.ts';
import type { DashboardAction, DashboardView } from '../../contracts/dashboard.ts';
import type { MaintenanceView } from '../../contracts/maintenance.ts';
import type { describeQuota } from '../quota/quota-display.ts';
import type { QuotaView } from '../../contracts/quota.ts';
import type { PersonalPreview } from '../../contracts/personal-reset.ts';
import type { RadarView } from '../../contracts/reset-radar.ts';
import type { UsageView } from '../../contracts/account-usage.ts';
import type { LocalView } from '../../contracts/local-usage.ts';
import type { mountOverview } from '../overview/usage-overview.ts';

export function mountDashboard(root: HTMLElement, css: string, describe: typeof describeQuota,
    dispatch: (action: DashboardAction) => void, overviewMount: typeof mountOverview,
    changed: () => void, settingsOnly = false) {
  const { el, box } = createDom();
  const controls = dashboardControls();
  const { icon } = controls;
  let radar = settingsOnly ? undefined : mountRadar(describe, dispatch, controls);
  let timer: number | undefined;
  let quota: QuotaView = { state: 'loading' };
  const navigation = segmentedControl('Powertools 视图', { overview:'概览', radar:'重置雷达', settings:'设置' },
    key => switchPage(key), 'tablist');
  const { node:tabs, keys:pages } = navigation;
  let page: typeof pages[number] = 'overview';
  let requestedVersion: string | undefined;
  let overview: ReturnType<typeof mountOverview> | undefined;
  let usageRevision: number | undefined;
  let localRevision: number | undefined, supportsLocal = false;
  const tools = controls.button('', 'round pt-show-tools', () => root.dispatchEvent(new Event('pt-show-tools')), 'sidebar');
  tools.title = '打开右侧栏';
  tools.setAttribute('aria-label', tools.title);
  const toolbar = box('toolbar', box('brand', box('tile', icon('logo')), 'Powertools'),
    box('controls', tabs, tools));
  const overviewPane = box('overview');
  const radarPane = radar?.pane ?? box('radar');
  const settings = mountSettings(dispatch, controls);
  const scroll = box('scroll', box('content', overviewPane, radarPane, settings.pane));
  const views = { overview: overviewPane, radar: radarPane, settings: settings.pane };
  const positions = new Map<typeof pages[number], number>();
  let pendingTop: number | undefined;
  let revoked = false;
  // Settings are rebuilt after their snapshot arrives. A hidden overview may
  // also have withdrawn a stale board while the same account refreshes.
  function restorePosition(loaded: boolean) {
    if (pendingTop === undefined) return;
    scroll.scrollTop = pendingTop;
    if (loaded || Math.abs(scroll.scrollTop - pendingTop) < 1) pendingTop = undefined;
  }
  for (const event of ['wheel', 'pointerdown', 'keydown', 'touchstart']) {
    scroll.addEventListener(event, () => { pendingTop = undefined; }, { passive: true });
  }
  for (const [index, key] of pages.entries()) {
    const tab = navigation.buttons[index]!;
    const pane = views[key];
    pane.id = 'pt-' + key;
    tab.id = pane.id + '-tab';
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', tab.id);
    tab.setAttribute('aria-controls', pane.id);
  }
  tabs.onkeydown = event => {
    if (settingsOnly || !event.isTrusted || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    switchPage(event.key === 'Home' ? 'overview' : event.key === 'End' ? 'settings' :
      pages[(pages.indexOf(page) + offset + pages.length) % pages.length]!);
    tabs.querySelector<HTMLElement>('[aria-selected=true]')?.focus();
  };
  function switchPage(next: typeof page, opening = false) {
    if ((settingsOnly && next !== 'settings') || (!opening && page === next)) return;
    if (!opening) positions.set(page, pendingTop ?? scroll.scrollTop);
    page = next;
    root.dataset.page = page;
    overviewPane.hidden = page !== 'overview';
    views.radar.hidden = page !== 'radar';
    settings.pane.hidden = page !== 'settings';
    if (page !== 'settings') {
      requestedVersion = undefined;
      settings.clear(!opening);
    }
    navigation.set(page);
    if (page === 'radar') radar?.show();
    if (page === 'overview') overview?.update(quota);
    tick();
    pendingTop = opening || requestedVersion ? 0 : positions.get(page) ?? 0;
    restorePosition(false);
    if (!opening) changed();
  }
  root.append(el('style', '', css), box('head', toolbar), scroll);
  tabs.hidden = settingsOnly;

  function tick() {
    if (page === 'overview') overview?.tick(new Date());
    else if (page === 'radar') radar?.tick();
  }
  function resetPreferences() {
    pendingTop = undefined;
    positions.clear();
    scroll.scrollTop = 0;
    radar?.resetSelection();
    settings.forgetNotes();
    if (overview) {
      overviewPane.replaceChildren();
      overview = overviewMount(overviewPane, controls, dispatch);
    }
  }
  function clearAccount(rechecking = false) {
    // A repeated account/read withdraws private data immediately. Discard
    // selection keys on actual revocation, including an unsuccessful check.
    if (!rechecking) {
      revoked = true;
      resetPreferences();
    } else if (page === 'overview') pendingTop ??= scroll.scrollTop;
    radar?.clearAccount(timer != null);
    quota = { state: 'loading' };
    usageRevision = localRevision = undefined;
    overview?.update(quota, { state: 'identity' }, supportsLocal ? { state: 'identity' } : undefined);
  }
  function toggle(open: boolean, keepSettings = false) {
    window.clearInterval(timer);
    timer = undefined;
    quota = { state: 'loading' };
    if (!open) {
      pendingTop = undefined;
      positions.clear();
      revoked = false;
      requestedVersion = undefined;
      if (!keepSettings && !settingsOnly) settings.clear();
      else if (!keepSettings) settings.forgetNotes();
      overview = undefined;
      overviewPane.replaceChildren();
      usageRevision = localRevision = undefined;
      radar?.close();
      return;
    }
    if (settingsOnly) {
      switchPage('settings', true);
      return;
    }
    radar?.open();
    overview = overviewMount(overviewPane, controls, dispatch);
    if (!keepSettings) switchPage('overview', true);
    timer = window.setInterval(tick, 1000);
  }
  function setMode(only: boolean, open: boolean, view?: MaintenanceView) {
    if (only !== settingsOnly) {
      // Keep the settings node, its scrolling container and the user's current
      // navigation intact. Retire all data-bearing panels, including a closed
      // radar's cached personal preview and a hidden overview.
      toggle(false, true);
      supportsLocal = false;
      settingsOnly = only;
      tabs.hidden = only;
      radar = only ? undefined : mountRadar(describe, dispatch, controls);
      const next = radar?.pane ?? box('radar');
      next.id = 'pt-radar';
      next.hidden = true;
      next.setAttribute('role', 'tabpanel');
      next.setAttribute('aria-labelledby', 'pt-radar-tab');
      views.radar.replaceWith(next);
      views.radar = next;
      if (page !== 'settings') switchPage('settings', true);
      if (open && !only) toggle(true, true);
    }
    if (only || open) settings.update(view);
    const control = settings.pane.querySelector<HTMLButtonElement>('#pt-enabled[role=switch]');
    return !!control && !control.disabled && control.getAttribute('aria-checked') === String(!only);
  }
  function preload(next: RadarView) {
    radar?.preload(next, timer != null && page === 'radar');
    if (timer != null) tick();
  }
  function update(view: DashboardView) {
    if (timer == null) return;
    if (page === 'settings') {
      settings.update(view.settings);
      // Resolve a notification against the *current* offer in settings.
      // If it changed while opening the page, show settings without asking.
      if (requestedVersion && view.settings) {
        const offer = view.settings.available;
        if (offer?.version === requestedVersion && !view.settings.deferred) settings.requestInstall(offer.token);
        requestedVersion = undefined;
      }
    }
    radar?.update(view);
    quota = view.quota;
    let usage: UsageView | undefined, local: LocalView | undefined;
    if (view.local && (view.localRevision === undefined || localRevision === undefined || view.localRevision > localRevision)) {
      supportsLocal = true;
      localRevision = view.localRevision;
      local = view.local;
    }
    if (view.usage && (view.usageRevision === undefined || usageRevision === undefined || view.usageRevision > usageRevision)) {
      usageRevision = view.usageRevision;
      usage = view.usage;
    }
    const data = local ?? usage;
    if (data) {
      const invalid = data.state === 'identity' || data.state === 'signed-out' || data.state === 'expired';
      if (invalid && !revoked) resetPreferences();
      revoked = invalid;
    }
    if (usage || local || page === 'overview') overview?.update(quota, usage, local, view.overviewRefreshing);
    if (view.radar) preload(view.radar);
    else tick();
    restorePosition(page === 'settings' ? !!view.settings : page === 'radar' ? radar?.revision() != null :
      !!data && data.state !== 'loading' && data.state !== 'idle');
  }
  return { update, toggle, setMode, clearAccount,
    remember: (next?: PersonalPreview) => radar?.remember(next),
    preload, revision: () => radar?.revision(),
    showUpdate(version: string) {
      pendingTop = undefined;
      requestedVersion = version;
      switchPage('settings');
    },
    page: () => page,
    usageRevision: () => usageRevision, localRevision: () => localRevision,
    dispose() { window.clearInterval(timer); radar?.close(); root.replaceChildren(); } };
}
