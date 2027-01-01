import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const BG_PATH = join(HERE, '..', '..', 'assets', 'close-bg.jpg');

const SCALE = 3;
const W = 736 * SCALE;
const H = 458 * SCALE;

const FONT_DIR = '/usr/share/fonts/truetype/lato';
const FONT_BLACK = join(FONT_DIR, 'Lato-Black.ttf');
const FONT_BOLD = join(FONT_DIR, 'Lato-Bold.ttf');
const FONT_SEMI = join(FONT_DIR, 'Lato-Semibold.ttf');
const FONT_MED = join(FONT_DIR, 'Lato-Medium.ttf');

const WHITE = '#FFFFFF';
const MUTED = '#D7D3E0';
const GREEN = '#37E39A';
const RED = '#FF5B6E';
const GOLD = '#FFD24A';
const SHADOW = '#000000C0';
const GFILL = 'rgba(255,255,255,0.06)';
const GBORD = 'rgba(255,255,255,0.11)';

export type CardInput = {
  readonly pair: string;
  readonly state?: 'POSITION CLOSED' | 'LIVE POSITION';
  readonly netProfitUsd: number | null;
  readonly pnlPct: number | null;
  readonly totalValueUsd: number;
  readonly valueUsd: number;
  readonly feeUsd: number;
};

function money(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000)
    return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(4)}`;
  return `${sign}$${abs.toFixed(6)}`;
}

function signedMoney(n: number | null): string {
  if (n == null) return '—';
  const base = money(Math.abs(n)).replace('$', '');
  return n < 0 ? `-$${base}` : `+$${base}`;
}

function pct(p: number | null): string {
  if (p == null || !Number.isFinite(p)) return '';
  const s = p < 0 ? '-' : '+';
  return `${s}${Math.abs(p).toFixed(2)}%`;
}

function textLayer(params: {
  text: string;
  gravity: string;
  x: number;
  y: number;
  size: number;
  color: string;
  font: string;
}): string[] {
  const { text, gravity, x, y, size, color, font } = params;
  const s = size * SCALE;
  const px = x * SCALE;
  const py = y * SCALE;
  const off = Math.max(3, Math.round(s * 0.05));
  return [
    '-font',
    font,
    '-pointsize',
    String(s),
    '-gravity',
    gravity,
    '-fill',
    SHADOW,
    '-annotate',
    `+${px + off}+${py + off}`,
    text,
    '-fill',
    color,
    '-annotate',
    `+${px}+${py}`,
    text,
  ];
}

export async function generatePositionCard(input: CardInput): Promise<Buffer> {
  await access(BG_PATH);
  const profitColor = input.netProfitUsd == null ? GOLD : input.netProfitUsd >= 0 ? GREEN : RED;

  const args: string[] = [BG_PATH, '-resize', `${W}x${H}!`];

  const s = SCALE;
  const sw = String(Math.max(2, Math.round(s * 1.2)));
  const drawPanel = (x: number, y: number, w: number, h: number, r: number) =>
    args.push(
      '-fill', GFILL, '-stroke', GBORD, '-strokewidth', sw,
      '-draw', `roundrectangle ${x * s},${y * s} ${(x + w) * s},${(y + h) * s} ${r * s},${r * s}`,
    );
  drawPanel(180, 78, 376, 132, 24);
  drawPanel(24, 368, 688, 80, 24);

  args.push(
    ...textLayer({
      text: input.pair.toUpperCase(),
      gravity: 'NorthWest',
      x: 34,
      y: 28,
      size: 22,
      color: WHITE,
      font: FONT_BOLD,
    }),
  );

  args.push(
    ...textLayer({
      text: input.state ?? 'POSITION CLOSED',
      gravity: 'North',
      x: 0,
      y: 96,
      size: 15,
      color: MUTED,
      font: FONT_MED,
    }),
  );
  args.push(
    ...textLayer({
      text: signedMoney(input.netProfitUsd),
      gravity: 'North',
      x: 0,
      y: 122,
      size: 46,
      color: profitColor,
      font: FONT_BLACK,
    }),
  );
  const pctStr = pct(input.pnlPct);
  if (pctStr) {
    args.push(
      ...textLayer({
        text: pctStr,
        gravity: 'North',
        x: 0,
        y: 180,
        size: 22,
        color: profitColor,
        font: FONT_BOLD,
      }),
    );
  }

  args.push(
    ...textLayer({
      text: 'VALUE',
      gravity: 'SouthWest',
      x: 36,
      y: 62,
      size: 13,
      color: MUTED,
      font: FONT_MED,
    }),
  );
  args.push(
    ...textLayer({
      text: money(input.valueUsd),
      gravity: 'SouthWest',
      x: 36,
      y: 30,
      size: 24,
      color: WHITE,
      font: FONT_SEMI,
    }),
  );

  args.push(
    ...textLayer({
      text: 'TOTAL VALUE',
      gravity: 'South',
      x: 0,
      y: 62,
      size: 13,
      color: MUTED,
      font: FONT_MED,
    }),
  );
  args.push(
    ...textLayer({
      text: money(input.totalValueUsd),
      gravity: 'South',
      x: 0,
      y: 28,
      size: 26,
      color: GOLD,
      font: FONT_BLACK,
    }),
  );

  args.push(
    ...textLayer({
      text: 'FEES',
      gravity: 'SouthEast',
      x: 36,
      y: 62,
      size: 13,
      color: MUTED,
      font: FONT_MED,
    }),
  );
  args.push(
    ...textLayer({
      text: money(input.feeUsd),
      gravity: 'SouthEast',
      x: 36,
      y: 30,
      size: 24,
      color: GREEN,
      font: FONT_SEMI,
    }),
  );

  const dir = await mkdtemp(join(tmpdir(), 'unicrit-card-'));
  const out = join(dir, 'card.jpg');
  args.push('-quality', '92', out);

  try {
    await run('convert', args);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Backward-compatible close-card name used by the close flow. */
export const generateCloseCard = generatePositionCard;

export const CARD_DIMENSIONS = { width: W, height: H };
