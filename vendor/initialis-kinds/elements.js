// Элементы орнамента буквицы по её настройкам P (iniSettingsFor): лист, цветок, ягода, стебель, завиток —
// каждый отдельным SVG <symbol> (контуры из движка INITIĀLIS, те же формы, что в буквице книги).
// Уходят модели текстом вместо картинки: игра строит свой узор из этих форм.
// Штамп ?v= — тот же, что у движка (vendor/initialis/render/src/*.js): иначе реестр видов загрузится вторым экземпляром.
import { leaf, flower } from '../initialis/render/src/shapes.js?v=a8136959';
import { need } from '../initialis/render/src/kinds.js?v=a8136959';
import { DEFAULTS } from '../initialis/render/src/params.js?v=a8136959';

const TAU = Math.PI * 2;
const r1 = v => Math.round(v * 10) / 10;
const path = poly => 'M' + poly.map(([x, y]) => r1(x) + ' ' + r1(y)).join('L') + 'Z';
const line = pts => 'M' + pts.map(([x, y]) => r1(x) + ' ' + r1(y)).join('L');
function box(all, pad = 2) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of all) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return `${r1(x0 - pad)} ${r1(y0 - pad)} ${r1(x1 - x0 + 2 * pad)} ${r1(y1 - y0 + 2 * pad)}`;
}
// форма движка ({ polys, lines, dots }) → <symbol>: заливка — class="f", прожилки — class="d", точки — class="f"
function symbol(id, s) {
  const pts = [...s.polys.flat(), ...(s.lines || []).flat(), ...(s.dots || []).map(d => [d[0], d[1]])];
  if (!pts.length) return '';
  const body = s.polys.map(p => `<path class="f" d="${path(p)}"/>`).join('') +
    (s.lines || []).filter(l => l.length > 1).map(l => `<path class="d" d="${line(l)}"/>`).join('') +
    (s.dots || []).map(d => `<circle class="f" cx="${r1(d[0])}" cy="${r1(d[1])}" r="${r1(d[2])}"/>`).join('');
  return `<symbol id="${id}" viewBox="${box(pts)}">${body}</symbol>`;
}

export async function elementsSvg(P0) {
  const P = { ...DEFAULTS, ...P0 }; // как в движке: чего нет в настройках — по умолчанию
  await need(P, true);
  const out = [], notes = [];
  if (P.oLeaf && P.oLeaf !== 'none') {
    const s = leaf(P.oLeaf, { x: 0, y: 0, dir: -Math.PI / 2, len: 60, width: P.oLeafW ?? 0.55, lobes: P.oLobes, depth: P.oLobeDepth,
      serr: P.oSerr || 0, bend: (P.oLeafCurl ?? 0.4) * 0.9, curl: (P.oLeafCurl ?? 0.4) * 1.3, detail: P.oDetail, settings: P });
    out.push(symbol('orn-leaf', s)); notes.push(`orn-leaf: ${P.oLeaf} leaf${P.oDetail && P.oDetail !== 'none' ? ', ' + P.oDetail : ''}, base at the bottom`);
  }
  if (P.oFlower && P.oFlower !== 'none') {
    const s = flower(P.oFlower, { x: 0, y: 0, r: 24, dir: -Math.PI / 2, rot: 0, petals: P.oPetals, detail: P.oDetail, settings: P });
    out.push(symbol('orn-flower', s)); notes.push(`orn-flower: ${P.oFlower} flower`);
  }
  if ((P.oBerries || 0) > 0 || (P.oDots || 0) > 0) {
    out.push(`<symbol id="orn-berry" viewBox="-5 -5 10 10"><circle class="f" r="4"/></symbol>`);
    notes.push(`orn-berry: berry or dot${P.oBerries > 0.3 ? ', often in clusters of 3–6' : ', sparse'}`);
  }
  // стебель: короткая S-линия в манере буквицы (сплошной, точками, бусинами, штрихом, двойной, с шипами)
  const st = P.oStemStyle || 'solid', w = Math.max(1.5, Math.min(6, (P.oStemW || 9) / 3));
  const S = []; for (let i = 0; i <= 40; i++) { const t = i / 40; S.push([t * 120, Math.sin(t * TAU) * 14]); }
  let stem;
  if (st === 'dotted' || st === 'beaded') stem = S.filter((_, i) => i % (st === 'beaded' ? 4 : 2) === 0).map(([x, y]) => `<circle class="f" cx="${r1(x)}" cy="${r1(y)}" r="${r1(st === 'beaded' ? w * 0.9 : w * 0.55)}"/>`).join('');
  else if (st === 'double') stem = [-w, w].map(o => `<path class="s" d="${line(S.map(([x, y]) => [x, y + o]))}" stroke-width="${r1(w * 0.5)}" fill="none"/>`).join('');
  else stem = `<path class="s" d="${line(S)}" stroke-width="${r1(w)}" fill="none"${st === 'dashed' ? ` stroke-dasharray="${r1(w * 3)} ${r1(w * 2)}"` : ''} stroke-linecap="round"/>` +
    (st === 'thorny' ? S.filter((_, i) => i % 6 === 3).map(([x, y]) => `<path class="f" d="M${r1(x - w)} ${r1(y)}L${r1(x)} ${r1(y - w * 3)}L${r1(x + w)} ${r1(y)}Z"/>`).join('') : '');
  out.push(`<symbol id="orn-stem" viewBox="-8 -22 136 44">${stem}</symbol>`); notes.push(`orn-stem: ${st} stem`);
  // завиток: спираль, туже при большом oCurl
  const turns = 0.8 + (P.oCurl ?? 0.6) * 1.6, C = [];
  for (let i = 0; i <= 60; i++) { const t = i / 60, a = t * turns * TAU, r = 26 * (1 - t * 0.85); C.push([Math.cos(a) * r, Math.sin(a) * r]); }
  out.push(`<symbol id="orn-curl" viewBox="-30 -30 60 60"><path class="s" d="${line(C)}" stroke-width="${r1(Math.max(1.2, w * 0.6))}" fill="none" stroke-linecap="round"/></symbol>`);
  notes.push('orn-curl: tendril curl');
  const look = { density: P.oDensity, curl: P.oCurl, berries: P.oBerries, flowers: P.oFlowerChance, stem: P.oStemStyle, detail: P.oDetail };
  return { look, svg: `<svg xmlns="http://www.w3.org/2000/svg" style="display:none"><defs>${out.join('')}</defs></svg>`, notes };
}
