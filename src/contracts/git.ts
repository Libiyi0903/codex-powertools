export type GitAction = {
  seq: number; kind: 'open' | 'list' | 'choose' | 'prepare' | 'confirm' | 'close'; id?: string;
};
export type GitView = {
  seq: number; scope: string; waiting: boolean; directory: string; folder: string;
  choices: { id: string; path: string; label: string }[];
  selected?: string; head?: string; linked?: boolean;
  branches?: { id: string; name: string; occupied?: string; unsafe?: boolean }[];
  blocked?: string; notice?: string;
  review?: { id: string; root: string; from: string; to: string };
};
