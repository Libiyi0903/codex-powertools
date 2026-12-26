// Only a fixed diagnostic code can cross the page boundary. No native error,
// account, room, thread or topic identifier is needed for the settings UI.
export const dotIssues = {
  page:'Dot 页面不可见或未就绪',
  offline:'客户端离线或网络状态未确认',
  account:'账号状态不一致或未就绪',
  profiles:'Dot 列表不完整或已过期',
  messages:'消息或审批状态未同步',
  room:'会话实时状态不完整',
  topics:'任务列表不完整或未同步',
  subscription:'后台任务尚未同步或未确认结束',
  child:'子任务状态未确认',
} as const;
export type DotIssue = keyof typeof dotIssues;
export const isDotIssue=(key:unknown):key is DotIssue=>typeof key==='string' && Object.hasOwn(dotIssues,key);
