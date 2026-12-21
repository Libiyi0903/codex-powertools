import { readFileSync } from 'node:fs';

export const metricsStyle = readFileSync(new URL('../../frontend/metrics/metrics-panel.css', import.meta.url), 'utf8');
export const metricsTemplate = readFileSync(new URL('../../frontend/metrics/metrics-panel.html', import.meta.url), 'utf8');
export const gitStyle = readFileSync(new URL('../../frontend/git/branch-menu.css', import.meta.url), 'utf8');
export const dashboardStyle = readFileSync(new URL('../../frontend/shell/dashboard-shell.css', import.meta.url), 'utf8');
