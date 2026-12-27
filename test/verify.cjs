// Offline render harness for dsh-history-search: a tiny React renderer with
// per-instance hook state, fake host services, and end-to-end assertions.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'client.js');
const src = fs.readFileSync(FILE, 'utf8');

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok   ' + name);
  else { failures++; console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}

/* ------------------------------ mini React ------------------------------ */
const instances = new Map(); // path -> { hooks, ran, effects }
let current = null;           // instance being rendered
let pending = [];             // effects to run after the pass
let dirty = false;

function memo(fn) {
  const wrapped = function Memoized(props) { return fn(props); };
  return wrapped;
}

const React = {
  createElement(type, props, ...children) {
    const flat = [];
    const push = (c) => {
      if (Array.isArray(c)) { c.forEach(push); return; }
      if (c === null || c === undefined || c === false || c === true) return;
      flat.push(c);
    };
    push(children);
    return { type, props: props || {}, children: flat };
  },
  useState(init) {
    const i = current.index++;
    if (!(i in current.hooks)) current.hooks[i] = { value: typeof init === 'function' ? init() : init };
    const slot = current.hooks[i];
    const set = (v) => {
      const next = typeof v === 'function' ? v(slot.value) : v;
      if (!Object.is(next, slot.value)) { slot.value = next; dirty = true; }
    };
    return [slot.value, set];
  },
  useRef(init) {
    const i = current.index++;
    if (!(i in current.hooks)) current.hooks[i] = { current: init };
    return current.hooks[i];
  },
  useEffect(fn, deps) { current.effects.push({ fn, deps }); },
  useMemo(fn) { return fn(); },
  useDeferredValue(v) { return v; },
  memo,
};

function sameDeps(a, b) {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function materialize(node, key) {
  if (node === null || node === undefined || node === false) return null;
  if (Array.isArray(node)) return node.map((n, i) => materialize(n, key + '/' + i));
  if (typeof node !== 'object') return node;
  const type = node.type;
  if (typeof type === 'function') {
    const instKey = key + '#' + (type.name || 'anon');
    let inst = instances.get(instKey);
    if (!inst) { inst = { hooks: [], ran: new Set(), effects: [] }; instances.set(instKey, inst); }
    const prev = current;
    current = inst;
    inst.index = 0;
    inst.effects = [];
    let out;
    try { out = type(node.props || {}); } finally { current = prev; }
    const deps = inst.deps || (inst.deps = []);
    const cleanups = inst.cleanups || (inst.cleanups = []);
    for (let i = 0; i < inst.effects.length; i++) {
      const eff = inst.effects[i];
      const before = deps[i];
      const changed = before === undefined || !sameDeps(before, eff.deps);
      if (!changed) continue;
      if (cleanups[i]) { try { cleanups[i](); } catch (_) {} cleanups[i] = null; }
      deps[i] = eff.deps;
      pending.push(() => { cleanups[i] = eff.fn(); });
    }
    return materialize(out, key);
  }
  const kids = (node.children || []).map((c, i) => materialize(c, key + '/' + i));
  return { type, props: node.props, children: kids };
}

function renderRoot(comp, props) {
  dirty = false;
  pending = [];
  const prev = current;
  current = { index: 0, hooks: [], effects: [], ran: new Set() }; // unused for the root
  current = prev;
  // The registered root is a plain function: give it a stable instance too.
  const rootInst = (() => {
    let inst = instances.get('root');
    if (!inst) { inst = { hooks: [], ran: new Set(), effects: [] }; instances.set('root', inst); }
    return inst;
  })();
  const save = current;
  current = rootInst;
  rootInst.index = 0;
  rootInst.effects = [];
  let out;
  try { out = comp(props); } finally { current = save; }
  const rDeps = rootInst.deps || (rootInst.deps = []);
  const rClean = rootInst.cleanups || (rootInst.cleanups = []);
  for (let i = 0; i < rootInst.effects.length; i++) {
    const eff = rootInst.effects[i];
    const before = rDeps[i];
    const changed = before === undefined || !sameDeps(before, eff.deps);
    if (!changed) continue;
    if (rClean[i]) { try { rClean[i](); } catch (_) {} rClean[i] = null; }
    rDeps[i] = eff.deps;
    pending.push(() => { rClean[i] = eff.fn(); });
  }
  const tree = materialize(out, 'root');
  for (const fn of pending) { try { fn(); } catch (err) { console.log('  (effect error: ' + err.message + ')'); } }
  return tree;
}

async function settle(comp, props, rounds = 60) {
  let tree = renderRoot(comp, props);
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 0));
    if (!dirty) {
      await new Promise((r) => setTimeout(r, 0));
      if (!dirty) return tree;
    }
    tree = renderRoot(comp, props);
  }
  return tree;
}

function walk(el, fn) {
  if (el === null || el === undefined) return;
  if (Array.isArray(el)) { el.forEach((e) => walk(e, fn)); return; }
  if (typeof el !== 'object') return;
  fn(el);
  walk(el.children, fn);
}
function byClass(tree, cls) {
  const out = [];
  walk(tree, (e) => {
    const c = e.props && e.props.className;
    if (typeof c === 'string' && c.split(/\s+/).indexOf(cls) !== -1) out.push(e);
  });
  return out;
}
function byAria(tree, label) {
  const out = [];
  walk(tree, (e) => { if (e.props && e.props['aria-label'] === label) out.push(e); });
  return out;
}
function textOf(el) {
  if (el === null || el === undefined) return '';
  if (Array.isArray(el)) return el.map(textOf).join('');
  if (typeof el !== 'object') return String(el);
  return textOf(el.children);
}

/* ------------------------------ fake host ------------------------------- */
const live = { entries: [], listeners: [] };
const fakeSession = {
  eventSource: {
    subscribe(cb) { live.listeners.push(cb); return () => { live.listeners = live.listeners.filter((x) => x !== cb); }; },
    getSnapshot() { return { entries: live.entries, hasMore: true, revision: 1 }; },
  },
};

let EVENT_RECORDS = [];
function ev(seq, type, data) { return { event: { seq, type, data, time: 1700000000000 + seq * 1000 } }; }
function userMsg(seq, id, text) {
  return ev(seq, 'user/message', { id, source: { kind: 'user' }, content: [{ type: 'text', text }] });
}

let eventCalls = 0;
let failNext = false;
const log = [];
const services = {
  'remote.session': { events: async (request) => {
    eventCalls++;
    log.push(request.beforeSeq === undefined ? 'tail' : 'before:' + request.beforeSeq);
    if (failNext) throw new Error('boom');
    return { ok: true, value: { records: EVENT_RECORDS.slice(), hasMore: false } };
  } },
  sessions: { binding: () => ({ session: fakeSession }) },
};

const clipboardWrites = [];
const navStub = { clipboard: { writeText: async () => { clipboardWrites.push(1); } } };
let exportsObj = null;
global.window = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  __ModuleLoader__: { load: ({ factory }) => { exportsObj = factory((name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require ' + name);
  }); } },
};
new Function('window', 'navigator', 'document', src)(global.window, navStub, {
  createElement: () => null,
  body: { appendChild() {}, removeChild() {} },
  execCommand: () => false,
  documentElement: { lang: 'zh-CN' },
});

/* ------------------------------ fake ctx -------------------------------- */
const registrations = [];
const effects = [];
function scoped() {
  return {
    get: (n) => services[n],
    remote: { session: services['remote.session'] },
    sessions: services.sessions,
    effect: (fn) => { const d = fn(); effects.push(d); return d; },
    slots: {
      inject: (slot, fn) => { const d = fn(); return d; },
      register: (desc, comp) => { registrations.push({ desc, comp }); return () => {}; },
    },
  };
}
exportsObj.apply({
  get: (n) => services[n],
  inject: (names, cb) => { cb(scoped()); },
  effect: (fn) => { const d = fn(); effects.push(d); return d; },
});

const tabReg = registrations.find((r) => r.desc.name === 'sidebar.right.pane.tab');
const bridgeReg = registrations.find((r) => r.desc.name === 'conversation.input.dock');
check('sidebar tab registered', !!tabReg);
check('composer bridge registered', !!bridgeReg);

/* ------------------------------ scenarios ------------------------------- */
(async () => {
  const comp = tabReg.comp;
  const props = { useSessions: () => 'sess-A' };

  EVENT_RECORDS = [
    ev(1, 'turn/start', { turn: 10 }),
    userMsg(2, 'm1', 'first hello'),
    ev(3, 'turn/end', {}),
    ev(4, 'turn/start', { turn: 11 }),
    userMsg(5, 'm2', 'second message'),
    ev(6, 'turn/end', {}),
    ev(7, 'turn/start', { turn: 12 }),
    userMsg(8, 'm3', 'third one'),
  ];

  let tree = await settle(comp, props);
  check('3 cards rendered', byClass(tree, 'dhs-card').length === 3, byClass(tree, 'dhs-card').length);
  const ordinals = byClass(tree, 'dhs-ordinal').map(textOf);
  check('ordinals newest first #3/#2/#1', JSON.stringify(ordinals) === JSON.stringify(['#3', '#2', '#1']), ordinals);
  check('counter shows bare 3 with a glyph', byClass(tree, 'dhs-counter').map(textOf)[0] === '3' &&
    byClass(tree, 'dhs-counticon').length === 1 && byClass(tree, 'dhs-counticon')[0].children[0].type === 'svg',
    byClass(tree, 'dhs-counter').map(textOf)[0]);
  const searchbarNode = byClass(tree, 'dhs-searchbar')[0];
  const countrowNode = byClass(tree, 'dhs-countrow')[0];
  const topNode = byClass(tree, 'dhs-top')[0];
  check('counter lives outside the search bar', byClass(searchbarNode, 'dhs-counter').length === 0 && byClass(tree, 'dhs-counter').length === 1);
  check('counter sits in its own row under the bar', !!countrowNode && byClass(countrowNode, 'dhs-counter').length === 1 &&
    !!topNode && topNode.children.length === 2 && topNode.children[0] === searchbarNode && topNode.children[1] === countrowNode);
  const fullFetches = eventCalls;

  // live append: new card, zero extra requests
  live.entries = [
    { event: { seq: 9, type: 'turn/start', data: { turn: 13 }, time: 1 } },
    { event: { seq: 10, type: 'user/message', data: { id: 'm4', source: { kind: 'user' }, content: [{ type: 'text', text: 'live four' }] }, time: 1 } },
  ];
  live.listeners.slice().forEach((cb) => cb());
  tree = await settle(comp, props);
  check('live append adds a card', byClass(tree, 'dhs-card').length === 4, byClass(tree, 'dhs-card').length);
  check('live append made no API call', eventCalls === fullFetches, eventCalls - fullFetches);
  check('live ordinal is #4', byClass(tree, 'dhs-ordinal').map(textOf)[0] === '#4', byClass(tree, 'dhs-ordinal').map(textOf)[0]);

  // remount the same session: cache hit, exactly one tail sync
  EVENT_RECORDS = [ev(9, 'turn/start', { turn: 13 }), userMsg(10, 'm4', 'live four')];
  instances.clear();
  const before = eventCalls;
  const tree2 = await settle(comp, props);
  check('remount renders 4 cached cards', byClass(tree2, 'dhs-card').length === 4, byClass(tree2, 'dhs-card').length);
  check('remount used exactly one request', eventCalls - before === 1, eventCalls - before);
  check('remount requested the tail', log[log.length - 1] === 'tail', log[log.length - 1]);

  // filtering + highlight
  const input = byClass(tree2, 'dhs-input')[0];
  input.props.onChange({ target: { value: 'HELLO' } });
  let tree3 = await settle(comp, props);
  check('filter narrows to one card', byClass(tree3, 'dhs-card').length === 1, byClass(tree3, 'dhs-card').length);
  check('counter shows 1/4', byClass(tree3, 'dhs-counter').map(textOf)[0] === '1/4', byClass(tree3, 'dhs-counter').map(textOf)[0]);
  check('matched fragment highlighted', byClass(tree3, 'dhs-mark').length === 1, byClass(tree3, 'dhs-mark').length);
  byClass(tree3, 'dhs-input')[0].props.onChange({ target: { value: '' } });
  tree3 = await settle(comp, props);

  // composer bridge -> insert / copy
  const insertCalls = [];
  const fakeActions = {
    captureInsertion: () => ({ draftRev: 7, start: 0, end: 0 }),
    insertText: (text, span) => { insertCalls.push([text, span.draftRev]); return true; },
  };
  await settle(bridgeReg.comp, { dhsSessionId: 'sess-A', inputActions: fakeActions });
  tree3 = await settle(comp, props);
  const card = byClass(tree3, 'dhs-card')[0];
  const btns = byClass(card, 'dhs-actbtn');
  check('two action buttons per card', btns.length === 2, btns.length);
  check('insert enabled once actions arrive', btns[1].props.disabled === false, btns[1].props.disabled);
  btns[1].props.onClick({ stopPropagation() {} });
  check('insert sends card text to composer', insertCalls.length === 1 && insertCalls[0][0].length > 0, insertCalls);
  btns[0].props.onClick({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  check('copy writes to the clipboard', clipboardWrites.length === 1, clipboardWrites.length);

  // quote badges: user-sourced (message id) and assistant-sourced (turn) quotes
  const wire = '# Response annotations:\n' +
    '<response-annotations>' + JSON.stringify([
      { text: 'first hello', annotation: '', source: { messageId: '13:input-messagem1', messageKind: 'user' } },
      { text: 'model said', annotation: '', source: { messageId: '14:assistant-step20:1', messageKind: 'assistant' } },
    ]) + '</response-annotations>\n\nwhy?';
  EVENT_RECORDS = [
    ev(1, 'turn/start', { turn: 20 }),
    userMsg(2, 'm1', 'first hello'),
    ev(3, 'turn/end', {}),
    ev(4, 'turn/start', { turn: 21 }),
    userMsg(5, 'm2', wire),
  ];
  failNext = false;
  instances.clear();
  const treeQ = await settle(comp, { useSessions: () => 'sess-C' });
  const qbadges = byClass(treeQ, 'dhs-quotebadge').map(textOf);
  check('quoted card shows resolved ordinals', qbadges.length === 1 && qbadges[0] === '#1/#1', qbadges);

  // dsh-margin side-notes format: HTML-comment delimited annotations block
  const notesText = [
    '<!-- dsh-side-notes:start -->',
    '[附带 2 条注释]',
    '',
    '1. (助手回复)',
    '所选文本：',
    '> the model said alpha',
    '周边上下文：…',
    '用户评论：test comment',
    '',
    '2. (用户消息)',
    '所选文本：',
    '> first q',
    '用户评论：second',
    '<!-- dsh-side-notes:end --> 希望继续',
  ].join('\n');
  EVENT_RECORDS = [
    ev(1, 'turn/start', { turn: 30 }),
    userMsg(2, 'n1', 'first q'),
    ev(3, 'assistant/message', { turn: 30, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'the model said alpha beta' }] } }),
    ev(4, 'turn/end', {}),
    ev(5, 'turn/start', { turn: 31 }),
    userMsg(6, 'n2', notesText),
    ev(7, 'turn/end', {}),
  ];
  instances.clear();
  const treeN = await settle(comp, { useSessions: () => 'sess-D' });
  const nbadges = byClass(treeN, 'dhs-quotebadge').map(textOf);
  check('side-notes block shows resolved ordinals', nbadges.length === 1 && nbadges[0] === '#1/#1', nbadges);
  const ntext = byClass(treeN, 'dhs-cardtext').map(textOf);
  check('side-notes block stripped from preview', ntext.some((s) => s === '希望继续') && !ntext.some((s) => s.includes('dsh-side-notes')), ntext);

  // Optional end-to-end check against a real session log (zstd jsonl).
  if (process.env.DHS_REAL_SESSION) {
    const zlib = require('zlib');
    const raw = zlib.zstdDecompressSync(fs.readFileSync(process.env.DHS_REAL_SESSION)).toString('utf8');
    const evs = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch (_) { continue; }
      if (o && typeof o.seq === 'number') evs.push({ event: o });
    }
    EVENT_RECORDS = evs;
    instances.clear();
    const treeR = await settle(comp, { useSessions: () => 'sess-REAL' });
    const rbadges = byClass(treeR, 'dhs-quotebadge').map(textOf);
    const rtext = byClass(treeR, 'dhs-cardtext').map(textOf);
    console.log('  real session badges:', JSON.stringify(rbadges));
    console.log('  real session texts:', JSON.stringify(rtext.slice(0, 3)));
    check('real side-notes card resolved', rbadges.some((b) => /^#\d+/.test(b)), rbadges);
    check('real side-notes preview stripped', rtext.every((x) => !x.includes('dsh-side-notes')), rtext.slice(0, 4));
  }

  // failure path on a fresh session
  failNext = true;
  instances.clear();
  const tree4 = await settle(comp, { useSessions: () => 'sess-B' });
  const status = byClass(tree4, 'dhs-status').map(textOf).join('|');
  check('failure surfaces a status line', /boom/.test(status), status);
  check('failure offers retry', byClass(tree4, 'dhs-retry').length === 1);
  check('failure shows "!" counter', byClass(tree4, 'dhs-counter').map(textOf)[0] === '!', byClass(tree4, 'dhs-counter').map(textOf)[0]);
  failNext = false;

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : '\n' + failures + ' CHECK(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
})();
