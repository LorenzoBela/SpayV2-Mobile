// Widget contrast check (plan 5.4, R11). No dependencies. Exits 1 on any failure.
// Layers the glass fill (and the top specular highlight) over pure black and pure white
// wallpapers, the two extremes, then checks the text tokens against the result.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THEMES = { light: 'widgets/values/widget_colors.xml', dark: 'widgets/values-night/widget_colors.xml' };

export function readTokens(file) {
  const xml = readFileSync(path.join(root, file), 'utf8');
  const tokens = {};
  for (const [, name, hex] of xml.matchAll(/<color name="widget_v2_(\w+)">#([0-9A-Fa-f]{6,8})<\/color>/g)) {
    tokens[name] = parseColor(hex);
  }
  return tokens;
}

// Android color hex: AARRGGBB or RRGGBB.
export function parseColor(hex) {
  const value = hex.length === 6 ? `FF${hex}` : hex;
  const [a, r, g, b] = value.match(/../g).map((pair) => parseInt(pair, 16));
  return { a: a / 255, r, g, b };
}

const over = (top, bottom) => ({
  a: 1,
  r: top.r * top.a + bottom.r * (1 - top.a),
  g: top.g * top.a + bottom.g * (1 - top.a),
  b: top.b * top.a + bottom.b * (1 - top.a),
});

const channel = (value) => {
  const s = value / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ({ r, g, b }) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

export function contrast(first, second) {
  const [high, low] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const WALLPAPERS = { black: parseColor('000000'), white: parseColor('FFFFFF') };

// Rules: [fill token, text token, minimum ratio, enforced].
// Frosted shows captions, so text must reach 4.5:1. Clear shows only the 20sp+ hero (D7), so 3:1.
// Status colors must reach 3:1 (non-text, WCAG 1.4.11). The brand accent is checked as an advisory.
/** @type {[string, string, number, boolean][]} */
const RULES = [
  ['fill', 'text_primary', 4.5, true],
  ['fill', 'text_secondary', 4.5, true],
  ['fill_clear', 'text_primary', 3, true],
  ...['positive', 'warning', 'critical'].map((token) => ['fill', token, 3, true]),
  ['fill', 'accent', 3, false],
];

export function checkContrast(themes = Object.fromEntries(Object.entries(THEMES).map(([t, f]) => [t, readTokens(f)]))) {
  const results = [];
  for (const [theme, tokens] of Object.entries(themes)) {
    for (const [fill, text, minimum, enforced] of RULES) {
      if (!tokens[fill] || !tokens[text]) {
        results.push({ theme, fill, text, ratio: 0, minimum, enforced: true, pass: false, worst: 'missing token' });
        continue;
      }
      let worst = { ratio: Infinity, where: '' };
      for (const [wallpaper, color] of Object.entries(WALLPAPERS)) {
        const glass = over(tokens[fill], color);
        for (const [layer, background] of [['', glass], [' + specular', over(tokens.specular ?? { a: 0, r: 0, g: 0, b: 0 }, glass)]]) {
          const ratio = contrast(tokens[text], background);
          if (ratio < worst.ratio) worst = { ratio, where: `${wallpaper} wallpaper${layer}` };
        }
      }
      results.push({ theme, fill, text, ratio: worst.ratio, minimum, enforced, pass: worst.ratio >= minimum, worst: worst.where });
    }
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = checkContrast();
  for (const r of results) {
    const status = r.pass ? 'PASS' : r.enforced ? 'FAIL' : 'WARN';
    console.log(`${status}  ${r.theme.padEnd(5)} ${r.text.padEnd(14)} on ${r.fill.padEnd(10)} ${r.ratio.toFixed(2)}:1 (min ${r.minimum}:1, worst: ${r.worst})`);
  }
  process.exit(results.some((r) => r.enforced && !r.pass) ? 1 : 0);
}
