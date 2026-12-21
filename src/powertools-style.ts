// The page lives in its own shadow tree. Respond to the available pane,
// including when the Codex sidebar or a right-hand pane changes width.
export const trackerStyle = `
:host([hidden]),[hidden]{display:none!important}
[data-pt-root]{
  color-scheme:light;--paper:var(--pt-card,#fff);
  --pale:#f7f8fa;--empty:#eff0f2;--blue:#216ed5;
  --forest:#0d6637;--fern:#147641;--mint:#e7f3eb;--gold:#d89221;
  --grey:#505e56;--fir:#0e1913;--moss:rgba(13,102,55,.13);
  --shadow:0 1px 0 #ffffffec inset,0 1px 2px #0c18120a,0 8px 22px -12px #0c181214;
  --face:"Segoe UI Variable","Segoe UI","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;
}
[data-pt-root].dark{
  color-scheme:dark;--paper:var(--pt-card,#212326);
  --pale:#272a2e;--empty:#32363c;--blue:#78b4ff;
  --forest:#83dca6;--fern:#51b47b;--mint:#233e30;--gold:#eda846;
  --grey:#a8b8b0;--fir:#f1f7f4;--moss:rgba(71,173,113,.16);
  --shadow:0 1px 2px #0002,0 8px 22px -12px #0003;
}
[data-pt-root][data-page=overview]{
 --fir:#101d30;--grey:#516176;--forest:#145fb8;--fern:var(--blue);--mint:#e7f1ff;
 --moss:rgba(36,117,220,.125);--empty:#eef1f5;--pale:#f2f5f9;
 --shadow:0 1px 0 #ffffffed inset,0 1px 2px #122a4c09,0 8px 22px -12px #122a4c16;
}
[data-pt-root].dark[data-page=overview]{
 --fir:#f0f5ff;--grey:#b2c0d3;--forest:#83bfff;--mint:#243a53;--moss:rgba(61,140,246,.17);
 --empty:#303741;--pale:#252b34;--shadow:0 1px 2px #0002,0 8px 22px -12px #0003;
}
[data-pt-root] {
  --ink:var(--fir);--muted:var(--grey);--line:color-mix(in srgb,var(--ink) 10%,transparent);--subtle:var(--line);
  --glow:var(--moss);--edge:var(--line);--fill:var(--pale);--auto:var(--fern);--banked:var(--gold);--accent:var(--forest);
  --red:#bf3445;--warning:#995510;--unknown:#9a829d;--future:color-mix(in srgb,var(--empty) 32%,transparent);
  container:tracker / inline-size;isolation:isolate;font:400 14px/1.5 var(--face);
  font-variant-numeric:tabular-nums;letter-spacing:normal;text-align:left;
  display:flex;flex-direction:column;background-color:var(--pt-surface);color:var(--ink);outline:none;overflow:hidden;
  -webkit-app-region:no-drag;user-select:text;cursor:default;
}
[data-pt-root].dark{--red:#ff929b;--warning:#ffc27a;--unknown:#ceafcf}
*{box-sizing:border-box;min-width:0}
h1,h2,p{margin:0}
h1{font-size:25px;line-height:1.3;letter-spacing:-.7px}
h2{font-size:16px;line-height:1.4;letter-spacing:-.25px}
h1,h2,b,strong,.brand{font-weight:600}
svg{flex:none}
button,a,summary{font:inherit;cursor:pointer;outline-offset:3px;color:inherit}
button,a{display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;white-space:nowrap}
button{border:0;background:none;border-radius:8px;padding:6px 10px;line-height:18px;user-select:none}
button:hover:not(:disabled){background:var(--fill);color:var(--ink)}
button:disabled{opacity:.52;cursor:default}
button:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
button:focus:not(:focus-visible){outline:none}
a,.more{color:var(--blue);text-decoration:none}
a{gap:2px}
a:hover{text-decoration:underline}
a svg{width:13px;height:13px}
.flat{color:var(--muted)}
.border{border:1px solid var(--line);padding:6px 12px;background:var(--paper)}
@media (prefers-reduced-motion:no-preference){
  @keyframes radar-sync{to{transform:rotate(1turn)}}
  .border[aria-busy=true] svg{animation:radar-sync 1.2s linear infinite}
}
.toolbar,.brand,.controls,.row,.signal,.sources,.account-title,.profile,.pair,.year,.legend,.meta,.note,.dialbox,.filters{
  display:flex;align-items:center;gap:10px
}
.row,.signal{flex-wrap:wrap}
.head{flex:none;padding:24px 36px 14px}
.toolbar,.content{width:100%;max-width:1088px;margin-inline:auto}
.controls,.pair b{margin-left:auto}
.brand{font-size:22px;line-height:1.3;letter-spacing:-.65px}
.tile{width:29px;height:29px;display:grid;place-items:center;color:var(--accent);background:var(--mint);border-radius:8px}
.tile svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.brand .tile{width:34px;height:34px;border-radius:9px}
.brand svg{width:19px;height:19px}
.pill{--pill-gap:2px;--pill-selection-shadow:0 1px 4px #10244818;--pill-motion:180ms cubic-bezier(.22,.61,.36,1);
  display:inline-flex;align-items:center;
  border-radius:50px;background:var(--fill);border:1px solid var(--line);padding:2px;gap:var(--pill-gap)}
.pill button{height:27px;padding:0 11px;font-size:13px;border-radius:50px}
.pill button:hover:not(:disabled){background:var(--line)}
.pill button:is([aria-pressed=true],[aria-selected=true]){background:var(--paper);color:var(--accent);font-weight:500;box-shadow:var(--pill-selection-shadow)}
.tabs button{height:29px;padding-inline:15px;font-size:14px}
@supports (anchor-scope:--overview-tab) and (left:anchor(--overview-tab left)){
  .tabs{position:relative;isolation:isolate;anchor-scope:--overview-tab,--radar-tab}
  .tabs button:first-child{anchor-name:--overview-tab}
  .tabs button:last-child{anchor-name:--radar-tab}
  /* 两个标签宽度不同，底片的左右边缘分别对齐目标按钮。 */
  .tabs::after{content:"";position:absolute;inset-block:2px;z-index:-1;pointer-events:none;
    border-radius:inherit;background:var(--paper);box-shadow:var(--pill-selection-shadow);
    left:anchor(--overview-tab left);right:anchor(--overview-tab right)}
  .tabs:has(>button:last-child[aria-selected=true])::after{
    left:anchor(--radar-tab left);right:anchor(--radar-tab right)
  }
  .pill.tabs button[aria-selected=true]{background:transparent;box-shadow:none}
  @media (prefers-reduced-motion:no-preference){
    .tabs::after{transition:left var(--pill-motion),right var(--pill-motion)}
  }
}
.round{border-radius:50%;width:31px;height:31px;color:var(--muted);padding:0;background:none}
.scroll{flex:1;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:9px 36px 44px}
.overview,.radar,.stats,.metrics{display:grid;gap:16px;grid-template-columns:minmax(0,1fr)}
.card{padding:23px 26px;background:var(--paper);border-radius:16px;border:1px solid var(--line);box-shadow:var(--shadow)}
.card h2{font:600 17px/1.35 "Source Serif 4","Noto Serif SC","Songti SC",SimSun,serif;letter-spacing:-.17px}
.fill,.windows{flex:1}
.stamp,.note,.legend,.post,.info,.window span,.windows,.sources,.record,.evidence,.muted,.detail,.day-readout{color:var(--muted);font-size:12.5px}
.stamp{font-size:12px}
.window b,.pair b,.record span:first-child,.meta b{color:var(--ink)}
.warning{color:var(--warning);font-size:13px}
.banner{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:14px 32px;position:relative;isolation:isolate;overflow:hidden;
  border-radius:20px;padding:20px 28px;min-height:240px;align-items:center;
  background:radial-gradient(480px at 80% 42%,var(--moss),transparent 72%),radial-gradient(52% 92% at 84% 50%,var(--moss),transparent 74%),radial-gradient(44% 89% at 0% 0%,var(--mint),transparent 78%),var(--paper);
  box-shadow:var(--shadow),0 34px 46px -38px var(--moss)}
.banner:before{content:"";position:absolute;inset:0;z-index:-1;background-image:linear-gradient(90deg,var(--forest) 1px,transparent 1px),linear-gradient(var(--forest) 1px,transparent 1px);background-size:28px 28px;mask-image:radial-gradient(ellipse 51% 85% at 86% 50%,#000,transparent);opacity:.07}
.signal{color:var(--grey);font-size:12px;display:flex;align-items:center;gap:7px}
.signal:before{background:var(--fern);box-shadow:0 0 0 3px var(--moss)}
.banner h2{font-family:var(--face);font-size:clamp(28px,3.65cqw,36px);line-height:1.13;font-weight:650;letter-spacing:-.04em;margin:9px 0 7px}
.banner h2 span{color:var(--forest)}
.hero:has(.intro h2:last-child){min-height:0}
.hero .intro h2:last-child{margin-bottom:0}
.banner p{overflow-wrap:anywhere;max-width:570px;font-size:13px;color:var(--grey);line-height:1.65}
.signal:before{content:"";width:6px;height:6px;border-radius:50%}
.signal .stamp:not(:empty):before{content:"· ";margin-right:2px}
.pending .signal{color:var(--warning)}
.pending .signal:before{background:var(--banked)}
.dialbox{grid-row:1/3;grid-column:2;padding:0 0 0 32px;gap:26px;align-self:stretch;border-left:1px solid var(--edge)}
.timer{font-size:clamp(28px,3.85cqw,44px);font-weight:650;line-height:1.15;letter-spacing:-.04em;margin:4px 0 8px;white-space:nowrap}
.timer small{font-size:.36em;margin:0 10px 0 3px;font-weight:500;letter-spacing:0}
.dial{width:124px;text-align:center;font-size:12px;color:var(--grey)}
.dial svg{width:100%;margin-bottom:-6px}
.dial text{font:600 19px var(--face);fill:var(--ink)}
.dialbox{color:var(--muted);font-size:12px}
.dial-time p{font-size:12px}
.timer{color:var(--ink)}
.timer small{color:var(--muted)}
.timer small:last-child{margin-right:0}
.dial{flex:none}
.dial svg{display:block}
.cycle{min-height:212px;gap:6px 24px}
.cycle .timer{font-size:clamp(28px,3.45cqw,42px)}
.filters{gap:8px;flex-wrap:wrap}
.field{display:flex;position:relative;align-items:center}
.field select{font:inherit;font-size:13px;color:inherit;appearance:none;border-radius:40px;border:1px solid var(--line);
  height:37px;padding:0 32px 0 12px;background:color-mix(in srgb,var(--paper) 88%,transparent);max-width:100%;cursor:pointer}
.field select:disabled{padding-right:14px;color:var(--muted);cursor:help;background:color-mix(in srgb,var(--fill) 68%,transparent)}
.field select:enabled:hover{border-color:color-mix(in srgb,var(--blue) 40%,var(--line));background:var(--paper)}
.field select:focus-visible{outline:2px solid var(--blue)}
.field:has(select:enabled):after{content:"";position:absolute;right:14px;width:6px;height:6px;transform:rotate(45deg);
  margin-top:-3px;border-right:1.5px solid;border-bottom:1.5px solid;pointer-events:none}
@supports (appearance:base-select){
  .field select:enabled,.field select::picker(select){appearance:base-select}
  .field select:enabled{width:178px;align-items:center;white-space:nowrap}
  .field select::picker-icon{display:none}
  .field select:open{outline:none;border-color:var(--blue);background:var(--paper);box-shadow:0 0 0 3px var(--glow)}
  .field:has(select:open):after{transform:rotate(225deg);margin-top:3px;color:var(--accent)}
  .field select::picker(select){
    margin-block:6px;padding:5px;min-width:max(178px,anchor-size(width));border:1px solid var(--line);
    border-radius:14px;background:var(--paper);color:var(--ink);font:400 13px/1.5 var(--face);
    box-shadow:var(--shadow),0 10px 28px -8px light-dark(#122a4c38,#0009);scrollbar-width:thin
  }
  .field option{padding:7px 10px;border-radius:9px;gap:12px;cursor:pointer}
  .field option:hover,.field option:focus-visible{background:var(--fill)}
  .field option:checked{background:var(--mint);color:var(--accent);font-weight:600}
  .field option:focus-visible{outline:1px solid var(--blue);outline-offset:-1px}
  .field option::checkmark{order:1;margin-left:auto;color:var(--accent)}
}
.metrics{grid-template-columns:repeat(3,minmax(0,1fr))}
.metric{display:flex;flex-direction:column;padding:16px 20px;gap:7px;color:var(--muted);font-size:13px}
.value{display:flex;align-items:baseline;gap:6px;line-height:1.15;font-size:14px;margin-bottom:2px}
.value strong,.metric .value{font-size:34px;font-weight:600;letter-spacing:-.04em;color:var(--ink)}
.detail{margin-top:auto}
.local .metric{background:linear-gradient(155deg,color-mix(in srgb,var(--blue) 5%,var(--paper)),var(--paper) 70%)}
.local .metric .value{overflow-wrap:anywhere;font-size:clamp(23px,3.45cqw,34px)}
.local .detail{margin-top:0;line-height:1.65}
.local .detail .done{color:var(--done)}
.local .detail .failed{color:var(--red)}
.local .detail .unpriced,.local .detail .low-hit{color:var(--warning)}
.local .detail .done,.local .detail .low-hit{font-weight:600}
.request-counts{display:flex;flex-wrap:wrap;gap:0 14px}
.request-counts span:first-child:before,.request-counts .failed:before{
  content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;margin:0 6px 1px 0}
@container tracker (min-width:651px){
  .local .metric .spark{margin-top:auto}
}
.local-scope{display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between;color:var(--muted);font-size:12px;margin-top:-6px}
.local-scope .warning{flex-basis:100%}
.local-scope span:last-child{margin-left:auto}
.spark{width:100%;height:34px;color:var(--blue);overflow:visible}
.spark polygon{fill:currentColor;opacity:.08}
.spark polyline{fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.health p,.heat-body{margin-top:14px}
.shortcut{color:var(--accent);background:var(--mint);margin-top:10px;border-radius:16px;font-size:12px;padding:5px 12px}
.daily-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(55px,1fr));gap:5px}
.daily-grid .day-cell{font-size:11px;padding:6px 3px;background:var(--empty);border-radius:6px}
.day-cell.missing{background:repeating-linear-gradient(135deg,var(--line) 0 2px,transparent 2px 4px)}
.day-cell[data-level="1"]{background:#cce7ff;color:#14243d}
.day-cell[data-level="2"]{background:#65b5ff;color:#10213b}
.day-cell[data-level="3"]{background:#176acc;color:white}
.day-cell[data-level="4"]{background:#124d94;color:white}
.daily-grid .day-cell:hover:not(:disabled){outline:1.5px solid var(--accent)}
.usage-heat{padding:16px 20px 18px;border-radius:14px}
.usage-heat h2{font:500 16px/1.4 var(--face)}
.usage-heat .pill{display:inline-grid;grid-template-columns:repeat(3,1fr);position:relative;isolation:isolate}
.usage-heat .pill::before{content:"";position:absolute;grid-area:1/1/2/2;inset:0;z-index:-1;pointer-events:none;
  border-radius:inherit;background:var(--paper);box-shadow:var(--pill-selection-shadow);
  translate:calc(var(--selection-index,0) * (100% + var(--pill-gap))) 0}
.usage-heat .pill:has(>button:nth-child(2)[aria-pressed=true]){--selection-index:1}
.usage-heat .pill:has(>button:nth-child(3)[aria-pressed=true]){--selection-index:2}
.usage-heat .pill button{height:29px;font-size:14px}
.usage-heat .pill button[aria-pressed=true]{background:transparent;box-shadow:none}
@media (prefers-reduced-motion:no-preference){
  .usage-heat .pill::before{transition:translate var(--pill-motion)}
}
.heat-body{position:relative}
.local-heat{display:grid;grid-template-rows:repeat(7,1fr);grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);
  gap:clamp(1px,calc(.48cqw - .75px),4px);aspect-ratio:53/7;width:100%;
  --cold:light-dark(#f1f1f1,#34383e);--hot:light-dark(#2876cb,#81bbff)}
.local-heat button.heat-cell{padding:0;border-radius:clamp(1px,.34cqw,3.5px);background:var(--cold)}
.local-heat .heat-cell[data-level]{background:color-mix(in srgb,var(--hot) var(--strength),var(--paper))}
.heat-cell[data-level="1"]{--strength:40%}
.heat-cell[data-level="2"]{--strength:60%}
.heat-cell[data-level="3"]{--strength:80%}
.heat-cell[data-level="4"]{--strength:100%}
.local-heat .heat-cell[data-state=unpriced]{background:repeating-linear-gradient(135deg,var(--line) 0 2px,var(--cold) 2px 4px)}
.local-heat .heat-cell[data-state=partial]{background-image:repeating-linear-gradient(135deg,#fff5 0 2px,transparent 2px 5px)}
.local-heat .heat-cell:is([data-state=known],[data-state=partial]):not([data-level]){box-shadow:inset 0 0 0 1px var(--hot)}
.local-heat .heat-cell:is(:hover,:focus-visible){outline:1.5px solid var(--ink);outline-offset:0}
.heat-axis{display:flex;justify-content:space-between;gap:2px;margin-top:6px;font-size:10.5px;color:var(--muted)}
.heat-tip{position:absolute;transform:translateY(calc(-100% - 6px));pointer-events:none;z-index:1;
  width:max-content;max-width:100%;padding:5px 9px;border-radius:7px;background:var(--ink);color:var(--paper);font-size:12px}
.daily-caption{justify-content:space-between;font-size:12px;margin-top:12px;color:var(--muted)}
.overview{--done:light-dark(#178045,#73d99d)}
.health-rows{display:grid;gap:10px;padding-top:15px}
.health-row,.turn-row{display:grid;grid-template-columns:135px minmax(0,1fr) 76px;align-items:center;gap:10px;font-size:12px}
.health-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rail-total{text-align:right;color:var(--muted)}
.health-rail{display:grid;grid-template-columns:repeat(32,minmax(0,1fr));gap:3px}
.health-rail button.health-cell{width:100%;padding:0;height:16px;border-radius:3px;background:var(--empty)}
.health-rail .health-cell[data-state=recorded]{background:color-mix(in srgb,var(--blue) 45%,var(--empty))}
.health-rail .health-cell[data-state=completed],.turn-counts .done:before{background:var(--done)}
.health-rail .health-cell[data-state=failed],.turn-counts .failed:before{background:var(--red)}
.health-rail .health-cell[data-state=interrupted],.turn-counts .interrupted:before{background:var(--gold)}
.health-cell:is(:hover,:focus-visible){outline:1.5px solid var(--ink);outline-offset:1px}
.turn-row{padding-top:12px;border-top:1px solid var(--line)}
.turn-rate{color:var(--ink);font-size:14px;font-weight:600}
.turn-counts{margin-top:10px;gap:6px 16px;font-size:12px}
.turn-counts span:before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.health-readout{display:block;margin-top:10px;overflow-wrap:anywhere}
.day-readout:empty,.health-readout:empty{display:none}
.turn-errors{margin-top:12px;border-top:1px solid var(--line);padding-top:12px;font-size:13px}
.turn-errors summary{color:var(--red);width:fit-content}
.turn-error{display:grid;grid-template-columns:1.5fr 1.3fr 1.3fr .7fr;gap:4px 12px;padding-top:10px;overflow-wrap:anywhere}
.turn-error span:first-child,.turn-error span:last-child{color:var(--muted)}
.bulletin{border-radius:16px;background:color-mix(in srgb,var(--paper) 84%,transparent);border:1px solid var(--line);padding:10px 14px;font-size:12px;color:var(--muted)}
.bulletin button,.account-title .stamp{margin-left:auto}
.bulletin p{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;color:var(--ink);margin-top:4px}
.tag{background:var(--mint);color:var(--accent);border-radius:9px;padding:3px 8px}
.tag.banked{color:var(--warning);background:color-mix(in srgb,var(--banked) 18%,transparent)}
.stats{grid-template-columns:1.6fr 1fr 1fr}
.stat{display:flex;flex-direction:column;gap:8px;min-height:163px;padding:16px 20px;color:var(--muted);font-size:13px}
.stat .row{row-gap:4px}
.bottom,.ruler{margin-top:auto}
.track{display:flex;background:var(--empty);border-radius:12px;overflow:hidden;gap:2px;height:8px;margin-bottom:10px}
.ruler{position:relative;margin-bottom:11px}
.tick{position:absolute;left:66.66%;top:-4px;display:flex;align-items:center;flex-direction:column;transform:translateX(-50%);font-size:11px;gap:3px}
.tick:before{content:"";width:2px;height:16px;background:var(--muted);border-radius:3px}
.ruler i{background:linear-gradient(90deg,var(--moss),var(--auto));border-radius:12px}
.profile{--weekly-quota:light-dark(#78c8a1,#96dbb6);gap:24px;padding-top:16px;margin-top:14px;border-top:1px solid var(--line)}
.gauge{width:74px}
.windows,.info{display:grid;gap:12px}
.windows{margin-right:12px}
.window{display:grid;align-items:center;grid-template-columns:9px 1fr auto auto;gap:9px;font-size:13px}
.window b:last-child{font-size:17px;text-align:right;min-width:55px}
.window .red{color:var(--red)}
.info{width:33%;gap:6px;border-left:1px solid var(--line);padding-left:24px}
.pair b{font-size:14px}
.credit summary{display:flex;align-items:center;gap:5px}
.disclosure{margin-left:auto}
.credit[open] .disclosure{transform:rotate(90deg)}
.credit p{padding-top:7px;overflow-wrap:anywhere}
.credit p+p{border-top:1px solid var(--line);margin-top:7px}
.year{gap:5px}
.year button{padding:5px}
.note,.legend,.meta,.sources{flex-wrap:wrap;row-gap:5px}
.note{justify-content:space-between;margin:6px 0 14px;line-height:1.6}
.heatmap{overflow-x:auto;scrollbar-width:thin;overscroll-behavior:contain}
.calendar{display:flex;gap:8px;min-width:595px;padding:4px 3px 5px 0}
.grid,.weekdays{display:grid;gap:clamp(2px,.36cqw,4px);grid-template-rows:18px repeat(7,clamp(8px,1.23cqw,13px));color:var(--muted);font-size:11px;line-height:1}
.grid{flex:1}
.weekdays{align-items:center;font-size:10px}
.month{white-space:nowrap}
.cell{background:var(--empty);padding:0;min-width:0;border-radius:3px;width:100%;height:100%}
.cell.future{background:var(--future)}
.cell[data-kind=regular]{background:var(--auto)}
.cell[data-kind=banked]{background:var(--banked)}
.cell[data-kind=unknown]{background:var(--unknown)}
button.cell:hover:not(:disabled),button.cell[aria-pressed=true]{outline:1.5px solid var(--ink);outline-offset:1px}
button.cell[data-kind]:hover{background:var(--ink)}
.legend{gap:16px;margin-top:9px}
.legend .dot{margin-right:6px}
.list{margin-top:15px}
.record{display:grid;align-items:center;grid-template-columns:2fr 1.3fr 1.2fr 1fr;gap:8px;padding:10px 12px;border-bottom:1px solid var(--subtle)}
.record a{justify-self:end}
.record span:first-child{font-size:13px}
.record .regular{color:var(--accent)}
.record .banked{color:var(--blue)}
.more{margin-top:6px;font-size:12px}
.timeline>.row:first-child{margin-bottom:18px}
.post{position:relative;padding:0 0 22px 20px;margin-left:5px;overflow-wrap:anywhere}
.post .dot{position:absolute;top:6px;left:-4px}
.post:has(+.post):after{content:"";position:absolute;left:0;top:17px;bottom:-3px;width:1px;background:var(--line)}
.meta b,.post p{font-size:13px}
.post p{margin-top:5px;line-height:1.65}
@container tracker (max-width:960px){
  .scroll,.head{padding-inline:24px}
  .stats{grid-template-columns:1fr 1fr}
  .stat:first-child{grid-column:span 2}
  .banner{gap:12px 18px;padding:20px}
  .dialbox{gap:12px;padding-left:16px}
  .dial{width:102px}
  .timer,.cycle .timer{font-size:30px}
  .metric{padding:14px}
}
@container tracker (max-width:790px){
  .banner{grid-template-columns:minmax(0,1fr);gap:16px}
  .dialbox{grid-area:auto;padding:12px 0 0;border:0;border-top:1px solid var(--line);justify-content:space-between}
  .cycle .filters{grid-row:2}
  .timer,.cycle .timer{font-size:34px}
  .metric .value{font-size:25px}
  .profile{gap:16px}
  .windows{margin-right:0}
  .window{grid-template-columns:9px 1fr auto;gap:0 7px}
  .window span{grid-area:2 / 2 / 3 / 4}
  .info{width:37%;padding-left:16px}
  .gauge{width:64px}
  .account-title .stamp{order:4}
  .account-title .border{margin-left:auto}
  .controls{gap:6px}
  .toolbar{gap:6px;flex-wrap:wrap}
}
@container tracker (max-width:650px){
  .scroll{padding:10px 16px 36px}
  .head{padding:16px 16px 8px}
  .controls{width:100%}
  .controls .tabs,.tabs button{flex:1}
  .brand{font-size:19px}
  .overview,.radar,.stats,.metrics{gap:12px}
  .card{padding:16px}
  .metrics{grid-template-columns:minmax(0,1fr)}
  .metric{display:grid;grid-template-columns:1fr auto;align-items:center;padding:12px 15px;gap:5px;border-radius:13px}
  .metric .row{flex-direction:row-reverse;gap:7px}
  .metric .detail{grid-column:1/-1;font-size:12px}
  .metric .tile{width:23px;height:23px}
  .metric .value{font-size:23px;margin:0}
  .local .metric{grid-template-columns:minmax(0,1fr) minmax(0,34%)}
  .local .metric .value,.local .metric .detail{grid-column:1}
  .metric .spark{grid-area:1/2/4/3}
  .health-row,.turn-row{grid-template-columns:minmax(0,1fr) auto;gap:5px}
  .health-rail{grid-area:2/1/3/3;gap:2px}
  .turn-error{grid-template-columns:1.3fr 1fr}
  .turn-error+.turn-error{border-top:1px solid var(--line);margin-top:10px}
  .stat{padding:14px;font-size:12px;min-height:146px}
  .value strong{font-size:30px}
  .filters{gap:6px}
  .field select{font-size:12px;height:33px;padding:0 26px 0 10px}
  .profile{flex-wrap:wrap}
  .info{width:100%;border-left:0;border-top:1px solid var(--line);padding:12px 0 0}
  .row{gap:6px}
  .record{grid-template-columns:1fr 1fr auto;gap:3px;padding-inline:0}
  .record span:first-child{grid-column:1/3;width:100%}
  .record a{grid-area:1/3/3/4}
  .meta .fill{flex:auto}
  .note{align-items:flex-start;flex-direction:column}
  .pill button{padding-inline:8px;font-size:12px}
  .tabs button{font-size:13px}
  .legend,.stat .legend{gap:7px;font-size:11px}
}
@container tracker (max-width:505px){
  .filters{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr)}
  .usage-heat .pill button{font-size:12px;height:25px}
  .field select,.field select:enabled{width:100%}
  .dialbox{gap:4px}
  .dial{width:88px;font-size:11px}
  .timer,.cycle .timer{font-size:clamp(21px,7.1cqw,30px)}
  .timer small{margin-right:5px}
  .dial-time p{font-size:11px}
  .gauge{width:54px}
  .legend .fill,.year,.account-title .stamp{flex-basis:100%}
  .stat{padding:12px}
  .banner h2{font-size:27px}
}
@container tracker (max-width:365px){
  .gauge{display:none}
  .head,.scroll{padding-inline:10px}
  .dial{width:71px}
  .card{padding:12px}
  .field select{font-size:11px;padding-inline:8px 20px}
  .field:has(select:enabled):after{right:9px}
  .tabs button,.pill button{padding-inline:6px}
  .stats{grid-template-columns:minmax(0,1fr)}
  .stat:first-child{grid-column:1}
  .stat{min-height:136px}
}
@container tracker (max-width:285px){
  .filters{display:flex;flex-direction:column}
  .dialbox{flex-wrap:wrap}
  .controls{flex-wrap:wrap}
  .controls .tabs{flex-basis:100%}
  .card h2.fill{flex-basis:100%}
  .brand{font-size:16px}
}
@media (forced-colors:active){
  .dot{fill:CanvasText}
  .pill button[aria-selected=true]{outline:2px solid}
  .usage-heat .pill::before{outline:1px solid Highlight;outline-offset:-1px}
}
`;
