// 1日だけ ChatGPT で修正ダイアログの、日ごとの状態管理（DOM なし）

/** 献立と日から状態保存用のキーを作る。日付があれば日付、なければ位置とラベルを使う */
export function dayFixKey(menu, day, index) {
  const date = day && typeof day.date === 'string' ? day.date.trim() : '';
  const dayKey = date || `index:${index}:${(day && day.dayLabel) || ''}`;
  const menuKey = menu && menu.id != null && menu.id !== '' ? String(menu.id) : '';
  return `${menuKey}:${dayKey}`;
}

/** その日の保存済み状態を返す。初回だけ空の状態を作り、開き直しでは中身を残す */
export function getDayFixState(states, key, { menu, day, index }) {
  let state = states.get(key);
  if (!state) {
    state = {
      key,
      menu,
      day,
      index,
      extra: '',
      prompt: '',
      promptExtra: null,
      reply: '',
      busy: false,
      refs: null,
    };
    states.set(key, state);
    return state;
  }
  state.menu = menu;
  state.day = day;
  state.index = index;
  state.refs = null;
  return state;
}
