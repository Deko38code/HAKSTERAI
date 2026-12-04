import React, { useState } from 'react';
import { useKeyboard } from '@opentui/react';
import { TextAttributes } from '@opentui/core';
import HeroLogo from './HeroLogo.jsx';
import { hasSecret, secretsFilePath } from '../utils/secrets.js';

/* SecretPrompt — paste an API key into `~/.secrets.env` without leaving the TUI.
 *
 * Owner, 2026-12-04: "just build in our cli a prompt to show for our keys
 * secrets etc". `~/bin/secret-add` needs a real terminal for its hidden prompt,
 * so from a dashboard shell it only ever answered "no terminal on stdin". This
 * window is the same intake, inside the CLI, writing the same file in the same
 * format and mode 600.
 *
 * Two fields, in this order:
 *   1. NAME — visible. It is an env-var name, not a secret, and seeing it is how
 *      a typo (`ALPACA_API_KEYT`) gets caught before it is saved under a name
 *      nothing reads. Uppercased as typed, because that is the convention every
 *      lane looks for, and shown exactly as it will be written.
 *   2. VALUE — masked. It is never echoed, never counted into a notice, never
 *      returned anywhere. Only its length is shown while typing, which is how
 *      the owner knows a keystroke landed.
 *
 * An existing name is not overwritten silently: the window stops at a confirm
 * step first, matching `secret-add`'s refusal. `initialName` lets
 * `/secret ALPACA_API_KEY` skip straight to the value field.
 */
export default function SecretPrompt({ width = 60, initialName = '', onSave, onCancel }) {
  const startName = String(initialName || '').trim().toUpperCase();
  const file = secretsFilePath();
  const [name, setName] = useState(startName);
  const [value, setValue] = useState('');
  const [stage, setStage] = useState(startName ? 'value' : 'name');
  const [error, setError] = useState('');
  // The prefilled name has to be checked at mount too, or `/secret EXISTING_KEY`
  // would skip the confirm step and overwrite without asking.
  const [exists, setExists] = useState(startName ? hasSecret(startName, file) : false);

  const w = Math.max(24, Number(width) || 60);
  const inner = Math.max(8, w - 4);

  const submitName = (raw) => {
    const n = String(raw || '').trim().toUpperCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) {
      setError('name must be letters, digits and underscore — and start with a letter');
      return;
    }
    setName(n);
    setError('');
    // Ask the file, not a cached flag: the file is the truth, and the owner may
    // have run `secret-add` in another window a second ago.
    setExists(hasSecret(n, file));
    setStage('value');
  };

  const save = (n, v) => {
    const clean = String(v || '').replace(/[\r\n]+$/, '');
    if (!clean) { setError('nothing typed — enter does nothing'); return; }
    onSave(n, clean);
  };

  useKeyboard((key) => {
    if (key.ctrl && key.name === 'c') return; // App owns Ctrl+C
    const kname = key.name ? String(key.name) : '';
    if (kname === 'escape') { onCancel(); return; }

    if (kname === 'return') {
      if (stage === 'name') { submitName(name); return; }
      if (stage === 'value') {
        const clean = String(value || '').replace(/[\r\n]+$/, '');
        if (!clean) { setError('nothing typed — enter does nothing'); return; }
        if (exists) { setError(''); setStage('confirm'); return; }
        save(name, clean);
        return;
      }
      // confirm — enter overwrites the existing name; the owner has now said so
      // twice (a name that already exists, then this keypress).
      save(name, value);
      return;
    }

    if (kname === 'backspace' || kname === 'delete') {
      if (error) setError('');
      if (stage === 'confirm') { setStage('value'); return; }
      if (stage === 'name') setName((v) => v.slice(0, -1));
      else setValue((v) => v.slice(0, -1));
      return;
    }

    // A pasted value can arrive as one sequence rather than N keypresses; take
    // it whole and strip only its trailing newline, as the shell script does.
    const seq = typeof key.sequence === 'string' ? key.sequence : '';
    const pasted = seq.length > 1 && !key.ctrl && !key.meta && !/[\r\n\t]/.test(seq) ? seq : '';

    if (stage === 'confirm') {
      // Only two answers here; anything else is ignored rather than typed into
      // a field that is not visible.
      return;
    }

    if (pasted) {
      if (stage === 'name') setName((v) => (v + pasted).toUpperCase().replace(/[^A-Z0-9_]/g, ''));
      else setValue((v) => v + pasted.replace(/[\r\n]+$/, ''));
      return;
    }

    if (kname.length === 1) {
      if (error) setError('');
      if (stage === 'name') {
        if (!/[A-Za-z0-9_]/.test(kname)) return;
        setName((v) => (v + kname).toUpperCase());
      } else {
        setValue((v) => v + kname);
      }
    }
  });

  return (
    <box
      style={{
        width: w,
        flexDirection: 'column',
        border: true,
        borderStyle: 'rounded',
        borderColor: 'yellow',
        paddingLeft: 1,
        paddingRight: 1,
        flexShrink: 0,
      }}
    >
      <HeroLogo width={inner} subtitle="api key · hidden" />

      {stage === 'name' ? (
        <box style={{ width: inner, flexDirection: 'row' }}>
          <text fg="yellow" attributes={TextAttributes.BOLD}>{'name     '}</text>
          <text fg={name ? 'white' : 'gray'}>
            {name || 'ENV_VAR_NAME'}
          </text>
          {name ? <text fg="gray">{`  ${name.length} chars`}</text> : null}
        </box>
      ) : (
        <box style={{ width: inner, flexDirection: 'row' }}>
          <text fg="yellow" attributes={TextAttributes.BOLD}>{'name     '}</text>
          <text fg="white">{name}</text>
          <text fg={exists ? 'yellow' : 'gray'}>{exists ? '  · exists — will ask first' : '  · new'}</text>
        </box>
      )}

      {stage !== 'name' ? (
        <box style={{ width: inner, flexDirection: 'row' }}>
          <text fg="yellow" attributes={TextAttributes.BOLD}>{'value    '}</text>
          <text fg={value ? 'white' : 'gray'}>
            {value ? '*'.repeat(value.length) : 'typed hidden, never echoed'}
          </text>
          {value ? <text fg="gray">{`  ${value.length} chars`}</text> : null}
        </box>
      ) : null}

      {stage === 'confirm' ? (
        <text fg="yellow">{`${name} is already in ${file} — enter overwrites it · esc cancels`}</text>
      ) : null}

      {error ? <text fg="red">{error}</text> : null}

      <text fg="gray">
        {stage === 'name'
          ? 'enter continues · esc cancels · letters, digits, underscore'
          : stage === 'value'
            ? `enter saves · esc cancels · writes ${file} (mode 600)`
            : 'enter overwrites · esc cancels · nothing is written until you choose'}
      </text>
    </box>
  );
}
