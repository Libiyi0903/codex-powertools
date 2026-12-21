// Shared by the isolated desktop widget and the standalone sample page.
export const metricsStyle = `
:host {
  --paper:#fff; --ink:#1e2126; --muted:#626971;
  --line:#e5e7ea; --tint:#f5f6f8; --hover:#eceef1; --hoverInk:#181b20;
  --blue:#5664d7; --mint:#11856c; --sky:#519bc5; --ochre:#d19334;
  --low:#cf5461; --dim:#b0b7bf; --purple:#a483ca;
  --neutral:#6b6b76; --healthy:#509335; --warning:#a86408; --critical:#bd3044;
  --powertools-chip-gap:2px;
  --shadow:0 12px 38px #1722381a,0 2px 7px #18263e0b;
  color-scheme:light; font:400 12px/1.45 "Segoe UI Variable","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;
  color:var(--ink); text-align:left; font-variant-numeric:tabular-nums; letter-spacing:0;
  -webkit-app-region:no-drag; user-select:none; cursor:default;
}
:host([data-theme=dark]) {
  color-scheme:dark; --paper:#262729; --ink:#f1f2f4; --muted:#b3b7c1;
  --line:#414246; --tint:#313236; --hover:#3a3c41; --hoverInk:#fff;
  --blue:#a2abff; --mint:#61d4b7; --sky:#73b5db; --ochre:#efb65f; --low:#ff8c95; --dim:#69727c; --purple:#cb9be8;
  --neutral:#b3b7c1; --healthy:#95d96d; --warning:#efb65f; --critical:#ff9098;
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
.bar {display:flex;align-items:center;gap:var(--powertools-chip-gap);width:max-content;color:var(--neutral);height:26px}
.chip {display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;
  pointer-events:auto;-webkit-app-region:no-drag;
  font:550 12px/16px Bahnschrift,"Segoe UI Variable","Segoe UI","Microsoft YaHei UI",sans-serif;
  font-variant-numeric:tabular-nums;border-radius:7px;height:26px;padding:0 5px;min-width:26px}
.chip[data-tone=healthy] {color:var(--healthy)}
.chip[data-tone=warning] {color:var(--warning)}
.chip[data-tone=critical] {color:var(--critical)}
.quota-chip:has(.quota-chip-label:only-of-type) {gap:4px}
.chip[data-metric=session] line {transform-origin:12px 12.2px}
@media (prefers-reduced-motion:no-preference) {
  .chip[data-metric=session] line {transition:transform 220ms ease-out}
}
.quota-chip-label {display:inline-flex;align-items:baseline;gap:3px}
.quota-divider {margin:0 -2px;color:var(--neutral);opacity:.5;font-size:.85em}
.quota-short {font-size:11px}
.quota-panel {--quota-blue:light-dark(#2675c9,#71b6ff)}
.quota-line,.quota-source,.quota-refresh,.quota-notice {display:flex;align-items:center}
.quota-line {justify-content:space-between;gap:2px 6px;flex-wrap:wrap;overflow-wrap:anywhere}
.quota-group {border-top:1px solid var(--line);padding-top:7px;font-size:11px}
.quota-source {gap:6px;font-size:13px;font-weight:650}
.quota-period {margin-top:8px}
.quota-heading {font-weight:550}
.quota-balance {font-size:11.5px;font-weight:400;color:var(--muted)}
.quota-percent {font-size:14px;font-weight:650;color:var(--ink)}
.quota-low .quota-percent,.quota-delta[data-status=depleted] {color:var(--critical)}
.quota-reset {font-size:11.5px;color:var(--muted)}
.quota-meter {height:6px;position:relative;border-radius:4px;margin:4px 0 5px;background:var(--line)}
.quota-meter i {display:block;height:100%;min-width:1px;border-radius:inherit;background:var(--quota-blue)}
.quota-low .quota-meter i {background:var(--critical)}
.quota-mark {position:absolute;top:-2px;transform:translateX(-1px);overflow:visible;color:var(--muted)}
.quota-pace {font-size:12px;line-height:1.65;margin-top:9px;background:var(--tint);border-radius:9px;padding:6px 9px}
.quota-legend {font-size:11px;color:var(--muted);margin-bottom:2px}
.quota-target svg {display:inline-block;vertical-align:-1px;margin-right:5px}
.quota-delta {font-weight:550}
.quota-delta[data-status=surplus] {color:var(--mint)}
.quota-delta[data-status=fast] {color:var(--warning)}
.quota-forecast {color:var(--muted)}
.quota-notice {gap:12px;padding:12px 0;line-height:1.6}
.quota-refresh {gap:5px;font-size:11.5px;padding:4px 6px;margin-left:auto;color:var(--muted);border-radius:7px}
.quota-refresh:disabled {opacity:.65;cursor:default}
:host([data-dense]) {--powertools-chip-gap:1px}
:host([data-dense]) .chip {gap:4px;padding:0 4px;font-size:11px}
:host([data-dense]) .quota-divider {margin:0 -1px}
:host([data-compact]) .chip span {display:none}
.panel {
  position:fixed;inset:auto;margin:0;padding:0;border-radius:13px;border:1px solid var(--line);
  width:min(304px, calc(100vw - 20px));overflow:auto;overscroll-behavior:contain;
  color:var(--ink);background:var(--paper);box-shadow:var(--shadow);
  font:inherit;font-size:12.5px;line-height:1.44;font-variant-numeric:tabular-nums;scrollbar-width:thin;scrollbar-color:var(--dim) transparent;
  z-index:50;pointer-events:auto;container-type:inline-size
}
.panel::backdrop {background:none;pointer-events:none}
.header,.row,.pair,.spark-line {display:flex;align-items:center}
.header,.row,.spark-line {justify-content:space-between}
.header {padding:7px 8px 6px 13px;gap:6px}
h2 {font-size:13px;font-weight:650;line-height:19px;margin:0;white-space:nowrap;letter-spacing:.1px}
.close {height:24px;width:24px;border-radius:7px;display:grid;place-items:center;color:var(--muted);flex:none}
.tag {margin-left:auto;color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.main {padding:0 12px 9px}
.muted,.field,.spark,.note,.notice,.empty {color:var(--muted)}
strong,b {font-weight:600}
.ctx-panel {
  --ctx-messages:light-dark(#2763ef,#749dff);--ctx-prompt:light-dark(#df6019,#ff935c);
  --ctx-tools:light-dark(#0d9488,#44bcae);--ctx-agents:light-dark(#6667dc,#9394ff);
  --ctx-skills:light-dark(#807570,#c4b7af);--ctx-plugins:light-dark(#8a59e9,#b393fa);
  --ctx-unknown:light-dark(#9ba2ae,#8d93a1);--ctx-mcp:light-dark(#647d9c,#92b1cb);
  --ctx-rules:light-dark(#519666,#89c999);--ctx-free:light-dark(#ecedf0,#43464e);
  --ctx-cached:light-dark(#2e75bd,#73b1ee);--ctx-fresh:var(--ctx-prompt);
}
.ctx-heading,.ctx-foot {display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:5px;color:var(--muted)}
.ctx-heading {margin-bottom:6px}
.ctx-heading strong {font-size:13px;color:var(--ink)}
.ctx-track {display:flex;height:6px;border-radius:4px;overflow:hidden;background:var(--ctx-free);margin-bottom:6px}
.ctx-track:has(.highlight) i:not(.highlight) {opacity:.28}
.ctx-row {display:grid;grid-template-columns:minmax(0,1fr) max-content 3.8em;align-items:center;
  gap:4px;padding:3px 2px;width:100%;text-align:right;border-radius:5px;font-variant-numeric:tabular-nums}
.ctx-row.highlight {background:var(--tint);color:var(--ink)}
.ctx-label {display:flex;align-items:center;gap:7px;text-align:left;overflow-wrap:anywhere}
.ctx-amount {color:var(--muted)}
.ctx-share {font-weight:600}
.ctx-cache {border-top:1px solid var(--line);margin-top:7px;padding-top:9px}
.ctx-foot {font-size:11px;margin-top:6px}
:is(.ctx-panel,.session-panel) details {margin-top:4px;font-size:12px;overflow-wrap:anywhere}
.ctx-panel details .row,.session-panel .row {white-space:normal;flex-wrap:wrap}
.row {gap:8px;line-height:22px;margin-top:3px;white-space:nowrap}
.row .field,.pair,.legend {gap:6px}
.field {display:flex;align-items:center}
.number {margin-left:auto;font-weight:550}
.note {font-size:11px}
.session-panel .row {line-height:21px;gap:0 6px;margin:0;overflow-wrap:anywhere}
.session-panel .number {text-align:right}
.session-panel .main > .row .number {font-size:13px}
.session-times {border-top:1px solid var(--line);margin-top:5px;padding-top:5px}
.session-panel details .note {font-size:11.5px;margin-block:6px}
.spark {
  --speed-line:light-dark(#2174ce,#70b6ff);--cache-line:light-dark(#4a952e,#96d970);
  font-size:11.5px;margin:6px 0;padding:7px 9px 6px;background:var(--tint);
  border:1px solid var(--line);border-radius:10px;overflow-wrap:anywhere
}
.spark-line {gap:2px 6px;flex-wrap:wrap}
.chart {margin:3px 0;outline:none;cursor:crosshair;border-radius:5px}
.chart svg {width:100%;height:54px;overflow:visible}
.spark-foot {border-top:1px solid var(--line);margin-top:5px;padding-top:5px}
details {margin-top:12px}
summary {display:flex;align-items:center;gap:4.65px;width:fit-content;font-size:11px;color:var(--muted)}
details[open] summary svg {transform:rotate(90deg)}
.note {margin-top:6px;line-height:1.65}
.empty {padding:15px 0;text-align:center;font-size:12px}
.notice {font-size:11.5px;background:var(--tint);padding:9px 10px;border-radius:8px;margin-top:10px}
@container (max-width:300px) {
  .main {padding-inline:9px}
  .header {padding-left:10px}
  .ctx-label {gap:5px}
  .row {white-space:normal;flex-wrap:wrap}
}
@container (max-width:265px) {
  .main {font-size:12px}
  .quota-pace {padding-inline:6px;font-size:11.5px}
  .quota-reset {font-size:11px}
  .spark {padding-inline:6px;font-size:11px}
  .legend .pair {gap:4px}
}
@container (max-width:236px) {
  .quota-refresh span {display:none}
  .ctx-row {grid-template-columns:minmax(0,1fr) 4em}
  .ctx-label {grid-column:1/-1}
}
@media (forced-colors:active) {
  .bar,.panel {border:1px solid CanvasText}
  .chip {color:ButtonText}
}
`;
