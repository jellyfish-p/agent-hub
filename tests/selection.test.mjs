import assert from 'node:assert/strict';
import test from 'node:test';
import {
  preferredEffort,
  quickSelection,
  resolveDevice,
  selectionFor,
} from '../dist/packages/protocol/jobs.js';

test('exact IDs win even when offline, and aliases must be unique across the whole fleet', () => {
  const devices = [
    { name: 'mac-a', alias: 'desk', online: true },
    { name: 'mac-b', alias: 'Studio', online: true },
    { name: 'desk', alias: 'STUDIO', online: false },
    { name: 'pc', alias: '书房 Laptop', online: true },
    { name: 'server', alias: '', online: true },
  ];
  assert.equal(resolveDevice(devices, ' desk ').name, 'desk');
  assert.equal(resolveDevice(devices, '书房 LAPTOP').name, 'pc');
  assert.throws(() => resolveDevice(devices, 'studio'), /Ambiguous.*mac-b.*desk/);
  for (const input of [' ', 'MAC-A', '书房', 'unknown'])
    assert.throws(() => resolveDevice(devices, input), /Unknown device/);
});

test('effort preference favors high, then usable lower or custom levels, including fixed models', () => {
  assert.equal(preferredEffort(['low', 'medium', 'high', 'max']), 'high');
  assert.equal(preferredEffort(['low', 'on', 'medium']), 'medium');
  assert.equal(preferredEffort(['none', 'on', 'low']), 'low');
  assert.equal(preferredEffort(['off', 'on']), 'on');
  assert.equal(preferredEffort(['persistent', 'none', 'off', 'deep']), 'deep');
  assert.equal(preferredEffort(['off']), 'off');
  assert.equal(preferredEffort([]), '');
});

const catalog = {
  project: 'project',
  commands: [],
  agents: {
    gemini: { models: [] },
    opencode: { models: ['default', '--invalid'] },
    codex: {
      models: ['default', 'main', 'fixed'],
      efforts: ['low', 'high'],
      model_efforts: { main: ['medium', 'high'], fixed: [] },
      permission_modes: ['full', 'ask'],
    },
    agy: {
      models: ['gemini-pro'],
      model_efforts: { 'gemini-pro': ['none', 'low', 'high'] },
      permission_modes: ['full', 'auto'],
    },
    claude: { models: ['sonnet'], efforts: ['low', 'high', 'xhigh'] },
    ollama: { models: ['local:latest'] },
  },
};

test('Web and quick defaults skip empty harnesses and invalid model IDs', () => {
  const expected = {
    agent: 'codex',
    model: 'main',
    effort: 'high',
    permission: 'ask',
    fromCatalog: true,
  };
  assert.deepEqual(selectionFor(catalog), expected);
  assert.deepEqual(quickSelection(catalog), expected);
  assert.throws(() => quickSelection(catalog, { agent: 'gemini' }), /No available model/);
  assert.throws(() => quickSelection(catalog, { agent: 'constructor' }), /Agent not installed/);
  assert.throws(() => quickSelection({ ...catalog, agents: {} }), /Agent not installed/);
});

test('quick dispatch uses safe starting permissions even when supplied a previous selection', () => {
  const previous = selectionFor(catalog, 'codex', { permission: 'full', effort: 'medium' });
  assert.equal(previous.permission, 'full');
  const next = quickSelection(catalog, previous);
  assert.equal(next.permission, 'ask');
  assert.equal(next.effort, 'medium');
  assert.equal(selectionFor(catalog, 'agy').permission, undefined);
  assert.equal(quickSelection(catalog, { agent: 'agy' }).permission, undefined);
});

test('agy variants select the base model and advertised effort without silently replacing conflicts', () => {
  assert.equal(quickSelection(catalog, { agent: 'agy' }).effort, 'high');
  const variant = { model: 'gemini-pro-low' };
  const selected = quickSelection(catalog, variant);
  assert.deepEqual(selected, selectionFor(catalog, 'agy', variant));
  assert.equal(selected.agent, 'agy');
  assert.equal(selected.model, 'gemini-pro');
  assert.equal(selected.effort, 'low');
  assert.throws(() => quickSelection(catalog, { ...variant, effort: 'high' }), /Unsupported effort/);
});

test('quick dispatch rejects incompatible explicit effort even when Web can choose a fallback', () => {
  assert.equal(selectionFor(catalog, 'codex', { effort: 'low' }).effort, 'high');
  assert.throws(() => quickSelection(catalog, { model: 'main', effort: 'low' }), /Unsupported effort/);
  assert.equal(quickSelection(catalog, { model: 'fixed' }).effort, '');
  assert.throws(() => quickSelection(catalog, { model: 'fixed', effort: 'high' }), /Unsupported effort/);
});

test('custom models require an explicit harness and respect model syntax and native limits', () => {
  const custom = { agent: 'codex', model: 'provider/custom:v1' };
  assert.equal(quickSelection(catalog, custom).fromCatalog, false);
  assert.equal(quickSelection(catalog, custom).effort, 'high');
  assert.throws(() => quickSelection(catalog, { model: custom.model }), /Specify an agent/);
  for (const model of ['', 'Default', '-flag', 'has space', 'a'.repeat(161)])
    assert.throws(() => quickSelection(catalog, { ...custom, model }), /Invalid model ID/);
  assert.throws(() => quickSelection(catalog, { ...custom, agent: 'ollama' }), /installed Ollama/);
  assert.equal(quickSelection(catalog, { model: 'local:latest' }).agent, 'ollama');
  const haiku = { agent: 'claude', model: 'claude-haiku-4-5' };
  assert.equal(quickSelection(catalog, haiku).effort, '');
  assert.throws(() => quickSelection(catalog, { ...haiku, effort: 'high' }), /Unsupported effort/);
});
