import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { useCursorRequests } from '../app/hooks/useCursorRequests.js';

const source = await fs.readFile(new URL('../app/components/CustomerRequestsManager.jsx', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('const STATUS_LABELS')).replace('export default function', 'function') + '\nglobalThis.component = CustomerRequestsManager;';
const compiled = ts.transpileModule(body, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
function screen() {
  const state = [], refs = [], dependencies = [], effects = [], loads = [];
  let index = 0, refIndex = 0, effectIndex = 0, fetchIndex = 0;
  const query = { state: 'idle', data: null }, update = { state: 'idle', data: null };
  const load = url => { loads.push(url); query.state = 'loading'; };
  const context = {
    React: { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }) },
    useState: initial => { const i = index++; if (!(i in state)) state[i] = initial; return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value; }]; },
    useRef: initial => refs[refIndex++] ||= { current: initial },
    useMemo: callback => callback(),
    pressable: () => ({}), OrderInspectionSummary: "OrderInspectionSummary",
    useEffect: (callback, deps) => { const i = effectIndex++; if (!dependencies[i] || deps.some((value, j) => !Object.is(value, dependencies[i][j]))) { dependencies[i] = deps; effects.push(callback); } },
    useCursorRequests: options => useCursorRequests({
      ...options,
      hooks: {
        useState: (...args) => context.useState(...args),
        useRef: (...args) => context.useRef(...args),
        useEffect: (...args) => context.useEffect(...args),
      },
    }),
    // React Router returns a new fetcher object when its state/data changes.
    useFetcher: () => fetchIndex++ === 0 ? { ...query, load } : { ...update, submit() {} },
  };
  for (const name of ['Badge','Banner','BlockStack','Button','Card','Divider','EmptyState','InlineStack','Select','Spinner','Text','TextField','Modal']) context[name] = name;
  vm.createContext(context); vm.runInContext(compiled, context);
  const render = (props) => { index = refIndex = effectIndex = fetchIndex = 0; const tree = context.component(props); effects.splice(0).forEach(effect => effect()); return tree; };
  return { render, query, update, loads, state };
}
test('query state changes and replies do not restart the initial request', () => {
  const page = screen(); page.render();
  assert.equal(page.loads.length, 1);
  page.render(); assert.equal(page.loads.length, 1);
  page.query.state = 'idle'; page.query.data = { requests: [], nextCursor: null };
  page.render(); page.render(); assert.equal(page.loads.length, 1);
  page.state[2] = 'CLOSED'; page.render(); assert.equal(page.loads.length, 2);
  assert.match(page.loads[1], /status=CLOSED/);
});
test('a successful update refreshes once, while a failed update does not refetch', () => {
  const page = screen(); page.render();
  page.update.state = 'submitting'; page.render();
  page.update.state = 'idle'; page.update.data = { success: true }; page.render();
  assert.equal(page.loads.length, 2);
  page.render(); assert.equal(page.loads.length, 2);
  page.update.state = 'submitting'; page.render();
  page.update.state = 'idle'; page.update.data = { error: 'Save failed' }; page.render();
  assert.equal(page.loads.length, 2);
});

test('support records open their own conversation even when replies are managed in the inbox', () => {
  const page = screen(); let opened = null;
  const props = { readOnlyReplies: true, onOpenConversation: id => { opened = id; } };
  page.render(props);
  page.query.state = 'idle';
  page.query.data = { requests: [{ id: 'request-123', type: 'SUPPORT', status: 'REVIEWING', createdAt: '2026-11-24T12:00:00Z', customerId: 'gid://shopify/Customer/1', payload: { message: 'Hello' } }] };
  const tree = page.render(props);
  const find = node => { if (!node || typeof node !== 'object') return null; if (node.type === 'Button' && node.props.children.includes('대화 내역 보기 · 답변하기')) return node; for (const child of node.props?.children?.flat(Infinity) || []) { const found = find(child); if (found) return found; } return null; };
  const button = find(tree); assert.ok(button); button.props.onClick(); assert.equal(opened, 'request-123');
});

test('a failed inquiry load shows the error without claiming the list is empty', () => {
  const page = screen(); page.render();
  page.query.state = 'idle'; page.query.data = { requests: [], error: '불러오지 못했습니다.' };
  const tree = page.render();
  const types = [];
  const visit = node => { if (!node || typeof node !== 'object') return; types.push(node.type); for (const child of node.props?.children?.flat(Infinity) || []) visit(child); };
  visit(tree);
  assert.ok(types.includes('Banner'));
  assert.ok(!types.includes('EmptyState'));
});

test('changing search hides previous page while the new filter is pending', () => {
  const page = screen(); page.render();
  page.query.state = 'idle'; page.query.data = { requests: [{ id:'old', type:'SUPPORT', payload:{} }], nextCursor:'old-cursor' };
  page.render();
  page.state[1] = 'new search';
  const tree = page.render(); const types=[];
  const visit=node=>{if(!node || typeof node!=='object')return;types.push(node.type);for(const child of node.props?.children?.flat(Infinity)||[])visit(child);};visit(tree);
  assert.ok(types.includes('Spinner'));
  assert.ok(!types.includes('EmptyState'));
});
