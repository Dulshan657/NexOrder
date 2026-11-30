import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardCheck, FileWarning, PackageSearch, RotateCcw } from 'lucide-react';
import { useOfficeDifferences, useResolveOfficeDifference } from '../../hooks/queries/useOfficeDifferences';
import { toOfficeDifferences, type OfficeRow } from '../../lib/officeDifferences';
import { useToastActions } from '../../hooks/useToasts';
import { ADMIN_TAB_LABELS } from '../../lib/adminTabUrl';
import { PageFrame } from '../ui/PageFrame';
import { PageHeader } from '../ui/PageHeader';
import { PageTabs } from '../ui/PageTabs';

// NX-0053: what the office must follow up after picking. A pick difference (an
// imported line shipped short, or more found on a shelf than the system showed)
// and an invoice changed in QuickBooks after picking started. "Mark done" only
// records that the office dealt with it; stock and the order are unchanged.

type Tab = 'todo' | 'done';

const formatWhen = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
};

const DoneForm: React.FC<{ row: OfficeRow; onCancel: () => void }> = ({ row, onCancel }) => {
  const [note, setNote] = useState('');
  const resolve = useResolveOfficeDifference();
  const { addToast } = useToastActions();
  const inputId = `office-note-${row.key}`;
  // Only a pick difference keeps a note; an invoice flag has nowhere to store one.
  const takesNote = row.resolve.kind === 'pick';
  const firstRef = useRef<HTMLInputElement & HTMLButtonElement>(null);
  useEffect(() => { firstRef.current?.focus(); }, []);

  const submit = () => {
    const trimmed = note.trim();
    const input = row.resolve.kind === 'pick' && trimmed ? { ...row.resolve, note: trimmed } : row.resolve;
    resolve.mutate(input, {
      onSuccess: () => addToast(`${row.reference} marked done`, 'success'),
      onError: (err) => addToast(err instanceof Error ? err.message : 'Could not mark it done, try again.', 'error'),
    });
  };

  return (
    <div className="mt-3 flex flex-col sm:flex-row sm:items-end gap-2">
      {takesNote ? (
      <div className="flex-1">
        <label htmlFor={inputId} className="block text-xs text-stone-600 mb-1">Note (optional)</label>
        <input
          ref={firstRef}
          id={inputId}
          aria-label="Note (optional)"
          type="text"
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="e.g. Credit raised in QuickBooks"
          className="w-full px-3 py-2 bg-white border border-stone-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-nexgen-blue/30 focus:border-nexgen-blue"
        />
      </div>
      ) : (
        <p className="flex-1 text-sm text-stone-600">Mark this changed invoice as dealt with?</p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-2 text-sm rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50"
        >
          Cancel
        </button>
        <button
          ref={takesNote ? undefined : firstRef}
          type="button"
          onClick={submit}
          disabled={resolve.isPending}
          className="px-3 py-2 text-sm rounded-lg bg-nexgen-blue text-white hover:bg-nexgen-blue-dark disabled:opacity-60"
        >
          {resolve.isPending ? 'Saving…' : 'Confirm'}
        </button>
      </div>
    </div>
  );
};

const DifferenceCard: React.FC<{ row: OfficeRow; canResolve: boolean }> = ({ row, canResolve }) => {
  const [resolving, setResolving] = useState(false);
  const Icon = row.kind === 'pick' ? PackageSearch : FileWarning;
  return (
    <li className="p-4">
      <div className="flex items-start gap-3">
        <Icon className="w-5 h-5 mt-0.5 shrink-0 text-stone-400" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono text-sm font-medium text-stone-900">{row.reference}</span>
            <span className="text-sm text-stone-600">{row.customer}</span>
            <span className="text-xs text-stone-500">
              {row.kind === 'pick'
                ? `Pick difference · ${formatWhen(row.when)}`
                : `Invoice changed after picking · imported ${formatWhen(row.when)}`}
            </span>
          </div>
          {row.product && <p className="mt-1 text-sm text-stone-700">{row.product}</p>}
          <ul className="mt-1 space-y-0.5">
            {row.lines.map((line, i) => (
              <li key={i} className="text-sm text-stone-900">{line}</li>
            ))}
          </ul>
          {row.recount && (
            <span className="mt-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-800">
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              {row.recount.bin ? `Recount ${row.recount.bin}` : 'Recount the location'}
            </span>
          )}
          {row.resolvedAt && (
            <p className="mt-2 text-xs text-stone-500">Done {formatWhen(row.resolvedAt)}</p>
          )}
          {row.resolvedAt && row.note && <p className="mt-1 text-sm text-stone-600">{row.note}</p>}
          {canResolve && resolving && <DoneForm row={row} onCancel={() => setResolving(false)} />}
        </div>
        {canResolve && !resolving && (
          <button
            type="button"
            onClick={() => setResolving(true)}
            aria-label={`Mark ${row.reference} ${row.kind === 'pick' ? 'pick difference' : 'invoice change'} done`}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-50"
          >
            <ClipboardCheck className="w-4 h-4" aria-hidden="true" />
            Mark done
          </button>
        )}
      </div>
    </li>
  );
};

const OfficeDifferencesView: React.FC = () => {
  const { data, isLoading, isError } = useOfficeDifferences();
  const [tab, setTab] = useState<Tab>('todo');
  const { todo, done } = useMemo(
    () => toOfficeDifferences(data ?? { picks: [], invoices: [] }),
    [data],
  );
  const rows = tab === 'todo' ? todo : done;

  return (
    <PageFrame>
      <PageHeader
        title={ADMIN_TAB_LABELS.Differences}
        description="Short picks, extra stock found, and invoices changed after picking. Amend QuickBooks or recount, then mark it done."
      />

      <PageTabs
        ariaLabel="Differences"
        tabs={[
          { id: 'todo' as const, label: 'To do', badge: todo.length },
          { id: 'done' as const, label: 'Done' },
        ]}
        activeId={tab}
        onChange={setTab}
      />

      {isLoading ? (
        <div className="glass-card rounded-xl divide-y divide-stone-100">
          {[0, 1, 2].map((i) => <div key={i} className="h-20 animate-pulse bg-stone-100/60" />)}
        </div>
      ) : isError ? (
        <div className="glass-card rounded-xl p-8 text-center">
          <p className="text-sm text-red-600">Couldn't load the differences.</p>
          <p className="text-xs text-stone-500 mt-1">Check your connection and try again.</p>
        </div>
      ) : rows.length === 0 ? (
        <div className="glass-card rounded-xl p-10 text-center">
          <ClipboardCheck className="w-9 h-9 text-stone-300 mx-auto mb-3" aria-hidden="true" />
          <p className="text-sm text-stone-600">{tab === 'todo' ? 'Nothing to follow up' : 'Nothing done in the last 30 days'}</p>
        </div>
      ) : (
        <ul className="glass-card rounded-xl divide-y divide-stone-100">
          {rows.map((row) => <DifferenceCard key={row.key} row={row} canResolve={tab === 'todo'} />)}
        </ul>
      )}
    </PageFrame>
  );
};

export default OfficeDifferencesView;
