import type { ToolEntry } from './shell.mjs';
export function buildTools(): Promise<ToolEntry[]>;
export function renderPageShell(html: string, active: string): Promise<string>;
