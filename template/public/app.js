// The owner's web screen. Plain JS, no build step. All text goes through textContent.
const $ = (selector, root = document) => root.querySelector(selector);

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
    body: options.body && JSON.stringify(options.body),
  });
  if (response.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.hash)}`;
    return new Promise(() => {}); // the page is leaving; stop here quietly
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? '요청이 실패했습니다.');
  return data;
}

function toast(text, kind = 'info') {
  const item = document.createElement('div');
  item.className = `hk-toast hk-toast--${kind}`;
  item.setAttribute('role', 'status');
  item.textContent = text;
  $('[data-toasts]').append(item);
  setTimeout(() => item.remove(), 4000);
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child != null));
  return node;
}

function row({ title, meta, actions = [] }) {
  return el(
    'li',
    { className: 'hk-list__item' },
    el(
      'div',
      { className: 'hk-list__main' },
      el('div', { className: 'hk-list__title', textContent: title }),
      meta && el('div', { className: 'hk-list__meta', textContent: meta }),
    ),
    ...actions,
  );
}

function button(text, onClick, className = 'hk-btn hk-btn--sm') {
  return el('button', { type: 'button', className, textContent: text, onclick: onClick });
}

function empty(list, text) {
  if (!list.children.length) list.append(el('li', { className: 'hk-list__item hk-text-muted', textContent: text }));
}

const when = (value) => (value ? new Date(typeof value === 'number' ? value * 1000 : value).toLocaleString('ko-KR') : '');
const providerNames = {
  grok: 'Grok Bot',
  paseo: 'Paseo Hub',
  bearer: 'Bearer 웹훅',
  discord: 'Discord',
  'mcp-events': 'MCP events (OpenAI dots)',
};

let me = {};

async function loadNotes() {
  const list = $('[data-list="notes"]');
  list.replaceChildren(
    ...(await api('/notes')).map((note) =>
      row({
        title: note.title,
        meta: [note.body, when(note.createdAt)].filter(Boolean).join(' · '),
        actions: [
          button(
            '삭제',
            async () => {
              await api(`/notes/${note.id}`, { method: 'DELETE' });
              loadNotes();
            },
            'hk-btn hk-btn--sm hk-btn--danger-subtle',
          ),
        ],
      }),
    ),
  );
  empty(list, '아직 메모가 없습니다.');
}

async function loadConnections() {
  const data = await api('/connections');
  $('[data-mcp-url]').textContent = data.mcpUrl;

  const keys = $('[data-list="keys"]');
  keys.replaceChildren(
    ...data.keys.map((key) =>
      row({
        title: key.name,
        meta: `만든 때 ${when(key.createdAt)}${key.lastUsedAt ? ` · 마지막 사용 ${when(key.lastUsedAt)}` : ''}`,
        actions: [
          button(
            '삭제',
            async () => {
              await api(`/keys/${key.id}`, { method: 'DELETE' });
              loadConnections();
            },
            'hk-btn hk-btn--sm hk-btn--danger-subtle',
          ),
        ],
      }),
    ),
  );
  empty(keys, '만든 키가 없습니다.');

  const grants = $('[data-list="grants"]');
  grants.replaceChildren(
    ...data.grants.map((grant) =>
      row({
        title: grant.clientName ?? grant.redirectLabel,
        meta: `${grant.redirectLabel} · 권한 ${grant.scopes.join(', ')} · ${when(grant.createdAt)}`,
        actions: [
          button(
            '연결 끊기',
            async () => {
              await api(`/grants/${grant.id}`, { method: 'DELETE' });
              loadConnections();
            },
            'hk-btn hk-btn--sm hk-btn--danger-subtle',
          ),
        ],
      }),
    ),
  );
  empty(grants, '승인한 앱이 없습니다.');

  const targets = $('[data-list="targets"]');
  targets.replaceChildren(
    ...data.targets.map((target) =>
      row({
        title: `${target.label ?? providerNames[target.provider] ?? target.provider}${target.events ? ` · ${target.events.join(', ')}` : ''}`,
        meta: `${target.url} · ${target.testedAt ? `테스트 통과 ${when(target.testedAt)}` : '테스트 전 (알림을 받지 않음)'}`,
        actions:
          target.kind !== 'manual'
            ? []
            : [
                button('테스트', () => test(target.provider)),
                button(
                  '삭제',
                  async () => {
                    await api(`/webhooks/${target.provider}`, { method: 'DELETE' });
                    loadConnections();
                  },
                  'hk-btn hk-btn--sm hk-btn--danger-subtle',
                ),
              ],
      }),
    ),
  );
  empty(targets, '알림 받는 곳이 없습니다.');

  const failures = $('[data-list="failures"]');
  failures.replaceChildren(
    ...data.failures.map((failure) =>
      row({
        title: `보내지 못한 알림: ${failure.type}`,
        meta: `${providerNames[failure.provider] ?? failure.provider ?? '삭제된 대상'} · 응답 ${failure.status ?? '없음'} · ${failure.attempts}번 시도 · ${when(failure.failedAt)}`,
        actions: [
          button('다시 보내기', async () => {
            await api(`/failures/${failure.failureId}/retry`, { method: 'POST' });
            loadConnections();
          }),
        ],
      }),
    ),
  );
}

async function test(provider, replacementId) {
  const result = await api(`/webhooks/${provider}/test`, { method: 'POST', body: replacementId ? { replacementId } : {} });
  toast(
    result.testedAt && result.status >= 200 && result.status < 300
      ? '테스트가 성공했습니다. 이제 알림을 보냅니다.'
      : `테스트 실패 (응답 ${result.status || '없음'})`,
    result.status >= 200 && result.status < 300 ? 'success' : 'danger',
  );
  loadConnections();
}

function show(view) {
  for (const section of document.querySelectorAll('[data-view]')) section.hidden = section.dataset.view !== view;
  for (const link of document.querySelectorAll('[data-view-link]')) link.toggleAttribute('aria-current', link.dataset.viewLink === view);
  for (const link of document.querySelectorAll('[data-view-link][aria-current]')) link.setAttribute('aria-current', 'page');
  $('[data-title]').textContent = view === 'connections' ? '에이전트 연결' : '메모';
  (view === 'connections' ? loadConnections() : loadNotes()).catch((error) => toast(error.message, 'danger'));
}

$('[data-form="note"]').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await api('/notes', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
    form.reset();
    loadNotes();
  } catch (error) {
    toast(error.message, 'danger');
  }
});

$('[data-form="key"]').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const key = await api('/keys', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
  form.reset();
  $('[data-key-value]').textContent = key.key;
  $('[data-key-usage]').textContent = [
    `# Codex CLI`,
    `export MCP_KEY=${key.key}`,
    `codex mcp add my-service --url ${me.mcpUrl} --bearer-token-env-var MCP_KEY`,
    ``,
    `# Claude Code`,
    `claude mcp add --transport http my-service ${me.mcpUrl} --header "Authorization: Bearer ${key.key}"`,
  ].join('\n');
  $('[data-new-key]').hidden = false;
  loadConnections();
});

const providerSelect = $('#wh-provider');
const syncSecretField = () => {
  $('[data-secret-field]').hidden = providerSelect.value === 'grok' || providerSelect.value === 'discord';
};
providerSelect.addEventListener('change', syncSecretField);
syncSecretField();

let grokReplacement;
$('[data-form="webhook"]').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = Object.fromEntries(new FormData(event.currentTarget));
  try {
    if (input.provider === 'grok') {
      const result = await api('/webhooks/grok', { method: 'POST', body: { url: input.url } });
      grokReplacement = result.replacementId;
      $('[data-grok-secret]').textContent = result.senderSecret;
      $('[data-grok-result]').hidden = false;
    } else {
      await api(`/webhooks/${input.provider}`, { method: 'POST', body: input });
      await test(input.provider);
    }
    loadConnections();
  } catch (error) {
    toast(error.message, 'danger');
  }
});
$('[data-grok-test]').addEventListener('click', () => test('grok', grokReplacement).then(() => ($('[data-grok-result]').hidden = true)));

$('[data-copy="mcp-url"]').addEventListener('click', async () => {
  await navigator.clipboard.writeText(me.mcpUrl);
  toast('복사했습니다.', 'success');
});

addEventListener('hashchange', () => show(location.hash.slice(1) || 'notes'));

me = await api('/me');
document.title = me.serviceName;
for (const node of document.querySelectorAll('[data-service-name]')) node.textContent = me.serviceName;
show(location.hash.slice(1) || 'notes');
