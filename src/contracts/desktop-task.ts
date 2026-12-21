export type Task = 'unknown' | 'busy' | 'idle';
export type TaskReading = { task: Task; epoch: number };
