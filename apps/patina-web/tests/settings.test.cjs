const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');

const asset = name => readFileSync(`${__dirname}/../assets/${name}.js`, 'utf8');
const noop = () => {};

test('a hidden tab announces completion without a paint and not across reconnects', () => {
  const handlers = {};
  const node = {form:{}, querySelector:()=>null, querySelectorAll:()=>[], addEventListener:noop};
  const document = {title:'alpha', hidden:true, querySelector:()=>node, addEventListener:noop};
  const window = {piSettings:{values:{finishNotice:true}}, addEventListener:noop};
  class EventSource {
    addEventListener(name, fn) { handlers[name] = fn; }
    close() {}
  }
  const ctx = vm.createContext({window, document, EventSource, history:{}, location:{hash:''}, setInterval:noop,
    clearTimeout:noop, setTimeout:noop, cancelAnimationFrame:noop, requestAnimationFrame:()=>1});
  vm.runInContext(asset('app'), ctx);
  const turn = busy => handlers.turn({data:JSON.stringify({busy})});
  turn(false);
  assert.equal(document.title, 'alpha');
  turn(true);
  ctx.connect();
  turn(false);
  assert.equal(document.title, 'alpha');
  turn(true);
  turn(false);
  assert.equal(document.title, 'Done · alpha');
  document.title = 'alpha';
  window.piSettings.values.finishNotice = false;
  turn(true);
  turn(false);
  assert.equal(document.title, 'alpha');
});

test('changed starting size overrides saved count, preserving reading position', () => {
  const node = {querySelector:()=>node, addEventListener:noop};
  const values = {initialTurns:32};
  const Reader = vm.runInNewContext(asset('reader') + '\nReader', {
    window:{piSettings:{values}}, document:node, ResizeObserver:class {observe() {} disconnect() {}}
  });
  const original = new Reader('chat');
  Object.assign(original, {ready:true, count:64, anchor:{key:'message'}});
  original.save();
  assert.equal(new Reader('chat').count, 64);
  values.initialTurns = 128;
  const reopened = new Reader('chat');
  assert.equal(reopened.count, 128);
  assert.equal(reopened.saved.anchor.key, 'message');
});
