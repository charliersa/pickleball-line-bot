// 進擊 Bingo：純娛樂的群組小遊戲
// - 每人每月一張 3x3 趣味任務卡，正中間是 FREE 格；其他 8 格從任務庫隨機抽（每人不同）
// - 群組輸入「賓果」看自己的卡、按格子回報完成（誠實制，再按一次取消）
// - 輸入「賓果榜」看本月排行、「賓果規則」看玩法；只在群組／多人聊天室回，不主動推播
// 資料存在 Firebase bingo/{YYYY-MM}/{LINE ID}：{ name, cells: [9 個任務代號], done: { 格子編號: 時間 }, createdAt }

export const BINGO_WORDS = { card: ['賓果', 'bingo', 'Bingo', 'BINGO'], rank: ['賓果榜', '賓果排行'], rules: ['賓果規則', '賓果玩法'] };

// 任務庫：short 放在格子上（短），text 是完成時公布的完整說法
export const TASKS = {
  net: { short: '擦網球還得分', text: '打出一顆擦網球，結果還得分' },
  rally15: { short: '來回超過15拍', text: '一球來回超過 15 拍' },
  offhand: { short: '非慣用手過網', text: '用非慣用手把球打過網' },
  hitmate: { short: '球打到隊友', text: '球打到自己的隊友' },
  ten: { short: '比分打到10:10', text: '比分打到 10:10' },
  liner: { short: '一局兩顆壓線球', text: '一局裡出現兩次以上壓線好球' },
  samepair: { short: '同搭檔連打兩局', text: '跟同一位搭檔連打兩局' },
  hi5: { short: '跟搭檔擊掌3次', text: '跟搭檔擊掌慶祝 3 次' },
  nice: { short: '幫對手喊Nice', text: '對手打出好球時大喊 Nice' },
  tap: { short: '賽後擊拍致意', text: '打完一局跟對手擊拍致意' },
  chat: { short: '跟新球友聊天', text: '跟一位沒說過話的球友聊天' },
  teach: { short: '教別人小技巧', text: '教別人一個剛學會的小技巧' },
  photo: { short: '群組貼搞笑照', text: '在群組貼一張打球的搞笑照片' },
  video: { short: '幫大家拍影片', text: '幫大家拍一段打球影片貼到群組' },
  group: { short: '打完球大合照', text: '打完球跟大家合照' },
  fact: { short: '分享匹克冷知識', text: '在群組分享一個匹克球冷知識' },
  color: { short: '穿亮色撞色衣', text: '穿亮色或撞色球衣來打球' },
  hat: { short: '戴特色帽子', text: '戴一頂有特色的帽子或頭帶' },
  snack: { short: '帶點心分享', text: '帶小點心跟球友分享' },
  joke: { short: '講一個冷笑話', text: '打球時講一個冷笑話' },
};
const FREE = 'free';
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
const TITLES = [
  { lines: 1, icon: '🎯', name: '連線達人' },
  { lines: 2, icon: '🔥', name: '雙線殺手' },
];
const FULL_TITLE = { icon: '👑', name: '賓果王' };
const FAST_TITLE = { icon: '🏆', name: '本月最速' };

const C = { bg: '#0b1a3a', panel: '#13254d', gold: '#FFC83D', text: '#EEF2FF', muted: '#AAB6D3', done: '#1DB446', cell: '#24396b', free: '#FF9A1F' };

export const monthKey = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 7); // 台灣時間 YYYY-MM
const monthLabel = (m) => `${Number(m.slice(5))} 月`;

// 依 LINE ID + 月份決定的洗牌（同一人同一月抽到的卡固定）
function seededShuffle(list, seedText) {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rand = () => { h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0; h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0; return ((h ^= h >>> 16) >>> 0) / 4294967296; };
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export function newCells(uid, month) {
  const picks = seededShuffle(Object.keys(TASKS), `${uid}|${month}`).slice(0, 8);
  return [...picks.slice(0, 4), FREE, ...picks.slice(4)];
}

// 完成狀態（FREE 格永遠算完成）
const isDone = (card, i) => card.cells[i] === FREE || !!card.done?.[i];
export const doneCount = (card) => card.cells.filter((_, i) => isDone(card, i)).length;
export const lineCount = (card) => LINES.filter((l) => l.every((i) => isDone(card, i))).length;
const isFull = (card) => doneCount(card) === 9;

export function titleOf(card) {
  if (isFull(card)) return FULL_TITLE;
  const n = lineCount(card);
  return [...TITLES].reverse().find((t) => n >= t.lines) || null;
}

function cleanCard(raw) {
  if (!raw || !Array.isArray(raw.cells) || raw.cells.length !== 9) return null;
  if (!raw.cells.every((c) => c === FREE || TASKS[c])) return null;
  return { name: String(raw.name || '球友').slice(0, 50), cells: raw.cells, done: raw.done || {}, createdAt: raw.createdAt || 0 };
}

// ---------- 卡片 ----------
function cellBox(card, i, uid, month) {
  const id = card.cells[i];
  const done = isDone(card, i);
  const free = id === FREE;
  return {
    type: 'box', layout: 'vertical', flex: 1, height: '72px', cornerRadius: '8px', paddingAll: '4px', justifyContent: 'center',
    backgroundColor: free ? C.free : done ? C.done : C.cell,
    contents: [{ type: 'text', text: free ? '⭐ FREE' : `${done ? '✅ ' : ''}${TASKS[id].short}`, size: 'xs', color: '#ffffff', wrap: true, align: 'center', weight: done ? 'bold' : 'regular' }],
    ...(free ? {} : { action: { type: 'postback', label: TASKS[id].short.slice(0, 20), data: `a=bingo&m=${month}&i=${i}&u=${uid}` } }),
  };
}

export function bingoCardFlex(card, uid, month) {
  const t = titleOf(card);
  const rows = [0, 1, 2].map((r) => ({ type: 'box', layout: 'horizontal', spacing: 'sm', contents: [0, 1, 2].map((c) => cellBox(card, r * 3 + c, uid, month)) }));
  return {
    type: 'flex',
    altText: `🎱 ${card.name} 的 ${monthLabel(month)}賓果卡：完成 ${doneCount(card)}/9、${lineCount(card)} 條線`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm', backgroundColor: C.bg, paddingAll: '16px',
        contents: [
          { type: 'text', text: `🎱 進擊 Bingo｜${monthLabel(month)}`, size: 'xs', color: C.gold, weight: 'bold' },
          { type: 'text', text: `${card.name} 的賓果卡`, size: 'lg', color: C.text, weight: 'bold', wrap: true },
          { type: 'text', text: `完成 ${doneCount(card)}/9・${lineCount(card)} 條線${t ? `・${t.icon} ${t.name}` : ''}`, size: 'sm', color: C.muted, wrap: true },
          { type: 'box', layout: 'vertical', spacing: 'sm', margin: 'md', contents: rows },
          { type: 'text', text: '完成就按那一格，按錯再按一次取消。只有卡的主人能按。', size: 'xxs', color: C.muted, wrap: true, margin: 'md' },
        ],
      },
    },
  };
}

// ---------- 排行 ----------
export function rankText(all, month) {
  const list = Object.values(all || {}).map(cleanCard).filter(Boolean)
    .map((c) => ({ c, n: doneCount(c), l: lineCount(c), last: Math.max(0, ...Object.values(c.done).map(Number).filter(Number.isFinite)) }))
    .filter((x) => x.n > 1) // 只有 FREE 格的不列
    .sort((a, b) => b.l - a.l || b.n - a.n || a.last - b.last)
    .slice(0, 10);
  if (!list.length) return `🎱 ${monthLabel(month)}賓果榜\n還沒有人完成任務，打「賓果」拿你的卡開始玩！`;
  const medal = ['🥇', '🥈', '🥉'];
  return [`🎱 ${monthLabel(month)}賓果榜`, ...list.map((x, i) => {
    const t = titleOf(x.c);
    return `${medal[i] || `${i + 1}.`} ${x.c.name}　${x.l} 線・${x.n}/9${t ? ` ${t.icon}` : ''}`;
  })].join('\n');
}

export const RULES_TEXT = [
  '🎱 進擊 Bingo 玩法（純娛樂）',
  '1. 群組輸入「賓果」拿到你這個月的 3x3 趣味任務卡，正中間是 FREE',
  '2. 打球時碰到卡上的事，就按那一格回報完成（誠實制，按錯再按一次取消）',
  '3. 連成一條線 🎯 連線達人、兩條線 🔥 雙線殺手、九格全滿 👑 賓果王，當月第一個全滿 🏆 本月最速',
  '4. 輸入「賓果榜」看本月排行；每月 1 號換新卡、稱號重來',
].join('\n');

// ---------- 指令 ----------
// deps：{ db, reply, displayName, mentionText }（由 webhook 傳進來，避免互相 import）
export async function handleBingoText(event, kind, deps) {
  const { db, reply, displayName, mentionText } = deps;
  const src = event.source || {};
  if (src.type !== 'group' && src.type !== 'room') return; // 一對一聊天不玩
  const month = monthKey();
  try {
    if (kind === 'rules') { await reply(event.replyToken, [{ type: 'text', text: RULES_TEXT }]); return; }
    if (kind === 'rank') { await reply(event.replyToken, [{ type: 'text', text: rankText(await db(`bingo/${month}`), month) }]); return; }
    const uid = src.userId;
    if (!uid) return;
    let card = cleanCard(await db(`bingo/${month}/${uid}`));
    if (!card) {
      card = { name: await displayName(src), cells: newCells(uid, month), done: {}, createdAt: Date.now() };
      await db(`bingo/${month}/${uid}`, { method: 'PUT', body: { name: card.name, cells: card.cells, createdAt: { '.sv': 'timestamp' } } });
    }
    await reply(event.replyToken, [bingoCardFlex(card, uid, month)]);
  } catch (err) {
    console.error('賓果指令失敗', err);
    await reply(event.replyToken, [mentionText(src.userId, '賓果卡讀取失敗，請稍後再試一次')]);
  }
}

export async function handleBingoPostback(event, p, deps) {
  const { db, reply, mentionText } = deps;
  const uid = event.source?.userId;
  const month = p.get('m');
  const i = Number(p.get('i'));
  const owner = p.get('u');
  if (!uid || !/^\d{4}-\d{2}$/.test(month || '') || !(i >= 0 && i <= 8) || i === 4) return;
  try {
    if (owner !== uid) { await reply(event.replyToken, [mentionText(uid, '這張是別人的賓果卡喔，輸入「賓果」拿你自己的卡 🎱')]); return; }
    if (month !== monthKey()) { await reply(event.replyToken, [mentionText(uid, `${monthLabel(month)}的賓果已經結束，輸入「賓果」拿這個月的新卡 🎱`)]); return; }
    const all = (await db(`bingo/${month}`)) || {};
    const card = cleanCard(all[uid]);
    if (!card) return;
    const before = { lines: lineCount(card), full: isFull(card) };
    const turnOn = !card.done[i];
    if (turnOn) card.done[i] = Date.now();
    else delete card.done[i];
    await db(`bingo/${month}/${uid}/done/${i}`, turnOn ? { method: 'PUT', body: { '.sv': 'timestamp' } } : { method: 'DELETE' });
    const task = TASKS[card.cells[i]];
    const msgs = [];
    if (!turnOn) msgs.push(mentionText(uid, `已取消「${task.text}」`));
    else {
      let text = `✅ 完成「${task.text}」`;
      const after = { lines: lineCount(card), full: isFull(card) };
      if (after.full && !before.full) {
        const fullBefore = Object.entries(all).filter(([k]) => k !== uid).map(([, v]) => cleanCard(v)).filter((c) => c && isFull(c)).length;
        text += `\n🎉 九格全滿！恭喜拿到 ${FULL_TITLE.icon} ${FULL_TITLE.name}${fullBefore ? '' : `，還是本月第一位，加封 ${FAST_TITLE.icon} ${FAST_TITLE.name}`}！`;
      } else if (after.lines > before.lines) {
        const t = titleOf(card);
        text += `\n🎉 連成第 ${after.lines} 條線！${t ? `恭喜拿到 ${t.icon} ${t.name}！` : ''}`;
      }
      msgs.push(mentionText(uid, text));
    }
    msgs.push(bingoCardFlex(card, uid, month));
    await reply(event.replyToken, msgs);
  } catch (err) {
    console.error('賓果回報失敗', err);
    await reply(event.replyToken, [mentionText(uid, '回報失敗，請稍後再試一次')]);
  }
}

export function bingoKind(text) {
  const t = String(text || '').trim();
  return Object.keys(BINGO_WORDS).find((k) => BINGO_WORDS[k].includes(t)) || null;
}
