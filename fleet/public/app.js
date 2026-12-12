const $ = (id) => document.getElementById(id);
const esc = (value) =>
    String(value ?? '').replace(
        /[&<>"']/g,
        (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
    );
const paths = {
    home: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    nodes: 'M3 4h18v6H3z M3 14h18v6H3z M6 7h1 M6 17h1 M15 7h3 M15 17h3',
    jobs: 'M9 5h12 M9 12h12 M9 19h12 M2 5l1 1 2-3 M2 12l1 1 2-3 M2 19l1 1 2-3',
    presets: 'm12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5',
    providers: 'M14 15a6 6 0 1 0-5-5L2 17v5h5v-3h3v-3z M16 8h.1',
    costs: 'M4 20V4 M4 20h17 M8 16v-4 M13 16V6 M18 16V9',
    plus: 'M12 5v14 M5 12h14',
    arrow: 'M4 12h16 M14 6l6 6-6 6',
    bolt: 'M13 2 4 14h7l-1 8 10-13h-8z',
    box: 'm12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
    laptop: 'M4 5h16v12H4z M2 20h20',
    ok: 'M4 12l5 5L20 6',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2'
};
const svg = (key, size = 19) =>
    '<svg aria-hidden="true" width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="' +
    paths[key] +
    '"/></svg>';
const glyph = (key, color = '') => '<span class="glyph ' + color + '">' + svg(key) + '</span>';
const pages = {
    home: 'Обзор',
    nodes: 'Ноды',
    jobs: 'Задачи',
    presets: 'Пресеты',
    providers: 'API-ключи',
    costs: 'Расходы'
};
const states = {
    ready: 'Свободна',
    busy: 'Занята',
    offline: 'Офлайн',
    paused: 'Пауза',
    queued: 'В очереди',
    running: 'В работе',
    done: 'Готово',
    failed: 'Ошибка',
    cancelled: 'Отменена',
    unknown: 'Нужна сверка',
    metered: 'Учтено',
    pending: 'В резерве',
    manual: 'Сверено',
    rejected: 'Отклонено'
};
const kinds = {
    probe: 'Проверка среды',
    health: 'Стабильность ноды',
    agent: 'Запрос агенту',
    jira: 'Разбор Jira',
    python: 'Python · SHA-256',
    browser: 'Chromium · DOM',
    codex: 'Codex · анализ',
    ios: 'iOS · Xcode'
};
const names = { node: 'Node.js', python: 'Python', chromium: 'Chromium', codex: 'Codex CLI', xcode: 'Xcode' };
const usd = (u) => '$' + (u / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const time = (t) => new Date(t).toLocaleTimeString('ru-RU');
const stamp = (t) =>
    new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const status = (s) => '<span class="status ' + s + '">' + esc(states[s] || s) + '</span>';
const tags = (items) =>
    '<div class="tags">' + items.map((t) => '<span class="tag">' + esc(names[t] || t) + '</span>').join('') + '</div>';
const btn = (a, t, c = 'sm', id = '') =>
    '<button type="button" class="' + c + '" data-act="' + a + '" data-id="' + esc(id) + '">' + t + '</button>';
const jump = (key, label) => '<a href="#' + key + '">' + label + ' ' + svg('arrow', 15) + '</a>';
const row = (a, b) => '<div class="row">' + a + b + '</div>';
const section = (a, b, body) => '<section>' + row('<h2>' + a + '</h2>', b) + body + '</section>';
const empty = (title, text, action = '') => '<div class="empty"><h3>' + title + '</h3>' + text + action + '</div>';
const table = (cols, rows) =>
    '<div class="scroll"><table><thead><tr>' +
    cols.map((c) => '<th>' + c + '</th>').join('') +
    '</tr></thead><tbody>' +
    rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') +
    '</tbody></table></div>';
const metric = (title, icon, color, value, note) =>
    '<div class="card">' +
    row('<span class="muted">' + title + '</span>', glyph(icon, color)) +
    '<div class="metric">' +
    value +
    '</div><small>' +
    note +
    '</small></div>';
const input = (label, name, opts = 'required', type = 'text') =>
    '<label>' + label + '<input type="' + type + '" name="' + name + '" ' + opts + '></label>';
const select = (label, name, pairs) =>
    '<label>' +
    label +
    '<select name="' +
    name +
    '">' +
    pairs.map(([v, t]) => '<option value="' + esc(v) + '">' + esc(t) + '</option>').join('') +
    '</select></label>';
const cols = (a, b) => '<div class="cols">' + a + b + '</div>';
const note = (t) => '<div class="note">' + t + '</div>';
let db,
    current,
    noticeTimer,
    refreshing = false,
    openJob;
async function api(route, body) {
    const res = await fetch('/api/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Fleet': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error);
    return data;
}
function notify(text) {
    clearTimeout(noticeTimer);
    $('notice').textContent = text;
    $('notice').hidden = false;
    noticeTimer = setTimeout(() => ($('notice').hidden = true), 4200);
}
function nodes(home) {
    const list = db.nodes;
    return section(
        'Ноды',
        home ? jump('nodes', 'Все ноды') : '<small>Опрос каждые 2 с</small>',
        !list.length
            ? empty(
                  'Нет подключённых сред',
                  'Выберите пресет и получите готовый файл запуска.',
                  btn('node', 'Добавить ноду')
              )
            : table(
                  ['Имя', 'Статус', 'Окружение', 'Доступные инструменты', ''],
                  list.map((n) => [
                      '<div class="identity">' +
                          glyph(
                              n.meta?.platform.startsWith('darwin') ? 'laptop' : 'nodes',
                              n.spec.runtime === 'docker' ? 'purple' : 'blue'
                          ) +
                          '<div><b>' +
                          esc(n.name) +
                          '</b><small>' +
                          esc(n.meta?.platform ?? 'Ожидает запуска') +
                          '</small></div></div>',
                      status(n.status),
                      esc(n.spec.name) +
                          '<span class="sub">' +
                          (n.spec.runtime === 'docker' ? 'Docker' : 'Нативная') +
                          '</span>',
                      n.meta ? tags(n.meta.tools) : '—',
                      '<div class="actions">' + btn('info', 'Открыть', 'sm', n.id) + '</div>'
                  ])
              )
    );
}
function jobs(home) {
    const list = home ? db.jobs.slice(0, 5) : db.jobs;
    return section(
        home ? 'Последние задачи' : 'Очередь и история',
        home ? jump('jobs', 'Все задачи') : '<small>' + list.length + ' всего</small>',
        !list.length
            ? empty('Очередь пуста', 'Проверьте ноду или отправьте задачу агенту.', btn('job', 'Создать задачу'))
            : table(
                  home ? ['Задача', 'Нода', 'Статус'] : ['Задача', 'Нода', 'Статус', 'Попытки', 'Создана', ''],
                  list.map((j) => {
                      const last = j.history.at(-1);
                      const base = [
                          btn('task', esc(kinds[j.kind]), 'text', j.id) +
                              '<span class="sub">' +
                              j.id.slice(0, 8) +
                              '</span>',
                          esc(last?.name ?? '—'),
                          status(j.state)
                      ];
                      return home
                          ? base
                          : [
                                ...base,
                                j.history.length + ' / ' + j.attempts,
                                stamp(j.created),
                                btn('task', 'Подробнее', 'sm', j.id)
                            ];
                  })
              )
    );
}
function overview() {
    const connected = db.nodes.filter((n) => ['busy', 'ready'].includes(n.status)).length;
    const count = (s) => db.jobs.filter((j) => j.state === s).length;
    const spent = db.providers.reduce((s, p) => s + p.used, 0),
        held = db.providers.reduce((s, p) => s + p.held, 0);
    return (
        '<div class="metrics">' +
        metric(
            'Ноды в сети',
            'nodes',
            '',
            connected + ' <span>/ ' + db.nodes.length + '</span>',
            db.nodes.filter((n) => n.status === 'ready').length + ' свободно'
        ) +
        metric('В работе', 'bolt', 'purple', count('running'), count('queued') + ' в очереди') +
        metric('Завершено', 'ok', 'blue', count('done'), count('failed') + ' с ошибкой') +
        metric('Расходы API', 'costs', 'gold', usd(spent), usd(held) + ' в резерве') +
        '</div>' +
        nodes(true) +
        '<div class="lower">' +
        jobs(true) +
        section(
            'События',
            glyph('clock', 'blue'),
            '<div class="events">' +
                (db.events
                    .slice(0, 7)
                    .map((e) => '<div class="event">' + esc(e.text) + '<small>' + time(e.time) + '</small></div>')
                    .join('') || '<small>Пока нет событий</small>') +
                '</div>'
        ) +
        '</div>'
    );
}
function presets() {
    return (
        '<p class="muted caption">Docker собирает образ с выбранными пакетами. Нативная нода проверяет уже установленные инструменты на компьютере.</p><div class="cards">' +
        db.presets
            .map(
                (p) =>
                    '<div class="card">' +
                    row(
                        glyph(p.runtime === 'docker' ? 'box' : 'laptop', p.runtime === 'docker' ? 'purple' : 'blue'),
                        '<small>' + esc(p.runtime) + '</small>'
                    ) +
                    '<h2>' +
                    esc(p.name) +
                    '</h2>' +
                    tags(p.tools) +
                    btn('node', 'Создать ноду', 'sm', p.id) +
                    '</div>'
            )
            .join('') +
        '</div>'
    );
}
function routes() {
    const keys = db.providers.filter((p) => !p.deleted);
    return (
        '<p class="muted caption">Маршруты используются по порядку. При нехватке бюджета, ошибке авторизации, перегрузке или потере связи контроллер пробует следующий ключ. Ноды получают только временный доступ к своей задаче.</p>' +
        (keys.length
            ? '<div class="cards">' +
              keys
                  .map(
                      (p, i) =>
                          '<div class="card">' +
                          row(
                              '<small>№ ' + (i + 1) + ' · ' + esc(p.provider) + '</small>',
                              status(!p.enabled ? 'paused' : p.cooldown > db.now ? 'offline' : 'ready')
                                  .replace('Свободна', 'Активен')
                                  .replace('Офлайн', 'Пауза 60 с')
                          ) +
                          '<div class="wrap"><h2>' +
                          esc(p.name) +
                          '</h2><small>' +
                          esc(p.model) +
                          '</small></div>' +
                          row(
                              '<b>' + usd(p.used) + ' / ' + usd(p.limit) + '</b>',
                              '<small>Резерв ' + usd(p.held) + '</small>'
                          ) +
                          '<progress class="progress" max="' +
                          p.limit +
                          '" value="' +
                          (p.used + p.held) +
                          '"></progress><small>За 1 млн токенов · $' +
                          p.input +
                          ' вход / $' +
                          p.output +
                          ' выход</small>' +
                          '<div class="actions">' +
                          (i ? btn('first', 'В начало', 'sm', p.id) : '') +
                          btn('limit', 'Лимит', 'sm', p.id) +
                          btn('toggle', p.enabled ? 'Пауза' : 'Включить', 'sm', p.id) +
                          btn('remove', 'Удалить', 'sm danger', p.id) +
                          '</div></div>'
                  )
                  .join('') +
              '</div>'
            : '<section>' +
              empty(
                  'Добавьте первый ключ',
                  'Доступны OpenAI и OpenRouter. Диагностика работает без ключей.',
                  btn('provider', 'Подключить провайдера', 'primary')
              ) +
              '</section>')
    );
}
function costs() {
    const sum = (k) => db.providers.reduce((a, p) => a + p[k], 0);
    const tokens = (k) => db.ledger.reduce((a, l) => a + (l[k] || 0), 0).toLocaleString('ru-RU');
    const who = (list, id) => esc(list.find((n) => n.id === id)?.name ?? id.slice(0, 8));
    return (
        '<div class="metrics">' +
        metric('Учтено', 'costs', '', usd(sum('used')), 'За всё время') +
        metric('Резерв', 'clock', 'gold', usd(sum('held')), 'До подтверждения') +
        metric('Вход', 'jobs', 'blue', tokens('input'), 'Токенов') +
        metric('Выход', 'bolt', 'purple', tokens('output'), 'Токенов') +
        '</div>' +
        '<p class="muted caption">Оценка по заданным тарифам в USD. Лимит учитывает резерв. Сверьте неподтверждённые операции со счётом провайдера.</p>' +
        section(
            'Запросы к моделям',
            jump('providers', 'Ключи'),
            db.ledger.length
                ? table(
                      ['Время', 'Нода', 'Ключ', 'Задача', 'Вход / выход', 'Статус', 'Сумма'],
                      db.ledger.map((l) => [
                          stamp(l.time),
                          who(db.nodes, l.node),
                          who(db.providers, l.provider),
                          btn('task', l.job.slice(0, 8), 'text', l.job),
                          (l.input ?? '—') + ' / ' + (l.output ?? '—'),
                          status(l.status) + (l.http ? ' ' + l.http : ''),
                          usd(l.cost ?? l.estimate) +
                              (l.status === 'unknown' ? btn('reconcile', 'Сверить', 'text', l.id) : '')
                      ])
                  )
                : empty('Запросов пока нет', 'Расходы появятся после первой задачи с моделью.')
        )
    );
}

let lastPage;
function render() {
    const key = location.hash.slice(1);
    const next = Object.hasOwn(pages, key) ? key : 'home';
    if (current !== next) {
        current = next;
        $('nav').innerHTML = Object.entries(pages)
            .map(
                ([k, name]) =>
                    '<a href="#' + k + '" class="' + (k === current ? 'selected' : '') + '">' + svg(k) + name + '</a>'
            )
            .join('');
        $('title').textContent = current === 'home' ? 'Обзор кластера' : pages[current];
        $('crumb').textContent = pages[current];
        const add = (a, t, c = 'primary') => btn(a, svg('plus', 17) + t, c);
        $('actions').innerHTML = {
            home: add('job', 'Задача', 'secondary') + add('node', 'Добавить ноду'),
            nodes: add('node', 'Добавить ноду'),
            jobs: add('job', 'Создать задачу'),
            presets: add('preset', 'Новый пресет'),
            providers: add('provider', 'Добавить ключ'),
            costs: ''
        }[current];
    }
    const html = { home: overview, nodes, jobs, presets, providers: routes, costs }[current]();
    if (lastPage !== html) {
        $('page').innerHTML = html;
        lastPage = html;
    }
    if (openJob && $('modal').open) {
        const job = db.jobs.find((j) => j.id === openJob.id);
        if (job && JSON.stringify(job) !== JSON.stringify(openJob)) action('task', job.id);
    }
}
async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
        db = await api('state');
        $('net').textContent = 'На связи';
        $('net').className = 'ok';
        render();
    } catch (e) {
        $('net').textContent = 'Нет связи';
        $('net').className = '';
        if (!db) $('page').textContent = e.message;
    } finally {
        refreshing = false;
    }
}

function show(title, html) {
    openJob = null;
    $('modal-title').textContent = title;
    $('detail').innerHTML = html + '<div class="issue" id="issue" role="alert"></div>';
    if (!$('modal').open) $('modal').showModal();
}
function form(title, fields, submit, handler) {
    show(title, '<form id="form">' + fields + '<button class="primary" type="submit">' + submit + '</button></form>');
    const f = $('form');
    f.onsubmit = async (e) => {
        e.preventDefault();
        const data = new FormData(f);
        const button = f.querySelector('[type=submit]');
        button.disabled = true;
        try {
            const file = await handler(Object.fromEntries(data), data);
            if (file?.content) download(file);
            else {
                $('modal').close();
                notify('Сохранено');
            }
            await refresh();
        } catch (e) {
            $('issue').textContent = e.message;
            button.disabled = false;
        }
    };
    return f;
}
function download(file) {
    const docker = file.name.endsWith('yaml');
    const command = docker ? 'docker compose -f ' + file.name + ' up -d --build' : 'node ' + file.name;
    const save = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([file.content], { type: 'application/octet-stream' }));
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    };
    show(
        'Файл ноды готов',
        note('Файл содержит уникальный ключ ноды. Храните его на целевом компьютере с правами 0600.') +
            '<p>Сохраните файл в отдельной папке и выполните команду в ней.</p><pre>' +
            esc(command) +
            '</pre>' +
            '<small>' +
            (docker
                ? 'Нужен Docker Compose с поддержкой dockerfile_inline.'
                : 'Нужен Node.js 22 или 24. Инструменты установите на самой ноде.') +
            ' После закрытия окна можно выпустить новый ключ.</small>' +
            '<button id="save" class="primary">Скачать ещё раз</button>'
    );
    $('save').onclick = save;
    save();
}
const amount = (title, name, value = '') =>
    input(title, name, 'required min="0.000001" step="any" max="100000" value="' + value + '"', 'number');
function endpointForm(title, extra, initial, handler) {
    const f = form(
        title,
        extra +
            input('Адрес API для ноды', 'url', 'required', 'url') +
            note('На этом компьютере оставьте адрес по умолчанию. Для удалённой ноды укажите HTTPS-адрес API нод.'),
        'Скачать файл запуска',
        handler
    );
    f.elements.url.value = db.urls[initial];
    if (f.elements.preset)
        f.elements.preset.onchange = () => {
            if (Object.values(db.urls).includes(f.elements.url.value))
                f.elements.url.value = db.urls[db.presets.find((p) => p.id === f.elements.preset.value).runtime];
        };
    return f;
}
function jobForm(j = {}) {
    const f = form(
        'Новая задача',
        select('Тип', 'kind', Object.entries(kinds)) +
            '<div class="note" id="hint"></div>' +
            '<label id="promptLabel">Текст задачи<textarea name="prompt" rows="5" maxlength="12000">' +
            esc(j.prompt) +
            '</textarea></label>' +
            select('Окружение', 'preset', [['', 'Любая совместимая нода'], ...db.presets.map((p) => [p.id, p.name])]) +
            input('Максимум попыток', 'attempts', 'min="1" max="5" required value="3"', 'number'),
        'Поставить в очередь',
        (b) => api('jobs', { ...b, attempts: Number(b.attempts) })
    );
    const { kind, preset, prompt, attempts } = f.elements;
    kind.value = j.kind ?? 'probe';
    preset.value = j.preset ?? '';
    const update = () => {
        $('hint').textContent = {
            health: 'За 12 секунд измерит задержку цикла событий Node.js и память процесса. Модель не вызывается.',
            probe: 'Проверит платформу и доступные инструменты без обращения к модели.',
            agent: 'Запрос к модели по приоритету ключей. Возможны расходы.',
            jira: 'Вставьте текст тикета. Агент разберёт критерии, риски и тесты. Использует API.',
            python: 'Посчитает SHA-256 текста через Python. Код из поля не выполняется.',
            browser: 'Запустит Chromium и проверит рендеринг локального документа.',
            codex: 'Codex CLI работает в пустой временной папке в режиме чтения. До 10 запросов через Responses API.',
            ios: 'Проверит SDK. Если на Mac задан локальный проект, соберёт его для симулятора.'
        }[kind.value];
        prompt.disabled = !['agent', 'jira', 'python', 'codex'].includes(kind.value);
        $('promptLabel').style.display = prompt.disabled ? 'none' : 'grid';
        prompt.required = !prompt.disabled && kind.value !== 'python';
        attempts.value = ['codex', 'ios'].includes(kind.value) ? 1 : 3;
        const tool = { python: 'python', browser: 'chromium', ios: 'xcode', codex: 'codex' }[kind.value] || 'node';
        for (const opt of preset.options)
            opt.disabled = !!opt.value && !db.presets.find((p) => p.id === opt.value).tools.includes(tool);
        if (preset.selectedOptions[0]?.disabled) preset.value = '';
    };
    kind.onchange = update;
    update();
    if (j.attempts) attempts.value = j.attempts;
}
async function action(a, id) {
    const n = db.nodes.find((x) => x.id === id),
        j = db.jobs.find((x) => x.id === id),
        p = db.providers.find((x) => x.id === id);
    switch (a) {
        case 'preset': {
            const f = form(
                'Новый пресет',
                input('Название', 'name', 'required maxlength="48"') +
                    select('Запуск', 'runtime', [
                        ['docker', 'Docker · Linux'],
                        ['native', 'Нативный']
                    ]) +
                    '<div class="cols">' +
                    Object.entries(names)
                        .map(
                            ([v, t]) =>
                                '<label class="check"><input type="checkbox" name="tools" value="' +
                                v +
                                '" ' +
                                (v === 'node' ? 'checked disabled' : '') +
                                '>' +
                                t +
                                '</label>'
                        )
                        .join('') +
                    '</div>' +
                    '<small>Node.js запускает исполнителя. Xcode доступен только на macOS. Нативный режим использует установленные инструменты.</small>',
                'Создать пресет',
                (b, d) => api('presets', { ...b, tools: d.getAll('tools') })
            );
            f.elements.runtime.onchange = () => {
                const x = f.querySelector('[value=xcode]');
                x.disabled = f.elements.runtime.value === 'docker';
                if (x.disabled) x.checked = false;
            };
            f.elements.runtime.onchange();
            break;
        }
        case 'node': {
            const spec = db.presets.find((p) => p.id === id) || db.presets[0];
            const f = endpointForm(
                'Добавить ноду',
                input('Имя ноды', 'name', 'required maxlength="48" placeholder="Например, build-mac-01"') +
                    select(
                        'Пресет',
                        'preset',
                        db.presets.map((p) => [p.id, p.name + ' · ' + p.runtime])
                    ),
                spec.runtime,
                (b) => api('nodes', b)
            );
            f.elements.preset.value = spec.id;
            break;
        }
        case 'job':
            jobForm(j);
            break;
        case 'info':
            show(
                n.name,
                row(status(n.status), '<small>' + esc(n.spec.name) + '</small>') +
                    tags(n.spec.tools) +
                    '<p>' +
                    esc(n.meta?.platform ?? 'Нет подключения') +
                    ' · ' +
                    esc(n.meta?.version ?? '') +
                    '</p>' +
                    '<small>Последний контакт · ' +
                    (n.seen ? stamp(n.seen) : '—') +
                    '</small>' +
                    (n.meta && n.spec.tools.some((t) => !n.meta.tools.includes(t))
                        ? note(
                              'Не обнаружены · ' +
                                  n.spec.tools
                                      .filter((t) => !n.meta.tools.includes(t))
                                      .map((t) => names[t])
                                      .join(', ')
                          )
                        : '') +
                    btn(
                        n.paused ? 'resume' : 'pause',
                        n.paused ? 'Возобновить' : 'Не брать новые задачи',
                        'primary',
                        id
                    ) +
                    btn('rotate', 'Выпустить новый файл и отозвать старый', '', id) +
                    btn('revoke', 'Отключить и отозвать доступ', 'danger', id)
            );
            break;
        case 'rotate':
            endpointForm(
                'Замена ключа',
                note('Старый файл перестанет работать. Активная задача вернётся в очередь, если остались попытки.'),
                n.spec.runtime,
                (b) => api('manage', { ...b, id, action: a })
            );
            break;
        case 'task':
            show(
                kinds[j.kind] + ' · ' + id.slice(0, 8),
                row(status(j.state), '<small>' + stamp(j.created) + '</small>') +
                    (j.prompt ? '<pre>' + esc(j.prompt) + '</pre>' : '') +
                    j.history
                        .map(
                            (h, i) =>
                                '<div><b>' +
                                (i + 1) +
                                ' · ' +
                                esc(h.name) +
                                '</b> · ' +
                                time(h.start) +
                                ' — ' +
                                (h.ended ? time(h.ended) : '…') +
                                (h.error ? '<div class="issue">' + esc(h.error) + '</div>' : '') +
                                '</div>'
                        )
                        .join('') +
                    (j.result ? '<pre>' + esc(j.result) + '</pre>' : '') +
                    (['running', 'queued'].includes(j.state)
                        ? btn('cancel', 'Отменить задачу', 'danger', id)
                        : btn('job', 'Повторить с настройками', 'primary', id))
            );
            openJob = j;
            break;
        case 'provider':
            form(
                'Подключить провайдера',
                input('Название', 'name', 'required maxlength="48"') +
                    select('Провайдер', 'provider', [
                        ['openai', 'OpenAI'],
                        ['openrouter', 'OpenRouter']
                    ]) +
                    input('ID модели', 'model', 'required placeholder="ID из кабинета провайдера"') +
                    input('API-ключ', 'key', 'required autocomplete="off" minlength="8"', 'password') +
                    cols(amount('Вход, $ / 1 млн', 'input'), amount('Выход, $ / 1 млн', 'output')) +
                    amount('Лимит ключа, $', 'budget') +
                    '<small>Ключ останется на контроллере. Тарифы вводятся вручную. Лимит действует за всё время.</small>',
                'Добавить ключ',
                (b) => api('providers', { ...b, input: +b.input, output: +b.output, budget: +b.budget })
            );
            break;
        case 'limit':
            form('Лимит · ' + p.name, amount('Лимит в долларах', 'budget', p.limit / 1e6), 'Сохранить', (b) =>
                api('route', { action: a, id, budget: +b.budget })
            );
            break;
        case 'reconcile':
            form(
                'Сверка расходов',
                input('Списано провайдером, $', 'amount', 'required min="0" step="any"', 'number') +
                    note('После подтверждения резерв будет снят. Укажите 0, если списания не было.'),
                'Подтвердить',
                (b) => api('reconcile', { id, amount: +b.amount })
            );
            break;
        case 'revoke':
        case 'remove':
        case 'cancel':
            form(
                'Подтвердите действие',
                note(
                    {
                        revoke: 'Нода потеряет доступ. Если остались попытки, задача вернётся в очередь.',
                        remove: 'Ключ будет удалён с контроллера. Учтённые расходы останутся в журнале.',
                        cancel: 'Результат не будет принят. Запрос к провайдеру уже мог быть оплачен.'
                    }[a]
                ),
                'Подтвердить',
                () => api({ revoke: 'manage', remove: 'route', cancel: 'cancel' }[a], { id, action: a })
            );
            break;
        case 'pause':
        case 'resume':
        case 'toggle':
        case 'first':
            await api(n ? 'manage' : 'route', { id, action: a });
            $('modal').close();
            await refresh();
            break;
    }
}
$('close').onclick = () => $('modal').close();
$('modal').onclose = () => $('detail').replaceChildren();
document.addEventListener('click', async (e) => {
    const button = e.target.closest('button[data-act]');
    if (!button) return;
    try {
        await action(button.dataset.act, button.dataset.id);
    } catch (err) {
        if ($('modal').open && $('issue')) $('issue').textContent = err.message;
        else notify(err.message);
    }
});
window.onhashchange = () => {
    if (db) render();
};
refresh();
setInterval(refresh, 2000);
