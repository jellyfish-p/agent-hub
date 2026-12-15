import { useLayoutEffect, useState } from 'react';
import { refreshSelection, selectionFor, type Selection } from './agentSelection';
import type { Attachment, Catalog, Job, Tab } from './types';

type MentionMode = 'auto' | 'direct' | 'reference';
export type DirectPick = { target: string; agentHint: string; selection: Selection };
type Draft = {
  prompt: string;
  attachments: Attachment[];
  selection?: Selection;
  mentionMode: MentionMode;
  directPick?: DirectPick;
};
type Notebook = { tab: Tab; job?: Job; shell?: Job; drafts: Map<string, Draft> };
export type WorkspaceMemory = Map<string, Notebook>;

// /swarm launches a team for one request. Reopening a job must not launch another.
function followUp(catalog: Catalog, job?: Job) {
  return selectionFor(catalog, job?.agent, job && { ...job, swarm: false });
}

// Owned by a single login. Unmounting an inactive device stops log reads and
// invalidates uploads without persisting a message or a File to browser storage.
export function useDrafts(memory: WorkspaceMemory, target: string, tab: Tab, catalog?: Catalog) {
  const [book] = useState<Notebook>(() => memory.get(target) ?? { tab: 'agent', drafts: new Map() });
  const [shell, setShell] = useState(book.shell);
  const [job, setJob] = useState(book.job);
  const key = job?.id ?? '';
  const saved = book.drafts.get(key);
  const [prompt, setPrompt] = useState(saved?.prompt ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>(saved?.attachments ?? []);
  const [mentionMode, setMentionMode] = useState<MentionMode>(saved?.mentionMode ?? 'auto');
  const [directPick, setDirectPick] = useState(saved?.directPick);
  const [selection, setSelection] = useState<Selection | undefined>(
    () => saved?.selection ?? (catalog ? followUp(catalog, job) : undefined),
  );

  useLayoutEffect(() => {
    if (catalog)
      setSelection((prev) => (prev ? refreshSelection(catalog, prev) : followUp(catalog, job)));
  }, [catalog, job]);

  useLayoutEffect(() => {
    memory.set(target, book);
    book.tab = tab;
    book.shell = shell;
    book.job = job;
    if (prompt || attachments.length || !key)
      book.drafts.set(key, {
        prompt,
        attachments,
        selection: !key && selection ? { ...selection, permission: undefined } : selection,
        mentionMode,
        directPick: directPick && {
          ...directPick,
          selection: { ...directPick.selection, permission: undefined },
        },
      });
    else book.drafts.delete(key);
  }, [
    memory,
    target,
    book,
    tab,
    shell,
    job,
    key,
    prompt,
    attachments,
    selection,
    mentionMode,
    directPick,
  ]);

  function clearDraft() {
    book.drafts.delete(key);
    setPrompt('');
    setAttachments([]);
    setMentionMode('auto');
    setDirectPick(undefined);
  }

  function openJob(next?: Job) {
    const draft = book.drafts.get(next?.id ?? '');
    setJob(next);
    setPrompt(draft?.prompt ?? '');
    setAttachments(draft?.attachments ?? []);
    setMentionMode(draft?.mentionMode ?? 'auto');
    setDirectPick(draft?.directPick);
    // A deep link can resolve before the catalog. Wait for its permission
    // modes before restoring the selection from the task.
    if (!catalog) setSelection(draft?.selection);
    else if (draft?.selection) setSelection(refreshSelection(catalog, draft.selection));
    else if (next) setSelection(followUp(catalog, next));
    else
      setSelection(
        selectionFor(catalog, selection?.agent, { ...selection, permission: undefined, swarm: false }),
      );
  }
  return {
    shell,
    setShell,
    job,
    setJob,
    prompt,
    setPrompt,
    attachments,
    setAttachments,
    mentionMode,
    setMentionMode,
    directPick,
    setDirectPick,
    selection,
    setSelection,
    clearDraft,
    openJob,
  };
}
