import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { refreshSelection, selectionFor, type Selection } from './agentSelection';
import { defaultControlDraft, persistedFreshControlDraft, type ControlDraft } from './control';
import type { Attachment, Catalog, Conversation, HistorySource, Job, Tab } from './types';

type MentionMode = 'auto' | 'direct' | 'reference';
export type DirectPick = { target: string; agentHint: string; selection: Selection };
export type RailView = 'conversations' | 'tasks';
type Draft = {
  prompt: string;
  attachments: Attachment[];
  selection?: Selection;
  mentionMode: MentionMode;
  directPick?: DirectPick;
  controlDraft?: ControlDraft;
};
type Notebook = {
  tab: Tab;
  job?: Job;
  shell?: Job;
  workspace?: string;
  nativeConv?: Conversation;
  historySource: HistorySource;
  railView: RailView;
  drafts: Map<string, Draft>;
};
export type WorkspaceMemory = Map<string, Notebook>;

// /swarm launches a team for one request. Reopening a job must not launch another.
function followUp(catalog: Catalog, job?: Job) {
  return selectionFor(catalog, job?.agent, job && { ...job, swarm: false });
}

export function nativeSelection(
  catalog: Catalog,
  conv: Conversation,
  override?: { model?: string; effort?: string },
) {
  const modes = catalog.agents[conv.source]?.permission_modes ?? [];
  const isRawCodex = conv.source === 'codex';
  const base = selectionFor(catalog, conv.source, {
    model: override?.model ?? conv.model,
    effort: override?.effort ?? conv.effort,
    ...(isRawCodex && modes.includes('read-only') ? { permission: 'read-only' } : {}),
  });
  // Raw Codex native history has unknown original permission; never default to ask/full.
  if (isRawCodex && !modes.includes('read-only')) {
    return { ...base, permission: undefined };
  }
  return base;
}

export function freshDraftKey(workspace?: string, defaultProject?: string) {
  if (!workspace || (defaultProject && workspace === defaultProject)) return '';
  return 'ws:' + workspace;
}

export function nativeDraftKey(conv: Pick<Conversation, 'workspace' | 'source' | 'id'>) {
  return `native:${conv.workspace}\0${conv.source}\0${conv.id}`;
}

function draftKeyFor(
  workspace: string | undefined,
  defaultProject: string | undefined,
  job?: Job,
  nativeConv?: Conversation,
) {
  if (job) return job.id;
  if (nativeConv) return nativeDraftKey(nativeConv);
  return freshDraftKey(workspace, defaultProject);
}

// Owned by a single login. Unmounting an inactive device stops log reads and
// invalidates uploads without persisting a message or a File to browser storage.
export function useDrafts(memory: WorkspaceMemory, target: string, tab: Tab, catalog?: Catalog) {
  const [book] = useState<Notebook>(
    () =>
      memory.get(target) ?? {
        tab: 'agent',
        historySource: 'hub',
        railView: 'conversations',
        drafts: new Map(),
      },
  );
  const defaultProject = catalog?.project;
  const [workspace, setWorkspaceState] = useState<string | undefined>(book.workspace);
  const [shell, setShell] = useState(book.shell);
  const [job, setJob] = useState(book.job);
  const [nativeConv, setNativeConv] = useState<Conversation | undefined>(book.nativeConv);
  const [historySource, setHistorySource] = useState<HistorySource>(book.historySource);
  const [railView, setRailView] = useState<RailView>(book.railView);

  const effectiveWorkspace = workspace || defaultProject || '';
  const key = draftKeyFor(effectiveWorkspace, defaultProject, job, nativeConv);
  const isFresh = !job && !nativeConv;
  const saved = book.drafts.get(key);
  const [prompt, setPrompt] = useState(saved?.prompt ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>(saved?.attachments ?? []);
  const [mentionMode, setMentionMode] = useState<MentionMode>(saved?.mentionMode ?? 'auto');
  const [directPick, setDirectPick] = useState<DirectPick | undefined>(saved?.directPick);
  const [controlDraft, setControlDraft] = useState<ControlDraft>(
    () => saved?.controlDraft ?? defaultControlDraft(),
  );
  const [selection, setSelectionState] = useState<Selection | undefined>(() => {
    if (saved?.selection) return saved.selection;
    if (!catalog) return undefined;
    if (nativeConv) return nativeSelection(catalog, nativeConv);
    return followUp(catalog, job);
  });
  const nativeTouched = useRef(false);

  const setSelection = useCallback(
    (next: Selection | ((prev: Selection | undefined) => Selection | undefined)) => {
      nativeTouched.current = true;
      setSelectionState(next);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!catalog) return;
    setSelectionState((prev) => {
      if (nativeConv) {
        if (prev && prev.agent === nativeConv.source) return refreshSelection(catalog, prev);
        return nativeSelection(catalog, nativeConv);
      }
      return prev ? refreshSelection(catalog, prev) : followUp(catalog, job);
    });
  }, [catalog, job, nativeConv]);

  useLayoutEffect(() => {
    memory.set(target, book);
    book.tab = tab;
    book.shell = shell;
    book.job = job;
    book.workspace = workspace;
    book.nativeConv = nativeConv;
    book.historySource = historySource;
    book.railView = railView;
    if (prompt || attachments.length || isFresh) {
      book.drafts.set(key, {
        prompt,
        attachments,
        selection: isFresh && selection ? { ...selection, permission: undefined } : selection,
        mentionMode,
        directPick: directPick && {
          ...directPick,
          selection: { ...directPick.selection, permission: undefined },
        },
        // Never carry elevated YOLO mode or full cross-directory scope implicitly across draft switches.
        controlDraft: isFresh ? persistedFreshControlDraft(controlDraft) : undefined,
      });
    } else {
      book.drafts.delete(key);
    }
  }, [
    memory,
    target,
    book,
    tab,
    shell,
    job,
    workspace,
    nativeConv,
    historySource,
    railView,
    key,
    isFresh,
    prompt,
    attachments,
    selection,
    mentionMode,
    directPick,
    controlDraft,
  ]);

  function clearDraft() {
    book.drafts.delete(key);
    setPrompt('');
    setAttachments([]);
    setMentionMode('auto');
    setDirectPick(undefined);
  }

  function applyDraft(nextKey: string, nextSelection: Selection | undefined) {
    const draft = book.drafts.get(nextKey);
    setPrompt(draft?.prompt ?? '');
    setAttachments(draft?.attachments ?? []);
    setMentionMode(draft?.mentionMode ?? 'auto');
    setDirectPick(draft?.directPick);
    setControlDraft(draft?.controlDraft ?? defaultControlDraft());
    setSelectionState(nextSelection);
  }

  function openJob(next?: Job) {
    nativeTouched.current = false;
    setNativeConv(undefined);
    const nextWs = next ? (next.workspace ?? defaultProject) : workspace;
    if (next && nextWs !== workspace) setWorkspaceState(nextWs);
    setJob(next);
    const nextKey = next ? next.id : freshDraftKey(nextWs || defaultProject, defaultProject);
    const draft = book.drafts.get(nextKey);
    // A deep link can resolve before the catalog. Wait for its permission
    // modes before restoring the selection from the task.
    let nextSelection: Selection | undefined;
    if (!catalog) nextSelection = draft?.selection;
    else if (draft?.selection) nextSelection = refreshSelection(catalog, draft.selection);
    else if (next) nextSelection = followUp(catalog, next);
    else
      nextSelection = selectionFor(catalog, selection?.agent, {
        ...selection,
        permission: undefined,
        swarm: false,
      });
    applyDraft(nextKey, nextSelection);
  }

  function openNative(conv: Conversation) {
    nativeTouched.current = false;
    setJob(undefined);
    setNativeConv(conv);
    if (conv.workspace && conv.workspace !== workspace) setWorkspaceState(conv.workspace);
    const nextKey = nativeDraftKey(conv);
    const draft = book.drafts.get(nextKey);
    let nextSelection: Selection | undefined;
    if (!catalog) nextSelection = draft?.selection;
    else if (draft?.selection && draft.selection.agent === conv.source)
      nextSelection = refreshSelection(catalog, draft.selection);
    else nextSelection = nativeSelection(catalog, conv);
    applyDraft(nextKey, nextSelection);
  }

  function seedNativeSelection(conv: Conversation, model?: string, effort?: string) {
    if (!catalog || nativeTouched.current) return;
    if (book.drafts.get(nativeDraftKey(conv))?.selection) return;
    if (!model && !effort) return;
    setSelectionState((prev) => {
      if (prev && prev.agent !== conv.source) return prev;
      return nativeSelection(catalog, conv, {
        model: model ?? conv.model,
        effort: effort ?? conv.effort,
      });
    });
  }

  function switchWorkspace(nextPath: string, options?: { clearJob?: boolean; clearShell?: boolean }) {
    nativeTouched.current = false;
    const normalized = defaultProject && nextPath === defaultProject ? defaultProject : nextPath;
    setWorkspaceState(normalized);
    setNativeConv(undefined);
    if (options?.clearJob !== false) setJob(undefined);
    if (options?.clearShell) setShell(undefined);
    const nextKey = freshDraftKey(normalized, defaultProject);
    const draft = book.drafts.get(nextKey);
    let nextSelection: Selection | undefined;
    if (!catalog) nextSelection = draft?.selection;
    else if (draft?.selection) nextSelection = refreshSelection(catalog, draft.selection);
    else
      nextSelection = selectionFor(catalog, selection?.agent, {
        ...selection,
        permission: undefined,
        swarm: false,
      });
    applyDraft(nextKey, nextSelection);
  }

  function syncWorkspace(nextPath?: string) {
    if (nextPath && nextPath !== workspace) setWorkspaceState(nextPath);
  }

  return {
    workspace: effectiveWorkspace,
    shell,
    setShell,
    job,
    setJob,
    nativeConv,
    setNativeConv,
    historySource,
    setHistorySource,
    railView,
    setRailView,
    prompt,
    setPrompt,
    attachments,
    setAttachments,
    mentionMode,
    setMentionMode,
    directPick,
    setDirectPick,
    controlDraft,
    setControlDraft,
    selection,
    setSelection,
    clearDraft,
    openJob,
    openNative,
    seedNativeSelection,
    switchWorkspace,
    syncWorkspace,
  };
}
