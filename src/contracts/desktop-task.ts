export type Task = 'unknown' | 'busy' | 'idle';
// Only a new binding (null) or a specific completion (turn ID) may be
// corroborated by the local history. Other unknown states stay blocked.
export type TaskReading = { task: Task; epoch: number; historyTurn?: string | null };
