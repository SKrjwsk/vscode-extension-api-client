(function () {
  const vscode = acquireVsCodeApi();
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
  const PREVIEW_DELAY_MS = 150;
  const MAX_HIGHLIGHT_CHARS = 200000;
  const MAX_ENVIRONMENT_BUTTONS = 3;
  const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  const SEND_SHORTCUT = navigator.userAgent.includes('Mac') ? '⌘ Enter' : 'Ctrl+Enter';
  const VALUE_PLACEHOLDER_MARKER = '{{...}} inside a variable value';

  const state = {
    environment: { active: null, names: [], production: false },
    request: null,
    breadcrumb: '',
    title: '',
    variables: { segments: [], missing: [] },
    requestTab: 'params',
    responseTab: 'body',
    response: null,
    error: null,
    sending: false,
  };
  const root = document.getElementById('root');
  let urlInput;
  let previewTimer;

  window.addEventListener('message', (event) => {
    const message = event.data;
    switch (message.type) {
      case 'load':
        Object.assign(state, { request: message.request, breadcrumb: message.breadcrumb, title: message.title });
        render();
        break;
      case 'reload':
        Object.assign(state, { request: message.request, title: message.title });
        render();
        break;
      case 'environment':
        state.environment = { active: message.active, names: message.names, production: message.production };
        renderEnvironment();
        requestPreview();
        break;
      case 'preview':
        applyPreview(message);
        break;
      case 'response':
        finishSending({ response: message.response, error: null });
        break;
      case 'failed':
        finishSending({ response: null, error: { message: message.message, kind: message.kind, missing: message.missing ?? [], problems: message.problems ?? [] } });
        break;
      case 'cancelled':
        finishSending({});
        break;
      case 'fatal':
        root.textContent = message.message;
        break;
    }
  });

  document.addEventListener('keydown', (event) => {
    if (!state.request) {
      return;
    }
    if (isEnterKey(event) && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      sendIfIdle();
    } else if (event.key === 'Escape' && state.sending) {
      cancel();
    }
  });

  vscode.postMessage({ type: 'ready' });

  /** Creates an element; text goes through textContent, so file and response data is never parsed as HTML. */
  function el(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    children.forEach((child) => node.append(child));
    return node;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
  }

  function finishSending(changes) {
    Object.assign(state, changes, { sending: false });
    renderResponse();
    updateSendButton();
  }

  /** Every change is reported to the host, which writes the request file shortly after the last one. */
  function edited() {
    vscode.postMessage({ type: 'edit', request: state.request });
    updateTabCounts();
    requestPreview();
  }

  function requestPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => vscode.postMessage({ type: 'preview', request: state.request }), PREVIEW_DELAY_MS);
  }

  /**
   * Variable states from the host. A "not sent: undefined variables" result goes away once the
   * variables are defined (environment switched, env file edited), so it never shows a stale list.
   */
  function applyPreview(message) {
    state.variables = { segments: message.segments ?? [], missing: message.missing ?? [] };
    if (state.error?.kind === 'missing') {
      state.error = state.variables.missing.length > 0 ? { ...state.error, missing: state.variables.missing } : null;
    }
    renderPreview();
    if (!state.response && !state.sending) {
      renderResponse();
    }
  }

  function send() {
    Object.assign(state, { sending: true, response: null, error: null });
    updateSendButton();
    renderResponse();
    vscode.postMessage({ type: 'send', request: state.request });
  }

  function sendIfIdle() {
    if (!state.sending) {
      send();
    }
  }

  function cancel() {
    vscode.postMessage({ type: 'cancel' });
  }

  function runAction(action) {
    vscode.postMessage({ type: 'action', action });
  }

  function setEnvironment(name) {
    vscode.postMessage({ type: 'setEnvironment', name });
  }

  function isEnterKey(event) {
    return (event.code === 'Enter' || event.code === 'NumpadEnter') && !event.isComposing;
  }

  function render() {
    const { request } = state;

    const method = el('select', { className: 'method', title: 'HTTP method' }, METHODS.map((name) => el('option', { value: name, textContent: name, selected: name === request.method })));
    const colorMethod = () => { method.dataset.method = method.value; };
    colorMethod();
    method.addEventListener('change', () => { request.method = method.value; colorMethod(); edited(); });

    urlInput = el('input', { type: 'text', value: request.url, placeholder: 'https://example.com/api/{{path}}', spellcheck: false, title: `URL; Enter sends` });
    urlInput.addEventListener('input', () => {
      request.url = urlInput.value;
      edited();
      if (state.requestTab === 'params') {
        renderRequestPanes();
      }
    });
    urlInput.addEventListener('keydown', (event) => {
      if (isEnterKey(event) && !event.metaKey && !event.ctrlKey) {
        sendIfIdle();
      }
    });

    const sendButton = el('button', { id: 'send', className: 'send' });
    sendButton.addEventListener('click', () => (state.sending ? cancel() : send()));

    root.replaceChildren(
      el('div', { className: 'header' }, [
        el('div', { className: 'breadcrumb' }, [
          el('span', { className: 'muted', textContent: state.breadcrumb }),
          el('span', { className: 'muted', textContent: '›' }),
          el('span', { className: 'title', textContent: state.title }),
        ]),
        el('div', { id: 'environment', className: 'environment' }),
      ]),
      el('div', { className: 'urlbar' }, [el('div', { className: 'urlbox' }, [method, urlInput]), sendButton]),
      el('div', { id: 'preview', className: 'preview' }),
      renderTabs('request', [{ id: 'params', label: 'Params' }, { id: 'headers', label: 'Headers' }, { id: 'body', label: 'Body' }]),
      el('div', { id: 'request-panes' }),
      el('div', { id: 'response', className: 'response' }),
    );
    renderEnvironment();
    renderPreview();
    updateTabCounts();
    renderRequestPanes();
    renderResponse();
    updateSendButton();
    requestPreview();
  }

  /**
   * Environment switch for the whole API (`.requests` folder); hidden when no environment files exist.
   * "No environment" next to existing environments is highlighted, production gets a warning badge.
   */
  function renderEnvironment() {
    const container = byId('environment');
    if (!container) {
      return;
    }
    const { active, names, production } = state.environment;
    document.body.classList.toggle('production', production);
    if (names.length === 0) {
      container.replaceChildren();
      return;
    }

    const options = ['', ...names].map((name) => el('option', { value: name, textContent: name === '' ? 'No environment' : name, selected: name === (active ?? '') }));
    const select = el('select', { title: environmentTitle(active, production) }, options);
    select.dataset.environment = production ? 'production' : (active ?? '');
    select.classList.toggle('unset', active === null);
    select.addEventListener('change', () => setEnvironment(select.value));

    const children = [el('span', { className: 'muted', textContent: 'Environment' }), select];
    if (production) {
      children.push(el('span', { className: 'badge-production', textContent: 'PRODUCTION', title: 'Requests that can change data ask for confirmation' }));
    }
    container.replaceChildren(...children);
  }

  function environmentTitle(active, production) {
    if (active === null) {
      return 'No environment selected: only env.json and the shared secrets are used. Pick one to use its variables.';
    }
    if (production) {
      return `Production: requests that can change data ask for confirmation before sending`;
    }
    return `Variables from env.${active}.json and the ${active} secrets file`;
  }

  /**
   * Where the request goes: the URL with public variables filled in, secrets and undefined variables kept
   * as `{{name}}` and marked by state. Shown only when the URL has variables; the host never sends secret values.
   */
  function renderPreview() {
    const container = byId('preview');
    if (!container) {
      return;
    }
    const { segments, missing } = state.variables;
    if (!segments.some((segment) => segment.state)) {
      container.replaceChildren();
      return;
    }

    const parts = [
      el('span', { className: 'muted', textContent: '→' }),
      el('span', { className: 'preview-url' }, segments.map(segmentNode)),
    ];
    if (missing.length > 0) {
      parts.push(el('span', { className: 'preview-status', textContent: plural(missing.length, 'undefined variable') }));
    }
    container.replaceChildren(...parts);
  }

  function segmentNode(segment) {
    if (!segment.state) {
      return segment.text;
    }
    return el('span', { className: `var var-${segment.state}`, textContent: segment.text, title: segmentTitle(segment) });
  }

  function segmentTitle(segment) {
    switch (segment.state) {
      case 'public': return `{{${segment.name}}} from ${segment.source}`;
      case 'secret': return `{{${segment.name}}} is a secret from ${segment.source}: filled in only when sending`;
      case 'missing': return `{{${segment.name}}} is not defined in the active environment`;
      default: return 'Not a variable name: use letters, digits, _, . and -';
    }
  }

  function renderTabs(group, items) {
    const bar = el('div', { className: 'tabs', role: 'tablist' });
    items.forEach((item) => {
      const tab = el('button', { className: 'tab', type: 'button' }, [item.label]);
      if (group === 'request') {
        tab.append(el('span', { className: 'tab-count', id: `count-${item.id}` }));
      }
      tab.classList.toggle('active', state[`${group}Tab`] === item.id);
      tab.addEventListener('click', () => {
        state[`${group}Tab`] = item.id;
        bar.querySelectorAll('.tab').forEach((other) => other.classList.toggle('active', other === tab));
        if (group === 'request') {
          renderRequestPanes();
        } else {
          renderResponse();
        }
      });
      bar.append(tab);
    });
    return bar;
  }

  function updateTabCounts() {
    const { request } = state;
    const params = parseParams(splitUrl(request.url).query).length;
    const headers = request.headers.filter((header) => header.enabled && header.name.trim() !== '').length;
    byId('count-params').textContent = params > 0 ? String(params) : '';
    byId('count-headers').textContent = headers > 0 ? String(headers) : '';
    byId('count-body').textContent = request.body.trim() !== '' ? '●' : '';
  }

  function renderRequestPanes() {
    const panes = {
      params: renderParams,
      headers: renderHeaders,
      body: renderBody,
    };
    byId('request-panes').replaceChildren(panes[state.requestTab]());
  }

  function splitUrl(url) {
    const hashAt = url.indexOf('#');
    const fragment = hashAt < 0 ? '' : url.slice(hashAt);
    const withoutFragment = hashAt < 0 ? url : url.slice(0, hashAt);
    const queryAt = withoutFragment.indexOf('?');
    return {
      base: queryAt < 0 ? withoutFragment : withoutFragment.slice(0, queryAt),
      query: queryAt < 0 ? '' : withoutFragment.slice(queryAt + 1),
      fragment,
    };
  }

  function parseParams(query) {
    if (query === '') {
      return [];
    }
    return query.split('&').map((part) => {
      const separator = part.indexOf('=');
      return separator < 0
        ? { name: part, value: '', enabled: true }
        : { name: part.slice(0, separator), value: part.slice(separator + 1), enabled: true };
    });
  }

  /** Characters that would break the query structure are escaped; `{{variables}}` stay readable. */
  function escapeParamPart(text, isName) {
    return text.replace(isName ? /[&#=]/g : /[&#]/g, (character) => encodeURIComponent(character));
  }

  function buildUrl(base, params, fragment) {
    const used = params.filter((param) => param.name !== '' || param.value !== '');
    const query = used.map((param) => `${escapeParamPart(param.name, true)}=${escapeParamPart(param.value, false)}`).join('&');
    return `${base}${used.length > 0 ? `?${query}` : ''}${fragment}`;
  }

  /** Query parameters are a view of the URL: editing the table rewrites the URL and the other way round. */
  function renderParams() {
    const { request } = state;
    const params = parseParams(splitUrl(request.url).query);

    const table = keyValueTable(params, {
      withEnabled: false,
      itemName: 'parameter',
      emptyText: 'No query parameters. Type a key below or add ?key=value to the URL.',
      onChange: () => {
        const { base, fragment } = splitUrl(request.url);
        request.url = buildUrl(base, params, fragment);
        urlInput.value = request.url;
        edited();
      },
    });
    return el('div', { className: 'pane' }, [el('div', { className: 'section-title', textContent: 'Query parameters' }), table]);
  }

  function renderHeaders() {
    const table = keyValueTable(state.request.headers, {
      withEnabled: true,
      itemName: 'header',
      emptyText: 'No headers. Unchecked headers are kept in the file but not sent.',
      onChange: edited,
    });
    return el('div', { className: 'pane' }, [el('div', { className: 'section-title', textContent: 'Headers' }), table]);
  }

  /**
   * Editable table; the last (draft) row becomes a real row on the first keystroke and a new draft row
   * appears. "Add" focuses the draft row, so adding and typing are the same gesture.
   */
  function keyValueTable(rows, { withEnabled, itemName, emptyText, onChange }) {
    const table = el('div', { className: 'kv' });
    let draftName;
    table.append(el('div', { className: `kv-row kv-head${withEnabled ? ' with-check' : ''}` }, [
      ...(withEnabled ? [el('span')] : []),
      el('span', { textContent: 'Key' }),
      el('span', { textContent: 'Value' }),
      el('span'),
    ]));
    const empty = el('div', { className: 'kv-empty', textContent: emptyText });
    if (rows.length === 0) {
      table.append(empty);
    }
    rows.forEach((row) => table.append(buildRow(row, false)));
    table.append(buildRow({ name: '', value: '', enabled: true }, true));

    const add = el('button', { className: 'link-button', type: 'button', textContent: `+ Add ${itemName}` });
    add.addEventListener('click', () => draftName.focus());
    return el('div', {}, [table, add]);

    function buildRow(row, isDraft) {
      let draft = isDraft;
      const name = el('input', { type: 'text', value: row.name, placeholder: isDraft ? `New ${itemName}` : 'Key', spellcheck: false });
      const value = el('input', { type: 'text', value: row.value, placeholder: 'Value', spellcheck: false });
      const remove = el('button', { className: 'icon-button', type: 'button', textContent: '×', title: `Remove ${itemName}` });
      const cells = [name, value, remove];
      const line = el('div', { className: `kv-row${withEnabled ? ' with-check' : ''}${draft ? ' draft' : ''}` }, cells);
      if (withEnabled) {
        const enabled = el('input', { type: 'checkbox', checked: row.enabled, title: `Send this ${itemName}` });
        enabled.addEventListener('change', () => {
          row.enabled = enabled.checked;
          line.classList.toggle('disabled', !row.enabled);
          onChange();
        });
        line.prepend(enabled);
        line.classList.toggle('disabled', !row.enabled);
      }
      if (isDraft) {
        draftName = name;
      }

      const rowEdited = () => {
        row.name = name.value;
        row.value = value.value;
        if (draft) {
          draft = false;
          rows.push(row);
          line.classList.remove('draft');
          name.placeholder = 'Key';
          empty.remove();
          table.append(buildRow({ name: '', value: '', enabled: true }, true));
        }
        onChange();
      };
      name.addEventListener('input', rowEdited);
      value.addEventListener('input', rowEdited);
      remove.addEventListener('click', () => {
        rows.splice(rows.indexOf(row), 1);
        line.remove();
        if (rows.length === 0) {
          table.children[0].after(empty);
        }
        onChange();
      });
      return line;
    }
  }

  function hasHeader(name) {
    return state.request.headers.some((header) => header.enabled && header.name.trim().toLowerCase() === name);
  }

  /** Body as text; a JSON-looking body without a Content-Type header gets a one-click fix. */
  function renderBody() {
    const body = el('textarea', { value: state.request.body, placeholder: '{ "example": "value" }', spellcheck: false });
    const hint = el('div', { className: 'pane-hint' });
    const updateHint = () => {
      const looksLikeJson = /^\s*[[{]/.test(state.request.body);
      if (!looksLikeJson || hasHeader('content-type')) {
        hint.replaceChildren(el('span', { className: 'muted', textContent: 'Sent as text, also with GET when not empty.' }));
        return;
      }
      const addHeader = el('button', { className: 'link-button', type: 'button', textContent: 'Add Content-Type: application/json' });
      addHeader.addEventListener('click', () => {
        state.request.headers.push({ name: 'Content-Type', value: 'application/json', enabled: true });
        edited();
        updateHint();
      });
      hint.replaceChildren(el('span', { className: 'muted', textContent: 'The body looks like JSON, but there is no Content-Type header.' }), addHeader);
    };
    body.addEventListener('input', () => { state.request.body = body.value; edited(); updateHint(); });
    updateHint();
    return el('div', { className: 'pane' }, [body, hint]);
  }

  function button(label, { kind = 'secondary', title = '', onClick }) {
    const node = el('button', { className: `${kind}-button`, type: 'button', textContent: label, title });
    node.addEventListener('click', onClick);
    return node;
  }

  function saveResponseButton() {
    return button('Save response', { title: 'Save to .requests/.responses with date and time', onClick: () => vscode.postMessage({ type: 'saveResponse' }) });
  }

  function statusKind(status) {
    if (status < 300) {
      return 'ok';
    }
    return status < 400 ? 'redirect' : 'fail';
  }

  function emptyState(text, hint) {
    return el('div', { className: 'empty' }, [el('div', { textContent: text }), el('div', { className: 'empty-hint', textContent: hint })]);
  }

  /**
   * Response area: sending, the response, the reason a send failed, or the initial state. Before a send,
   * undefined variables are shown here already, so the first Send is not a guess.
   */
  function renderResponse() {
    const container = byId('response');
    const { response, error, sending } = state;
    const head = el('div', { className: 'response-head' }, [el('span', { className: 'title', textContent: 'Response' })]);

    if (sending) {
      container.replaceChildren(head, emptyState('Sending…', 'Esc or Cancel stops the request'));
      return;
    }
    if (error) {
      head.append(saveResponseButton());
      container.replaceChildren(head, renderFailure(error));
      return;
    }
    if (!response) {
      const content = state.variables.missing.length > 0
        ? missingCard(state.variables.missing, [], false)
        : emptyState('Send the request to see the response', `Enter in the URL or ${SEND_SHORTCUT} anywhere`);
      container.replaceChildren(head, content);
      return;
    }

    head.append(
      el('span', { className: `code ${statusKind(response.status)}`, textContent: `${response.status} ${response.statusText}` }),
      el('span', { className: 'muted', textContent: `${response.durationMs} ms` }),
      el('span', { className: 'muted', textContent: formatSize(response.sizeBytes) }),
      ...(response.truncated ? [el('span', { className: 'error-text', textContent: 'truncated or undecodable' })] : []),
      saveResponseButton(),
    );

    const content = state.responseTab === 'body' ? renderBodyText(response) : el('pre', { textContent: rawHeadersText(response) });
    container.replaceChildren(head, renderTabs('response', [{ id: 'body', label: 'Body' }, { id: 'headers', label: 'Headers' }]), el('div', { className: 'pane' }, [content]));
  }

  function renderFailure(error) {
    if (error.kind === 'missing' && error.missing.length > 0) {
      return missingCard(error.missing, error.problems, true);
    }
    if (error.kind === 'policy') {
      return notice('error', 'Not sent: secret bound for a host that is not allowed', [
        el('div', { className: 'notice-message', textContent: error.message }),
        actions([button('Edit secrets', { kind: 'primary', title: 'Open the secrets file of the active environment', onClick: () => runAction('editSecrets') })]),
      ]);
    }
    return notice('error', 'Request failed', [el('div', { className: 'notice-message', textContent: error.message })]);
  }

  function notice(kind, title, children) {
    return el('div', { className: `notice ${kind}` }, [el('div', { className: 'notice-title', textContent: title }), ...children]);
  }

  function actions(buttons) {
    return el('div', { className: 'notice-actions' }, buttons);
  }

  /** What is undefined, where it exists, where to define it, and buttons that get there. */
  function missingCard(missing, problems, attempted) {
    const { active } = state.environment;
    const title = attempted ? 'Not sent: undefined variables' : 'Undefined variables';
    const intro = attempted
      ? 'Nothing was sent to the server. Define these variables or switch the environment:'
      : 'This request cannot be sent until these variables are defined:';

    const items = missing.map((item) => el('li', {}, [el('code', { textContent: item.name }), ' ', el('span', { className: 'muted', textContent: missingHint(item) })]));
    const publicFiles = active ? `env.json (all environments) or env.${active}.json` : 'env.json';
    const secretFile = active ? `the ${active} secrets file (.env.${active})` : 'the shared secrets file (.env)';

    return notice('warning', title, [
      el('div', { textContent: intro }),
      el('ul', {}, items),
      el('div', { className: 'muted', textContent: `Public values go to ${publicFiles}; secrets to ${secretFile}, next to the requests.` }),
      ...problems.map((problem) => el('div', { className: 'error-text', textContent: problem })),
      actions(missingActions(missing)),
    ]);
  }

  function missingHint(item) {
    if (item.name === VALUE_PLACEHOLDER_MARKER) {
      return 'a variable value contains {{...}}; nested variables are not supported';
    }
    if (!item.valid) {
      return 'not a variable name ({{$dynamic}} placeholders are not supported)';
    }
    if (item.environments.length === 0) {
      return 'not defined in any environment';
    }
    const where = item.environments.map((environment) => `${environment.name}${environment.secret ? ' (secret)' : ''}`).join(', ');
    return `defined in: ${where}`;
  }

  /** Environments that define every undefined variable come first as "Use <name>"; production is styled as a warning. */
  function missingActions(missing) {
    const { active, names } = state.environment;
    const named = missing.filter((item) => item.valid);
    const candidates = named.length === 0 ? [] : named[0].environments
      .filter((environment) => environment.name !== active)
      .filter((environment) => named.every((item) => item.environments.some((other) => other.name === environment.name)))
      .slice(0, MAX_ENVIRONMENT_BUTTONS);

    const buttons = candidates.map((environment, index) => button(`Use ${environment.name}${environment.production ? ' (production)' : ''}`, {
      kind: environment.production ? 'warning' : (index === 0 ? 'primary' : 'secondary'),
      title: `Switch this API to the ${environment.name} environment`,
      onClick: () => setEnvironment(environment.name),
    }));
    if (names.length > 0 || candidates.length === 0) {
      const primary = buttons.length === 0 && active === null && names.length > 0;
      buttons.push(button('Select environment…', { kind: primary ? 'primary' : 'secondary', title: 'Pick or create an environment for this API', onClick: () => runAction('selectEnvironment') }));
    }
    buttons.push(
      button('Open env file', { title: active ? `Open env.${active}.json (public values)` : 'Open env.json (public values)', onClick: () => runAction('openEnvFile') }),
      button('Edit secrets', { title: active ? `Open the ${active} secrets file` : 'Open the shared secrets file', onClick: () => runAction('editSecrets') }),
    );
    return buttons;
  }

  /** Status line and headers exactly as received: original order and case, repeated headers kept. */
  function rawHeadersText(response) {
    const lines = [`HTTP/${response.httpVersion} ${response.status} ${response.statusText}`];
    for (let index = 0; index < response.rawHeaders.length; index += 2) {
      lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
    }
    return lines.join('\n');
  }

  /** JSON is shown re-indented by the host (values untouched) and colored; anything else as plain text. */
  function renderBodyText(response) {
    const pre = el('pre');
    const text = response.pretty ?? response.body;
    if (text === '') {
      return el('div', { className: 'empty muted', textContent: 'Empty body' });
    }
    if (response.pretty === null || text.length > MAX_HIGHLIGHT_CHARS) {
      pre.textContent = text;
    } else {
      pre.append(highlightJson(text));
    }
    return pre;
  }

  function jsonTokenKind(quoted, keyword) {
    if (quoted) {
      return 'json-string';
    }
    return keyword ? 'json-keyword' : 'json-number';
  }

  /** Splits JSON text into colored spans (keys, strings, numbers, boolean/null); everything else stays plain text. */
  function highlightJson(text) {
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const match of text.matchAll(JSON_TOKEN)) {
      fragment.append(text.slice(last, match.index));
      const [token, quoted, colon, keyword] = match;
      if (quoted && colon) {
        fragment.append(el('span', { className: 'json-key', textContent: quoted }), colon);
      } else {
        fragment.append(el('span', { className: jsonTokenKind(quoted, keyword), textContent: token }));
      }
      last = match.index + token.length;
    }
    fragment.append(text.slice(last));
    return fragment;
  }

  function formatSize(bytes) {
    return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
  }

  function updateSendButton() {
    const sendButton = byId('send');
    sendButton.textContent = state.sending ? 'Cancel' : 'Send';
    sendButton.title = state.sending ? 'Cancel (Esc)' : `Send (Enter in the URL, ${SEND_SHORTCUT} anywhere)`;
    sendButton.classList.toggle('cancel', state.sending);
  }
})();
