// The host shares typography and theme variables with the metrics widget.
export const gitStyle = `
.git-strip,.git-key,.git-heading,.git-row,.git-actions,.git-icon,.git-repo,.git-search,.git-status {
  display:flex;align-items:center;
}
.git-strip {gap:2px;width:max-content;max-width:100%;height:27px;padding:1px 3px;background:var(--paper);
  border:1px solid var(--line);border-radius:10px;box-shadow:0 1px 4px #12172208}
.git-key,.git-icon {color:var(--muted);height:23px;gap:6px;border-radius:7px}
.git-key {min-width:25px;padding:0 7px;max-width:194px;white-space:nowrap;font-size:11.5px;font-weight:500}
.git-key[data-git=branches] {max-width:236px}
.git-key span {overflow:hidden;text-overflow:ellipsis}
.git-key svg,.git-icon svg,.git-row svg,.git-search svg,.git-status svg,.git-repo svg {flex:none;width:14px;height:14px}
.git-key:hover,.git-key[aria-expanded=true],.git-icon:hover,.git-actions button:hover,.git-repo:is(button):hover {
  background:var(--hover);color:var(--hoverInk)
}
.git-divider {height:12px;flex:none;width:1px;background:var(--line)}
.git-key[data-git=branches] svg:last-child {width:10px;height:10px;margin-left:-1px}
:host([data-mini]) .git-key[data-git=folder] span,:host([data-tiny]) .git-key span {display:none}
:host([data-mini]) .git-key[data-git=folder] {padding:0 5px}
.git-menu {position:fixed;inset:auto;margin:0;padding:10px;overflow:auto;overscroll-behavior:contain;
  font:inherit;color:var(--ink);background:var(--paper);border:1px solid var(--line);border-radius:16px;
  width:min(352px,calc(100vw - 16px));box-shadow:var(--shadow);z-index:4;box-sizing:border-box}
.git-menu:not([hidden]) {display:flex;flex-direction:column;gap:8px}
.git-menu>* {flex-shrink:0}
.git-heading {gap:4px;padding:0 1px 0 5px}
.git-heading strong {font-weight:630;font-size:13px;flex:1}
.git-icon {width:25px;height:25px;justify-content:center}
.git-icon svg {width:15px;height:15px}
.git-repo {text-align:left;max-width:100%;gap:6px;color:var(--muted);font-size:11.5px;line-height:1.45;
 padding:2px 5px;overflow-wrap:anywhere;border-radius:6px}
.git-repo span {min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;direction:ltr}
.git-search {gap:7px;padding:0 9px;border:1px solid var(--line);border-radius:9px;color:var(--hint);min-height:34px}
.git-search:focus-within {border-color:var(--blue);box-shadow:0 0 0 2px color-mix(in srgb,var(--blue) 10%,transparent)}
.git-search input {color:var(--ink);background:none;outline:none;padding:6px 0;border:0;flex:1;min-width:0;
 font:inherit;font-size:12px;user-select:text}
.git-search small {flex:none;font-size:11px}
.git-list {min-height:40px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;flex:1 1 auto;max-height:302px}
.git-row {text-align:left;gap:10px;width:100%;padding:9px 8px;border-radius:9px;min-height:37px}
.git-row:not(:disabled):hover,.git-row:focus-visible {background:var(--tint)}
.git-row:disabled,.git-icon:disabled {cursor:default}
.git-row svg {color:var(--muted)}
.git-row>span {flex:1;min-width:0;overflow-wrap:anywhere;unicode-bidi:isolate}
.git-row small {font:inherit;font-size:10.5px;color:var(--muted);display:block;margin-top:2px}
.git-row i {flex:none;font:inherit;font-size:10.5px;color:var(--muted);background:var(--tint);padding:2px 6px;border-radius:6px}
.git-row[data-current] {background:color-mix(in srgb,var(--mint) 8%,transparent)}
.git-row[data-current] svg,.git-row[data-current] i {color:var(--mint)}
.git-row[data-current] i {background:none}
.git-row[data-occupied] {color:var(--muted)}
.git-status {gap:6px;line-height:1.55;overflow-wrap:anywhere;color:var(--muted);font-size:11.5px;padding:6px}
.git-status[data-tone=blocked] {background:color-mix(in srgb,var(--ochre) 10%,transparent);color:var(--ink);border-radius:8px}
.git-status[data-tone=blocked] svg {color:var(--ochre)}
.git-status[data-tone=ok] {color:var(--mint)}
.git-summary {border-radius:10px;background:var(--tint);padding:6px 11px}
.git-summary div {display:grid;grid-template-columns:auto 1fr;gap:16px;align-items:baseline;padding:6px 0}
.git-summary small {color:var(--muted);font:inherit}
.git-summary b {font-weight:550;overflow-wrap:anywhere;unicode-bidi:isolate}
.git-summary div:last-child b {color:var(--mint)}
.git-note {padding:2px 5px;color:var(--muted);font-size:11.5px;line-height:1.6}
.git-actions {justify-content:flex-end;gap:6px;padding:4px 2px 1px}
.git-actions button {border-radius:9px;min-height:31px;padding:5px 13px;font-weight:550}
.git-actions [data-git=confirm] {background:var(--ink);color:var(--paper)}
.git-actions [data-git=confirm]:hover {background:var(--hoverInk);color:var(--paper)}
.git-menu button:focus-visible,.git-strip button:focus-visible {outline:2px solid var(--blue);outline-offset:-2px}
`;
