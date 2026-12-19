import type { QuotaView } from './quota.ts';

// Used in the isolated renderer and by time-controlled tests. Timestamp
// conversion, countdown and pacing need no network traffic.
export function describeQuota(view: QuotaView, now: number) {
  const two = (n: number) => String(n).padStart(2, '0');
  function time(ms: number, seconds = false) {
    const date = new Date(ms);
    return two(date.getHours()) + ':' + two(date.getMinutes()) + (seconds ? ':' + two(date.getSeconds()) : '');
  }
  function dateTime(seconds: number) {
    const date = new Date(seconds * 1000);
    const year = new Date(now).getFullYear() === date.getFullYear() ? '' : date.getFullYear() + '年';
    return year + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + time(seconds * 1000);
  }
  function duration(seconds: number) {
    const days = Math.floor(seconds / 86400);
    return (days ? days + ' 天 ' : '') + two(Math.floor(seconds / 3600) % 24) + ':' +
      two(Math.floor(seconds / 60) % 60) + ':' + two(seconds % 60);
  }
  function label(minutes: number) {
    if (minutes === 10080) return { title: '每周额度', short: '周' };
    if (minutes % 1440 === 0) return { title: minutes / 1440 + ' 天额度', short: minutes / 1440 + '天' };
    if (minutes % 60 === 0) return { title: minutes / 60 + ' 小时额度', short: minutes / 60 + 'h' };
    return { title: minutes + ' 分钟额度', short: minutes + '分' };
  }
  function pct(value: number) {
    if (value > 0 && value < .1) return '<0.1%';
    if (value < 100 && value > 99.9) return '>99.9%';
    return Number(value.toFixed(1)) + '%';
  }
  const items = (view.state === 'ready' ? view.windows : [])
    .filter(w => w.resetsAt === null || w.resetsAt * 1000 > now)
    .map(w => {
      const until = w.resetsAt === null ? null : w.resetsAt * 1000 - now;
      return {
        ...w, ...label(w.minutes), percent: pct(w.remaining),
        reset: w.resetsAt === null ? '未提供重置时间' : dateTime(w.resetsAt),
        countdown: until === null ? null : duration(Math.ceil(until / 1000)),
      };
    });
  const weekly = items.find(w => w.minutes === 10080);
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const leftMs = weekly?.resetsAt == null ? 0 : weekly.resetsAt * 1000 - now;
  let pace = null;
  if (weekly && leftMs > 0 && leftMs <= weekMs) {
    const timeLeft = leftMs / weekMs * 100;
    const delta = Number((weekly.remaining - timeLeft).toFixed(1));
    pace = {
      timeLeft, timeLabel: pct(timeLeft), remaining: weekly.remaining, quotaLabel: weekly.percent, delta,
      text: !delta ? '与匀速参考持平' : '剩余额度比匀速参考' + (delta > 0 ? '多 ' : '少 ') +
        Math.abs(delta) + ' 个百分点',
    };
  }
  const state = view.state === 'ready' && !items.length ? 'expired' : view.state;
  const messages = {
    loading: '正在查询当前账号的额度…',
    ready: '',
    'signed-out': '未登录或登录已失效。请在 Codex 中登录后刷新。',
    unsupported: '当前登录方式未提供 ChatGPT 额度。',
    identity: '账号状态变更或无法核对，已清除旧额度。请稍后刷新。',
    'no-limits': '当前账号未返回可用的 Codex 额度窗口。',
    expired: '已到重置时间，等待服务端更新额度。',
    unavailable: '本机额度服务不可用，请检查 Codex 安装。',
    network: '暂时无法连接额度服务，请检查网络后刷新。',
    timeout: '查询额度超时，请稍后刷新。',
    failed: '暂时无法获取额度，请稍后刷新。',
  };
  return {
    state, items, pace, message: messages[state],
    refreshing: view.state === 'ready' && view.refreshing === true,
    checked: view.state === 'ready' && items.length ? time(view.checkedAt, true) : null,
  };
}
