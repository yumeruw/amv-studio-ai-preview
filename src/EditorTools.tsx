import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useInterfaceText, useLocale } from './LocaleProvider';
import { bindShortcut, editorShortcuts, filterEditorShortcuts, getShortcuts, searchKey, shortcutSignature, subscribeShortcuts, type EditorCommand } from './editorShortcuts';
import './EditorTools.css';

export type Command = { label: string; group: string; detail?: string; terms?: string; shortcut?: string; disabled?: boolean; onSelect: () => void };
type Close = { close: () => void };
export function ToolDialog({ title, children, close }: Close & { title: string; children: ReactNode }) {
  const ui = useInterfaceText();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector<HTMLInputElement>('input')?.focus();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="studio-tools" onCancel={e => { e.preventDefault(); close(); }}
    onKeyDown={e => e.stopPropagation()} onClick={e => {
      if (e.target !== dialog.current) return;
      const rect = dialog.current!.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) close();
    }} aria-label={title}>
    <header><h2>{title}</h2><button className="tools-close" type="button" onClick={close} aria-label={ui('close')}>×</button></header>
    {children}
  </dialog>;
}

export function CommandPalette({ items, close, placeholder }: Close & { items: Command[]; placeholder?: string }) {
  const ui = useInterfaceText();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const title = ui('findCommand');
  const normalized = searchKey(query);
  const words = normalized.split(/\s+/);
  const matches = items.filter(item => {
    if (!normalized) return true;
    const haystack = searchKey([item.label, item.group, item.detail, item.terms, item.shortcut].join(' '));
    return words.every(w => haystack.includes(w));
  }).sort((a, b) => Number(!!a.disabled) - Number(!!b.disabled) ||
    Number(searchKey(b.label).startsWith(normalized)) - Number(searchKey(a.label).startsWith(normalized)));
  const available = matches.filter(item => !item.disabled);
  const results = normalized || expanded ? matches : available.slice(0, 7);
  const enabledCount = Math.min(available.length, results.length);
  const selected = Math.min(cursor, enabledCount - 1);
  const run = (item?: Command) => {
    if (!item || item.disabled) return;
    close();
    item.onSelect();
  };
  useLayoutEffect(() => {
    document.getElementById('palette-' + selected)?.scrollIntoView({ block: 'nearest' });
  }, [selected, query, expanded]);
  return <ToolDialog title={title} close={close}>
    <input type="text" role="combobox" aria-expanded="true" aria-controls="palette-results" aria-label={title}
      aria-activedescendant={selected >= 0 ? 'palette-' + selected : undefined}
      placeholder={placeholder ?? ui('findCommandHint')}
      value={query} onChange={e => { setCursor(0); setExpanded(false); setQuery(e.target.value); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing || !enabledCount) return;
        if (e.key === 'Enter') { e.preventDefault(); run(results[selected]); }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setCursor((selected + (e.key === 'ArrowDown' ? 1 : -1) + enabledCount) % enabledCount);
        }
      }} />
    <div role="listbox" id="palette-results" className="tools-list">
      {results.map((item, index) => <button type="button" className="palette-item" key={item.group + item.label + index}
        role="option" aria-selected={selected === index} id={'palette-' + index}
        onClick={() => run(item)} disabled={item.disabled}>
        <small>{item.group}</small><span>{item.label}{item.detail && <em title={item.detail}>{item.detail}</em>}</span>{item.shortcut && <kbd>{item.shortcut}</kbd>}
      </button>)}
      {!results.length && <p>{ui('noCommand')}</p>}
    </div>
    <footer>{ui('chooseCommand')}
      {!normalized && matches.length > Math.min(available.length, 7) && <button type="button" aria-expanded={expanded}
        aria-controls="palette-results" onClick={event => {
          setCursor(0);
          setExpanded(!expanded);
          event.currentTarget.closest('dialog')?.querySelector('input')?.focus();
        }}>{expanded ? ui('quickCommands') : ui('allCommands', { count: matches.length })}</button>}
    </footer>
  </ToolDialog>;
}

export function ShortcutEditor({ close }: Close) {
  const { locale } = useLocale();
  const ui = useInterfaceText();
  const [query, setQuery] = useState('');
  const [record, setRecord] = useState<EditorCommand>();
  const [message, setMessage] = useState('');
  const changed = useSyncExternalStore(subscribeShortcuts, getShortcuts);
  const entries = filterEditorShortcuts(query, locale);
  const apply = useCallback((id?: EditorCommand, key?: string) => {
    const error = bindShortcut(id, key);
    if (error === 'invalid') return setMessage(ui('unavailableKey'));
    if (error && error !== 'storage') {
      const owner = editorShortcuts(locale).find(s => s.id === error);
      return setMessage((ui('shortcutTaken')) + owner?.command);
    }
    setMessage(error === 'storage' ? (ui('sessionShortcut')) : '');
    setRecord(undefined);
  }, [locale, ui]);
  useEffect(() => {
    if (!record) return;
    const hear = (event: KeyboardEvent) => {
      if (event.key === 'Tab') { setRecord(undefined); return; }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || ['Shift', 'Alt', 'Control', 'Meta'].includes(event.key)) return;
      if (event.key === 'Escape') { setMessage(''); setRecord(undefined); return; }
      apply(record, shortcutSignature(event));
    };
    window.addEventListener('keydown', hear, true);
    return () => window.removeEventListener('keydown', hear, true);
  }, [record, apply]);
  return <ToolDialog title={ui('keyboardShortcuts')} close={close}>
    <input type="search" aria-label={ui('shortcutSearchLabel')} value={query} placeholder={ui('shortcutSearch')}
      onFocus={() => setRecord(undefined)} onChange={event => setQuery(event.target.value)} />
    <div className="tools-list">
      {entries.map(({ category, command, keys, id }, i) => <div key={id}>
        {entries[i-1]?.category !== category && <h3>{category}</h3>}
        <div className="shortcut-action"><span>{command}</span>
          {changed[id] && <button type="button" aria-label={(ui('resetShortcut')) + command} onClick={() => apply(id)}>↺</button>}
          <button type="button" aria-label={command} aria-pressed={record === id} disabled={id === 'escape'}
            onClick={() => { setMessage(''); setRecord(record === id ? undefined : id); }}>
            {record === id ? ui('shortcutCapture') : keys}
          </button>
        </div>
      </div>)}
      {!entries.length && <p>{ui('shortcutSearchEmpty')}</p>}
    </div>
    <footer><span role="status">{message || (ui('shortcutExplain'))}</span>
      <button type="button" onClick={() => apply()} disabled={!Object.keys(changed).length}>{ui('shortcutResetAll')}</button>
    </footer>
  </ToolDialog>;
}
