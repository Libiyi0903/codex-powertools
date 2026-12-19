// Shared by the isolated desktop widget and the standalone sample page.
export const metricsStyle = `
:host {
  --paper:#fff; --ink:#1e2126; --muted:#626971; --hint:#757c86;
  --line:#e5e7ea; --tint:#f5f6f8; --hover:#eceef1; --hoverInk:#181b20;
  --blue:#5664d7; --mint:#11856c; --sky:#519bc5; --ochre:#d19334;
  --low:#cf5461; --dim:#b0b7bf; --purple:#a483ca;
  --healthy:#398120; --warning:#b32439;
  --powertools-chip-gap:6px;
  --shadow:0 12px 38px #1722381a,0 2px 7px #18263e0b;
  color-scheme:light; font:400 12px/1.45 "Segoe UI Variable","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;
  color:var(--ink); text-align:left; font-variant-numeric:tabular-nums; letter-spacing:0;
  -webkit-app-region:no-drag; user-select:none; cursor:default;
}
:host([data-theme=dark]) {
  color-scheme:dark; --paper:#262729; --ink:#f1f2f4; --muted:#b3b7c1; --hint:#a1a6b0;
  --line:#414246; --tint:#313236; --hover:#3a3c41; --hoverInk:#fff;
  --blue:#a2abff; --mint:#61d4b7; --sky:#73b5db; --ochre:#efb65f; --low:#ff8c95; --dim:#69727c; --purple:#cb9be8;
  --healthy:#95d96d; --warning:#ff9098;
  --shadow:0 12px 38px #0004,0 2px 8px #0002;
}
* {box-sizing:border-box}
[hidden]{display:none!important}
button,summary {font:inherit;color:inherit;cursor:pointer;touch-action:manipulation}
button {border:none;background:none;margin:0;padding:0}
button:focus-visible,summary:focus-visible,.chart:focus-visible {outline:2px solid var(--blue);outline-offset:1px}
button:hover,button[aria-expanded=true]{background:var(--hover);color:var(--hoverInk)}
button:active{opacity:.78}
svg{display:block;flex:none}
.bar {display:flex;align-items:center;gap:var(--powertools-chip-gap);width:max-content;color:var(--muted);height:26px}
.chip {display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;
  pointer-events:auto;-webkit-app-region:no-drag;
  font-weight:600;font-size:12px;line-height:16px;border-radius:7px;height:26px;padding:0 7px;min-width:26px}
.chip[data-ready],.quota-chip[data-state=ready] {color:var(--healthy)}
.quota-chip-label {display:inline-flex;align-items:baseline;gap:3px}
.quota-divider {margin:0 -2px;color:var(--muted);font-weight:500}
.quota-short {font-size:11px}
.quota-low {color:var(--low)}
.chip .quota-low {color:var(--warning)}
.quota-overview,.quota-summary,.quota-refresh,.quota-notice {display:flex;align-items:center}
.quota-overview.tinted {padding:14px 18px;gap:22px}
.quota-stats {flex:1;min-width:0}
.quota-summary {justify-content:space-between;gap:5px;flex-wrap:wrap;line-height:26px}
.quota-summary .field {gap:6px;font-size:12px}
.quota-center {display:none;fill:var(--ink);font-size:20px;font-weight:650}
:host([data-compact]) .quota-chip .quota-center {display:block}
.quota-summary + .quota-summary {border-top:1px solid var(--line);padding-top:6px;margin-top:6px}
.quota-percent {font-size:19px;font-weight:620;letter-spacing:-.3px}
.quota-period .barhead {margin-bottom:8px;flex-wrap:wrap}
.quota-period .barhead .muted {font-size:11.5px}
.quota-period-name {font-size:12.5px;font-weight:600}
.quota-period .row,.quota-pace .row {margin-top:7px;font-size:11.5px}
.quota-clock {font-weight:550;letter-spacing:.2px}
.quota-compare {position:relative;margin:14px 2px 0}
.quota-mark {position:absolute;top:-4px;bottom:-4px;width:2px;transform:translateX(-1px);
  border-radius:1px;background:var(--ink);box-shadow:0 0 0 1px var(--paper)}
.quota-delta {font-weight:550;margin-top:8px}
.quota-delta[data-direction=above] {color:var(--mint)}
.quota-delta[data-direction=below] {color:var(--ochre)}
.quota-pace .note {margin-top:4px}
.quota-notice {gap:14px;padding:18px 0;line-height:1.7}
.quota-refresh {gap:5px;font-size:12px;padding:5px 8px;background:var(--tint);color:var(--ink);border-radius:8px}
.quota-refresh:disabled {opacity:.65;cursor:default}
.quota-footer {flex-wrap:wrap}
.quota-footer .quota-refresh {flex:none}
:host([data-dense]) {--powertools-chip-gap:1px}
:host([data-dense]) .chip {gap:4px;padding:0 4px;font-size:11px}
:host([data-dense]) .quota-divider {margin:0 -1px}
:host([data-compact]) .chip span {display:none}
.panel {
  position:fixed;inset:auto;margin:0;padding:0;border-radius:18px;border:1px solid var(--line);
  width:min(354px, calc(100vw - 20px));overflow:auto;overscroll-behavior:contain;
  color:var(--ink);background:var(--paper);box-shadow:var(--shadow);
  font:inherit;font-variant-numeric:tabular-nums;scrollbar-width:thin;scrollbar-color:var(--dim) transparent;
  z-index:50;pointer-events:auto;container-type:inline-size
}
.panel::backdrop {background:none;pointer-events:none}
.header,.row,.split,.pair,.legend,.barhead,.axis,.footnote {display:flex;align-items:center}
.header,.row,.split,.barhead,.axis,.footnote {justify-content:space-between}
.header {padding:14px 15px 10px 18px;gap:10px}
h2 {font-size:14px;font-weight:650;line-height:22px;margin:0;white-space:nowrap;letter-spacing:.1px}
.close {height:24px;width:24px;border-radius:7px;display:grid;place-items:center;color:var(--muted);flex:none}
.tag {margin-left:auto;background:var(--tint);color:var(--muted);font-size:11px;
  padding:2px 8px;border-radius:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.main {padding:0 18px 15px}
.hero {display:flex;align-items:center;justify-content:space-between;gap:12px;padding:3px 0 12px}
.major {font-size:29px;line-height:35px;font-weight:600;letter-spacing:-.9px}
.muted,.field,.axis,.legend,.note,.footnote,.notice,.empty {color:var(--muted)}
strong,b {font-weight:600}
.align {text-align:right}
.track {display:flex;align-items:stretch;gap:2px;border-radius:5px;overflow:hidden;height:8px;background:var(--tint)}
.track > i {border-radius:2px;min-width:1px}
.meter{gap:0;height:6px}
.section {border-top:1px solid var(--line);margin-top:14px;padding-top:12px}
.barhead {gap:8px;margin-bottom:10px;font-size:12px}
.barhead b {font-size:12.5px}
.row {gap:8px;line-height:22px;margin-top:3px;white-space:nowrap}
.row .field,.pair,.legend {gap:6px}
.field {display:flex;align-items:center}
.dot {display:inline-block;background:currentColor;width:8px;height:8px;border-radius:3px;flex:none}
.rows {margin-top:9px}
.number {margin-left:auto;font-weight:550}
.share {width:49px;text-align:right;color:var(--muted)}
.legend {font-size:11px;gap:10px;white-space:nowrap}
.legend .dot {width:11px;height:3px}
.split {gap:10px}
.tile {flex:1;min-width:0;display:grid;gap:2px}
.tile + .tile {padding-left:12px;border-left:1px solid var(--line)}
.tile b {font-size:17px;letter-spacing:-.35px;white-space:nowrap;font-weight:600;line-height:24px}
.tinted {background:var(--tint);padding:11px 13px;border-radius:12px}
.tinted .field,.axis,.note,.footnote {font-size:11px}
.chart {margin-top:6px;outline:none;position:relative;cursor:crosshair}
.chart svg {width:100%;height:80px;overflow:visible}
.axis {font-size:10.5px;color:var(--hint);height:16px}
.chart-value {font-size:11px;color:var(--muted);min-height:16px;text-align:center;margin-top:3px}
.footnote {margin-top:12px;padding-top:10px;border-top:1px solid var(--line);gap:8px}
details {margin-top:12px}
summary {width:fit-content;font-size:11px;color:var(--muted)}
.note {margin-top:6px;line-height:1.65}
.empty {padding:15px 0;text-align:center;font-size:12px}
.notice {font-size:11.5px;background:var(--tint);padding:9px 10px;border-radius:8px;margin-top:10px}
@container (max-width:300px) {
  .quota-overview.tinted {padding:9px 10px;gap:12px}
  .quota-overview svg {width:54px;height:54px}
  .quota-percent {font-size:16px}
  .main {padding-left:12px;padding-right:12px}
  .header {padding-left:12px}
  .major {font-size:23px}
  .hero,.barhead,.footnote {flex-wrap:wrap;gap:4px}
  .tile b {font-size:14px}
  .split {gap:6px}
  .tile + .tile {padding-left:6px}
  .tinted{padding:9px 8px}
  .row {white-space:normal;flex-wrap:wrap}
}
@media (forced-colors:active) {
  .bar,.panel {border:1px solid CanvasText}
  .chip {color:ButtonText}
}
`;
