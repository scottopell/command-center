import { homedir } from 'node:os';
import path from 'node:path';
export function standardDataDirectory() { return path.join(homedir(), 'Library/Application Support/CommandCenter'); }
export function dataDirectory() { return process.env.COMMAND_CENTER_DATA_DIR || standardDataDirectory(); }
export const defaultPort = 19287;
