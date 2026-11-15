// Seletor de emojis (sem dependências). Guarda os usados recentemente.
export const QUICK_REACTIONS = ['👍', '❤️', '😂'];

const CATEGORIES = [
  ['😀', 'Carinhas', '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 🤥 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 👿 💀 ☠️ 💩 🤡 👹 👻 👽 🤖 😺 😹 😻 🙈 🙉 🙊'],
  ['👍', 'Gestos', '👍 👎 👌 🤌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 🤝 🙏 👏 🙌 👐 🤲 💪 ✍️ 💅 🤳 👀 👁️ 🧠 🫶 🫡 🤷 🤦 🙋 🙆 🙅 💁 🧍 🏃 💃 🕺'],
  ['❤️', 'Símbolos', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💯 💢 💥 💫 💦 💨 💬 💭 💤 ✅ ❌ ⚠️ ❓ ❗ ⭕ 🚫 🔞 ♻️ ➕ ➖ ✔️ 🆗 🆕 🆒 🔴 🟢 🔵 🟡'],
  ['🎉', 'Coisas', '🎉 🎊 🎁 🎈 🔥 ✨ ⭐ 🌟 ⚡ 🌈 ☀️ 🌙 ❄️ 🍕 🍔 🍟 🌭 🍿 🍩 🍪 🎂 🍺 🍻 🥂 🍷 ☕ 🧃 ⚽ 🏀 🎮 🕹️ 🎲 🎯 🏆 🥇 🎵 🎶 🎤 🎧 📱 💻 🖥️ ⌨️ 🖱️ 📷 💡 💰 💸 📌 📎 🔒 🔑 🚀 🚗 ✈️ 🏠 ⏰ 📅'],
  ['🐶', 'Bichos', '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🐺 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🦖 🐙 🦀 🐠 🐬 🐳 🦈 🐊 🌵 🌴 🌸 🌹 🍀 🍁'],
];

const RECENT_KEY = 'resenha:emoji-recent';
function readRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; }
}
function pushRecent(e) {
  const list = [e, ...readRecent().filter((x) => x !== e)].slice(0, 24);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* sem armazenamento */ }
}

export function buildEmojiPicker(onPick) {
  const recent = readRecent();
  const cats = recent.length ? [['🕘', 'Recentes', recent.join(' ')], ...CATEGORIES] : CATEGORIES;
  const el = document.createElement('div');
  el.className = 'emoji-picker';
  el.innerHTML = `
    <div class="emoji-tabs">${cats.map(([ic, name], i) =>
      `<button type="button" data-cat="${i}" title="${name}">${ic}</button>`).join('')}</div>
    <div class="emoji-scroll">${cats.map(([, name, list], i) => `
      <h4 data-sec="${i}">${name}</h4>
      <div class="emoji-grid">${list.split(' ').map((e) => `<button type="button" data-e="${e}">${e}</button>`).join('')}</div>`).join('')}
    </div>`;
  el.addEventListener('click', (ev) => {
    const tab = ev.target.closest('[data-cat]');
    if (tab) {
      el.querySelector(`[data-sec="${tab.dataset.cat}"]`).scrollIntoView({ block: 'start' });
      return;
    }
    const b = ev.target.closest('[data-e]');
    if (!b) return;
    pushRecent(b.dataset.e);
    onPick(b.dataset.e);
  });
  return el;
}
