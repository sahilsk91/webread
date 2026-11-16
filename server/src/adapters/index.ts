import type { YtAdapter, SearchProvider } from '../tools.js';
import type { Config } from '../config.js';
import { brave } from './brave.js';
import { github } from './github.js';
import { hn } from './hn.js';
import { reddit } from './reddit.js';
import { searxng } from './searxng.js';
import { findYtDlp, YtDlp } from './yt.js';

export function buildProviders(): Record<string, SearchProvider> {
  return { hn, github, brave, searxng, reddit };
}

/** The yt adapter exists only when a runnable yt-dlp is around. */
export function buildYt(cfg: Config): YtAdapter | undefined {
  const bin = findYtDlp(cfg);
  return bin ? new YtDlp(bin) : undefined;
}
