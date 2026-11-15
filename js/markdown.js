// Formatação estilo Discord (markdown simplificado).
// Todo o texto é escapado antes; só as marcações conhecidas viram HTML.
//
//   **negrito**  *itálico*  _itálico_  __sublinhado__  ~~riscado~~
//   ||spoiler||  `código`  ```bloco de código```  > citação
//   links http(s) clicáveis, menções <@id> e @everyone
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderMarkdown(text, { mention = () => '' } = {}) {
  const slots = [];
  const hold = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = String(text ?? '');

  // trechos que não podem ser formatados: código, menções e links
  s = s.replace(/```(?:[\w+-]{1,20}\n)?([\s\S]*?)```/g, (_, code) =>
    hold(`<pre class="md-code"><code>${esc(code.replace(/^\n+|\n+$/g, ''))}</code></pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code class="md-inline">${esc(code)}</code>`));
  s = s.replace(/<@([0-9a-f-]{36})>/g, (_, id) => hold(mention(id)));
  s = s.replace(/@everyone\b/g, () => hold('<span class="mention">@everyone</span>'));
  s = s.replace(/https?:\/\/[^\s<>"']+/g, (url) => {
    const trail = url.match(/[.,!?;:)\]]+$/)?.[0] || '';
    if (trail) url = url.slice(0, -trail.length);
    return hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`) + trail;
  });

  s = esc(s)
    .replace(/\|\|(.+?)\|\|/g, '<span class="spoiler">$1</span>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<u>$1</u>')
    .replace(/~~(.+?)~~/g, '<s>$1</s>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');

  // citações: linhas seguidas começando com "> "
  const out = [];
  let quote = null;
  for (const line of s.split('\n')) {
    const q = line.match(/^&gt; ?(.*)$/);
    if (q) { (quote ||= []).push(q[1]); continue; }
    if (quote) { out.push({ quote }); quote = null; }
    out.push(line);
  }
  if (quote) out.push({ quote });
  s = out.map((x, i) => {
    if (typeof x !== 'string') return `<blockquote>${x.quote.join('\n')}</blockquote>`;
    return x + (i < out.length - 1 && typeof out[i + 1] === 'string' ? '\n' : '');
  }).join('');

  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[i]);
}

// Mensagem só com emojis (até 27) aparece em tamanho grande
export function isEmojiOnly(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 60) return false;
  if (!/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|‍|️|\s)+$/u.test(t)) return false;
  return [...t.matchAll(/\p{Extended_Pictographic}|\p{Regional_Indicator}{2}/gu)].length <= 27;
}
