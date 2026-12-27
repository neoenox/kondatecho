// こんだて帖 — 料理用語のデータ（用語・やさしい解説・切り方のイラスト）
//
// 用語を足すときは COOKING_TERMS に 1 件追加するだけでよい。
// - term: 本文で見つけたらリンクにする言葉
// - aliases: 同じ意味の書き方（千切り / せん切り など）
// - description: 解説の行（1〜3行を目安）
// - figure.shapes: インライン SVG の図形（viewBox は 0 0 96 72）
//
// このファイルは DOM を使わない（アプリとテストの両方から読み込むため）。

const BOARD = [
  { tag: 'rect', x: 6, y: 46, width: 84, height: 18, rx: 6, fill: '#e6c795' },
  { tag: 'rect', x: 10, y: 61, width: 76, height: 3, rx: 1.5, fill: '#cda876' },
];

/** 包丁（刃 + 柄） */
function knife(cx = 64, cy = 10, rotate = -20) {
  return {
    tag: 'g',
    transform: `rotate(${rotate} ${cx} ${cy})`,
    children: [
      {
        tag: 'polygon',
        points: `${cx - 14},${cy + 10} ${cx + 14},${cy + 4} ${cx + 14},${cy + 13} ${cx - 14},${cy + 16}`,
        fill: '#d7e0e0',
        stroke: '#93a3a3',
        'stroke-width': 1,
      },
      { tag: 'rect', x: cx + 14, y: cy + 5, width: 12, height: 8, rx: 3, fill: '#8a6240' },
    ],
  };
}

/** まな板 + 切った野菜 + 包丁 */
function scene(pieces, opts = {}) {
  return [...BOARD, ...pieces, knife(opts.knifeX, opts.knifeY, opts.rotate)];
}

/** ボウル（下味・あく抜きなど） */
function bowl(pieces) {
  return [
    { tag: 'path', d: 'M16 38 a32 26 0 0 0 64 0 z', fill: '#f2ece0', stroke: '#d8cfba', 'stroke-width': 1.5 },
    ...pieces,
    { tag: 'ellipse', cx: 48, cy: 38, rx: 32, ry: 8, fill: '#e9f1ec', stroke: '#d8cfba', 'stroke-width': 1.5 },
  ];
}

/** 鍋（油通し・茹でこぼすなど） */
function pot(liquidFill, pieces = []) {
  return [
    { tag: 'rect', x: 14, y: 40, width: 68, height: 22, rx: 8, fill: '#c6d0cc' },
    { tag: 'rect', x: 10, y: 36, width: 4, height: 10, rx: 2, fill: '#aab6b1' },
    { tag: 'rect', x: 82, y: 36, width: 4, height: 10, rx: 2, fill: '#aab6b1' },
    { tag: 'ellipse', cx: 48, cy: 40, rx: 34, ry: 10, fill: '#aab6b1' },
    { tag: 'ellipse', cx: 48, cy: 40, rx: 30, ry: 8, fill: liquidFill },
    ...pieces,
  ];
}

const ORANGE = '#e9884a';
const DAIKON = '#f6f1e4';
const GREEN = '#7fae63';
const ONION = '#f3e3bd';

/** さいの目・角切りで使う立方体 */
function cube(x, y, size, fill) {
  const top = size * 0.42;
  return {
    tag: 'g',
    children: [
      { tag: 'rect', x, y, width: size, height: size, rx: 1.2, fill },
      {
        tag: 'polygon',
        points: `${x},${y} ${x + top},${y - top} ${x + size + top},${y - top} ${x + size},${y}`,
        fill: '#ffffff',
        opacity: 0.55,
      },
    ],
  };
}

export const COOKING_TERMS = [
  {
    id: 'mijin-giri',
    term: 'みじん切り',
    aliases: ['微塵切り'],
    summary: '米つぶくらいに細かく刻む',
    description: [
      '野菜を米つぶくらいの細かさに刻む切り方です。',
      'たまねぎやにんじんを細かくして、ソースや炒め物に使います。',
    ],
    figure: {
      shapes: scene([
        { tag: 'circle', cx: 30, cy: 40, r: 15, fill: ONION, stroke: '#d8c79a', 'stroke-width': 1.5 },
        ...[
          [20, 28], [28, 26], [36, 29], [44, 34],
          [24, 36], [32, 34], [40, 39], [48, 42],
          [26, 43], [34, 42], [42, 44],
        ].map(([x, y]) => ({ tag: 'rect', x, y, width: 4, height: 4, rx: 1, fill: ONION, stroke: '#d8c79a', 'stroke-width': 0.8 })),
      ]),
    },
  },
  {
    id: 'ichou-giri',
    term: 'いちょう切り',
    aliases: ['銀杏切り'],
    summary: 'いちょうの葉のような形に切る',
    description: [
      '輪切りの半分、いちょうの葉のような形に切ります。',
      'にんじんや大根を煮物や汁物に入れるときによく使います。',
      '厚さは1〜2mm が目安です。',
    ],
    figure: {
      shapes: scene([
        ...[20, 36, 52].map((x) => ({ tag: 'path', d: `M${x} 46 a8 8 0 0 1 16 0 z`, fill: ORANGE })),
        ...[28, 44].map((x) => ({ tag: 'path', d: `M${x} 40 a7 7 0 0 1 14 0 z`, fill: DAIKON, stroke: '#ded5c0', 'stroke-width': 1 })),
      ]),
    },
  },
  {
    id: 'sen-giri',
    term: 'せん切り',
    aliases: ['千切り', '繊切り'],
    summary: '細い線のように細長く切る',
    description: [
      '細い線のように、細長く切る切り方です。',
      'キャベツやにんじんをサラダや炒め物にするときに向きます。',
      '長さは4〜5cm、太さは2mm くらいが目安です。',
    ],
    figure: {
      shapes: scene([
        ...[20, 25, 30, 35, 40, 45, 50, 55].map((x, i) => ({
          tag: 'rect', x, y: 24, width: 2.6, height: 22, rx: 1.3, fill: i % 3 === 0 ? DAIKON : i % 3 === 1 ? ORANGE : GREEN,
        })),
      ]),
    },
  },
  {
    id: 'tanzaku-giri',
    term: '短冊切り',
    aliases: [],
    summary: '細長い長方形に切る',
    description: [
      '短冊（細長い紙）のような長方形に切ります。',
      '大根やにんじんを炒め物や汁物に入れるときによく使います。',
      '長さ4cm、幅1cm くらいが目安です。',
    ],
    figure: {
      shapes: scene([
        ...[20, 32, 44, 56].map((x, i) => ({
          tag: 'rect', x, y: 26, width: 7, height: 19, rx: 1.5, fill: i % 2 ? DAIKON : ORANGE, stroke: i % 2 ? '#ded5c0' : 'none', 'stroke-width': 1,
        })),
      ]),
    },
  },
  {
    id: 'koguchi-giri',
    term: '小口切り',
    aliases: ['こぐち切り'],
    summary: '細い野菜を先から薄く切る',
    description: [
      'ねぎやきゅうりのような細い野菜を、先から薄く切ります。',
      '切った形が小さな丸や輪になります。',
      '薬味や仕上げの飾りに使います。',
    ],
    figure: {
      shapes: scene([
        ...[22, 32, 42, 52].map((x, i) => ({
          tag: 'circle', cx: x, cy: 34 + (i % 2) * 6, r: 4, fill: GREEN, stroke: '#eaf3e2', 'stroke-width': 1.5,
        })),
      ]),
    },
  },
  {
    id: 'wa-giri',
    term: '輪切り',
    aliases: [],
    summary: '野菜を丸い輪の形に切る',
    description: [
      '野菜を、丸い輪の形に切ります。',
      'にんじんや大根、なすの煮物や焼き物によく使います。',
      '包丁を一定の厚さで動かすと、きれいにそろいます。',
    ],
    figure: {
      shapes: scene([
        ...[24, 40, 56].map((x) => ({ tag: 'circle', cx: x, cy: 38, r: 8, fill: ORANGE })),
        ...[24, 40, 56].map((x) => ({ tag: 'circle', cx: x, cy: 38, r: 3.2, fill: '#f7e5d3' })),
      ]),
    },
  },
  {
    id: 'ran-giri',
    term: '乱切り',
    aliases: [],
    summary: '大きさを変えて不ぞろいに切る',
    description: [
      '野菜を少しずつ向きを変えて、不ぞろいな形に切ります。',
      'にんじんや大根の煮物に向き、味がしみやすい形です。',
      '切り口が広くなるので、火の通りがよくなります。',
    ],
    figure: {
      shapes: scene([
        { tag: 'polygon', points: '18,46 24,28 36,34 34,48', fill: ORANGE },
        { tag: 'polygon', points: '38,48 42,30 54,26 58,44', fill: DAIKON, stroke: '#ded5c0', 'stroke-width': 1 },
        { tag: 'polygon', points: '56,48 64,34 72,42 70,50', fill: GREEN },
      ]),
    },
  },
  {
    id: 'usu-giri',
    term: '薄切り',
    aliases: [],
    summary: '薄く平らに切る',
    description: [
      '野菜を薄く平らに切る切り方です。',
      'じゃがいもやたまねぎを、炒め物や煮物にするときに向きます。',
      '1〜2mm の厚さが目安です。',
    ],
    figure: {
      shapes: scene([
        { tag: 'ellipse', cx: 30, cy: 34, rx: 11, ry: 4.5, fill: ONION, stroke: '#d8c79a', 'stroke-width': 1.2, transform: 'rotate(-8 30 34)' },
        { tag: 'ellipse', cx: 46, cy: 30, rx: 11, ry: 4.5, fill: ONION, stroke: '#d8c79a', 'stroke-width': 1.2, transform: 'rotate(-8 46 30)' },
        { tag: 'ellipse', cx: 40, cy: 40, rx: 11, ry: 4.5, fill: ONION, stroke: '#d8c79a', 'stroke-width': 1.2, transform: 'rotate(-8 40 40)' },
      ]),
    },
  },
  {
    id: 'sainome-giri',
    term: 'さいの目切り',
    aliases: ['賽の目切り', 'さいころ切り'],
    summary: '1cm くらいの小さな四角に切る',
    description: [
      '1cm くらいの小さな四角（さいころ）に切ります。',
      'にんじんやじゃがいもを、スープや炒め物に入れるときに向きます。',
      '角切りより小さめの形です。',
    ],
    figure: {
      shapes: scene([
        cube(22, 40, 7, ORANGE), cube(32, 38, 7, DAIKON), cube(42, 41, 7, ORANGE), cube(52, 37, 7, GREEN),
      ]),
    },
  },
  {
    id: 'hyoushi-gi-giri',
    term: '拍子木切り',
    aliases: ['拍子切り'],
    summary: '拍子木のような太い棒に切る',
    description: [
      '拍子木（細長い木の棒）のような、太めの棒に切ります。',
      '大根やにんじんを煮物や炒め物にするときに向きます。',
      '長さ4〜5cm、太さ1cm くらいが目安です。',
    ],
    figure: {
      shapes: scene([
        ...[20, 38, 56].map((x, i) => ({
          tag: 'rect', x, y: 22, width: 11, height: 24, rx: 2, fill: i % 2 ? DAIKON : ORANGE, stroke: i % 2 ? '#ded5c0' : 'none', 'stroke-width': 1,
        })),
      ]),
    },
  },
  {
    id: 'irogami-giri',
    term: '色紙切り',
    aliases: [],
    summary: '薄い四角に切る',
    description: [
      '紙を切ったような、薄い四角に切ります。',
      'にんじんや大根を、和え物や汁物の具にするときに向きます。',
      '厚さ2〜3mm、ひと辺3cm くらいが目安です。',
    ],
    figure: {
      shapes: scene([
        ...[20, 34, 48].map((x, i) => ({
          tag: 'rect', x, y: 28 + (i % 2) * 8, width: 12, height: 9, rx: 1, fill: i % 2 ? DAIKON : ORANGE, stroke: i % 2 ? '#ded5c0' : 'none', 'stroke-width': 1,
        })),
      ]),
    },
  },
  {
    id: 'kaku-giri',
    term: '角切り',
    aliases: [],
    summary: '2cm くらいの四角に切る',
    description: [
      '2cm くらいの四角に、そろえて切ります。',
      'じゃがいもやにんじんを、煮物やシチューに入れるときに向きます。',
      'ゴロッとした食べごたえが出ます。',
    ],
    figure: {
      shapes: scene([
        cube(20, 38, 11, ORANGE), cube(38, 40, 11, DAIKON), cube(54, 36, 11, ORANGE),
      ]),
    },
  },
  {
    id: 'hangetsu-giri',
    term: '半月切り',
    aliases: [],
    summary: '輪切りを半分にした形に切る',
    description: [
      '輪切りにしたあと、半分に切った形にします。',
      'にんじんやなすを、汁物や煮物に入れるときによく使います。',
      '皮をむいてから切ると、形がそろいます。',
    ],
    figure: {
      shapes: scene([
        ...[20, 40, 58].map((x) => ({ tag: 'path', d: `M${x} 46 a9 9 0 0 1 18 0 z`, fill: x === 40 ? DAIKON : ORANGE })),
      ]),
    },
  },
  {
    id: 'kushi-giri',
    term: 'くし切り',
    aliases: ['くし形切り', '串切り'],
    summary: 'くしの歯のような三角に切る',
    description: [
      'くしの歯のような、三角の形に切ります。',
      'キャベツやたまねぎ、レモンを切り分けるときによく使います。',
      '半分に切ってから、中心に向かって放射状に切ります。',
    ],
    figure: {
      shapes: scene([
        { tag: 'polygon', points: '20,46 26,26 34,46', fill: GREEN },
        { tag: 'polygon', points: '34,46 42,28 50,46', fill: ONION },
        { tag: 'polygon', points: '50,46 58,26 66,46', fill: GREEN },
      ]),
    },
  },
  {
    id: 'shitaji-aji',
    term: '下味をつける',
    aliases: ['下味を付ける', '下味'],
    summary: '料理の前に肉や魚に味をつける',
    description: [
      '料理する前に、肉や魚に塩・こしょう・酒などをなじませます。',
      '味が入り、においもやわらぎます。',
      '10〜15分おくと、味がなじみます。',
    ],
    figure: {
      shapes: bowl([
        { tag: 'ellipse', cx: 40, cy: 36, rx: 13, ry: 7, fill: '#e8a69a' },
        { tag: 'ellipse', cx: 54, cy: 34, rx: 9, ry: 5, fill: '#e8a69a' },
        { tag: 'circle', cx: 32, cy: 30, r: 1.2, fill: '#ffffff' },
        { tag: 'circle', cx: 44, cy: 28, r: 1.2, fill: '#ffffff' },
        { tag: 'circle', cx: 56, cy: 29, r: 1.2, fill: '#ffffff' },
      ]),
    },
  },
  {
    id: 'abura-toushi',
    term: '油通し',
    aliases: ['油通しする'],
    summary: '高温の油にさっとくぐらせる',
    description: [
      '野菜を高温の油にさっとくぐらせます。',
      '色よく仕上がり、火の通りがそろいます。',
      '中華の炒め物でよく使う下ごしらえです。',
    ],
    figure: {
      shapes: [
        ...pot('#f2cf7a', [
          { tag: 'rect', x: 34, y: 34, width: 9, height: 8, rx: 1.5, fill: ORANGE },
          { tag: 'rect', x: 46, y: 36, width: 9, height: 8, rx: 1.5, fill: GREEN },
          { tag: 'circle', cx: 30, cy: 36, r: 2, fill: '#f7e3b0' },
          { tag: 'circle', cx: 58, cy: 34, r: 2.4, fill: '#f7e3b0' },
          { tag: 'path', d: 'M44 22 q-3 5 0 8 q3 -3 0 -8', fill: 'none', stroke: '#d8b46a', 'stroke-width': 1.5 },
        ]),
      ],
    },
  },
  {
    id: 'yudekobosu',
    term: '茹でこぼす',
    aliases: ['ゆでこぼす', '茹でこぼし'],
    summary: 'ゆでたお湯をすてる',
    description: [
      '一度ゆでて、そのお湯をすてます。',
      '苦味や灰汁（あく）、においを減らせます。',
      'ほうれん草やごぼうの下ごしらえでよく使います。',
    ],
    figure: {
      shapes: [
        ...pot('#cfe4ee', [
          { tag: 'path', d: 'M28 36 q5 -4 10 0 q5 4 10 0 q5 -4 10 0', fill: 'none', stroke: '#ffffff', 'stroke-width': 1.6 },
          { tag: 'rect', x: 40, y: 30, width: 8, height: 6, rx: 1.5, fill: GREEN },
          { tag: 'path', d: 'M36 18 q-4 6 0 10 q4 -4 0 -10', fill: 'none', stroke: '#c3ccd2', 'stroke-width': 1.5 },
          { tag: 'path', d: 'M52 16 q-4 6 0 10 q4 -4 0 -10', fill: 'none', stroke: '#c3ccd2', 'stroke-width': 1.5 },
        ]),
      ],
    },
  },
  {
    id: 'aku-nuki',
    term: 'あく抜き',
    aliases: ['アク抜き', '灰汁抜き'],
    summary: '水や湯でえぐみを抜く',
    description: [
      '野菜を水や湯につけて、えぐみや灰汁を抜きます。',
      'なすやごぼう、れんこんの下ごしらえでよく使います。',
      '水にさらす時間は5〜10分 が目安です。',
    ],
    figure: {
      shapes: bowl([
        { tag: 'ellipse', cx: 38, cy: 34, rx: 12, ry: 6, fill: '#8f7fae' },
        { tag: 'ellipse', cx: 54, cy: 32, rx: 8, ry: 5, fill: '#8f7fae' },
        { tag: 'circle', cx: 30, cy: 28, r: 2, fill: '#cfc4ae' },
        { tag: 'circle', cx: 46, cy: 26, r: 1.6, fill: '#cfc4ae' },
        { tag: 'circle', cx: 58, cy: 27, r: 1.6, fill: '#cfc4ae' },
      ]),
    },
  },
  {
    id: 'mizu-ni-sarasu',
    term: '水にさらす',
    aliases: ['水に晒す'],
    summary: '切った野菜を水につける',
    description: [
      '切った野菜を、しばらく水につけます。',
      '変色を防ぎ、シャキッとした食感になります。',
      'じゃがいもやれんこん、なすでよく使います。',
    ],
    figure: {
      shapes: bowl([
        { tag: 'rect', x: 28, y: 30, width: 9, height: 9, rx: 2, fill: DAIKON, stroke: '#ded5c0', 'stroke-width': 1 },
        { tag: 'rect', x: 40, y: 28, width: 9, height: 9, rx: 2, fill: '#d9c98a', stroke: '#ded5c0', 'stroke-width': 1 },
        { tag: 'rect', x: 52, y: 31, width: 8, height: 8, rx: 2, fill: DAIKON, stroke: '#ded5c0', 'stroke-width': 1 },
        { tag: 'circle', cx: 34, cy: 27, r: 1.4, fill: '#ffffff' },
        { tag: 'circle', cx: 48, cy: 25, r: 1.4, fill: '#ffffff' },
      ]),
    },
  },
];

/** 用語ID から定義を引く */
export function getTermById(id) {
  return COOKING_TERMS.find((term) => term.id === id) || null;
}

/** 用語名（別名を含む）から定義を引く */
export function findTerm(word) {
  if (typeof word !== 'string') return null;
  return COOKING_TERMS.find((term) => term.term === word || (term.aliases || []).includes(word)) || null;
}

// 本文のうち、リンクにしてはいけない範囲（HTMLのタグ・URL・すでにリンクの書式）
const PROTECTED_PATTERNS = [
  /<[^>]*>/g,
  /https?:\/\/[^\s<>"'）)]+/g,
  /\[[^\]]*\]\([^)]*\)/g,
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

let cachedIndex = null;

function termIndex() {
  if (cachedIndex) return cachedIndex;
  const aliasToId = new Map();
  const words = [];
  for (const definition of COOKING_TERMS) {
    for (const word of [definition.term, ...(definition.aliases || [])]) {
      if (!word || aliasToId.has(word)) continue;
      aliasToId.set(word, definition.id);
      words.push(word);
    }
  }
  // 長い言葉を先に探す（「角切り」より「さいの目切り」を優先するなど）
  words.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  cachedIndex = {
    aliasToId,
    pattern: new RegExp(words.map(escapeRegExp).join('|'), 'g'),
  };
  return cachedIndex;
}

function protectedRanges(text) {
  const ranges = [];
  for (const pattern of PROTECTED_PATTERNS) {
    const regex = new RegExp(pattern.source, 'g');
    let match;
    while ((match = regex.exec(text))) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }
  return ranges;
}

function overlaps(ranges, start, end) {
  return ranges.some(([from, to]) => start < to && from < end);
}

/**
 * 本文を「ふつうの文字」と「用語」に分ける。
 * 戻り値: [{ type: 'text', text }] または [{ type: 'term', text, termId, term }]
 */
export function segmentText(text) {
  if (typeof text !== 'string' || text === '') return [];
  const ranges = protectedRanges(text);
  const { aliasToId, pattern } = termIndex();
  const regex = new RegExp(pattern.source, 'g');
  const segments = [];
  let lastIndex = 0;
  let match;
  while ((match = regex.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(ranges, start, end)) continue;
    if (start > lastIndex) segments.push({ type: 'text', text: text.slice(lastIndex, start) });
    segments.push({ type: 'term', text: match[0], termId: aliasToId.get(match[0]), term: match[0] });
    lastIndex = end;
  }
  if (lastIndex < text.length) segments.push({ type: 'text', text: text.slice(lastIndex) });
  return segments;
}

/** 本文にある用語のIDを重複なしで返す（テスト・確認用） */
export function findTermIds(text) {
  return [...new Set(segmentText(text).filter((s) => s.type === 'term').map((s) => s.termId))];
}
