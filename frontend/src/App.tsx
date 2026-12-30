import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { createSpaceNote, createNote, db, deleteAttachment, deleteLibraryMetadata, exportBackup, markdownExport, migrateLegacyLibrary, newID, now, queue, queueLibrarySnapshot, readLibraryMetadata, restoreBackup, saveAttachment, saveNote, saveTopicMembership, updateAttachmentAlt, writeLibraryMetadata, type Attachment, type Note, type NoteMaterialLink, type NoteVerification, type Topic, type TopicMembership } from "./db";
import { authStatus, login, loginWithOIDC, logout, serverInfo, ServerSync } from "./sync";
import { clearSharedItems, readSharedItems, type SharedItem } from "./share";
import { ShareReview, sharedNoteText, type PendingShare } from "./ShareReview";
import { applyPWAUpdate, pwaUpdateEvent } from "./pwa";
import { CopyButton, MarkdownContent, copyReadingSelection, readingSelection, readingViewport, restoreReadingViewport, type SourceSelection, type SourceViewport } from "./MarkdownContent";
import { SpacesView } from "./SpacesView";
import { MarkdownEditor, type MarkdownEditorHandle } from "./MarkdownEditor";

type View = "recent" | "starred" | "all" | "topics" | "trash";
type SearchFilter = "all" | "images" | "conflicts";
type TimeFilter = "any" | "today" | "week" | "month";
type Route = { view: View; noteID?: string; topicID?: string };
type HomeDraft = { title?: string; content: string; topicID?: string; continuedFromID?: string; sourceURL?: string };
type EditDraft = { title: string; content: string };
type ToastState = { message: string; persistent?: boolean; actions?: Array<{ label: string; run: () => void }> };
type SyncErrorInfo = { message: string; at: string };

const homeDraftKey = "draft.home.v1";
const pendingSharesKey = "share.pending.v1";
const lastSyncSuccessKey = "sync.last-success.v1";
const lastSyncErrorKey = "sync.last-error.v1";
const captureMaxHeight = 320;

const viewPaths: Record<View, string> = { recent: "/", starred: "/starred", all: "/all", topics: "/spaces", trash: "/trash" };

function readRoute(pathname = window.location.pathname): Route {
  if (pathname === "/starred") return { view: "starred" };
  if (pathname === "/all") return { view: "all" };
  if (pathname === "/trash") return { view: "trash" };
  if (pathname === "/spaces" || pathname === "/topics") return { view: "topics" };
  const topicNoteMatch = pathname.match(/^\/(?:spaces|topics)\/([^/]+)\/notes\/([^/]+)\/?$/);
  if (topicNoteMatch) {
    try { return { view: "topics", topicID: decodeURIComponent(topicNoteMatch[1]), noteID: decodeURIComponent(topicNoteMatch[2]) }; }
    catch { return { view: "topics" }; }
  }
  const topicMatch = pathname.match(/^\/(?:spaces|topics)\/([^/]+)\/?$/);
  if (topicMatch) {
    try { return { view: "topics", topicID: decodeURIComponent(topicMatch[1]) }; }
    catch { return { view: "topics" }; }
  }
  const match = pathname.match(/^\/notes\/([^/]+)\/?$/);
  if (match) {
    try { return { view: "recent", noteID: decodeURIComponent(match[1]) }; }
    catch { return { view: "recent" }; }
  }
  return { view: "recent" };
}

function routePath(route: Route) {
  if (route.view === "topics" && route.topicID) return route.noteID ? `/spaces/${encodeURIComponent(route.topicID)}/notes/${encodeURIComponent(route.noteID)}` : `/spaces/${encodeURIComponent(route.topicID)}`;
  return route.noteID ? `/notes/${encodeURIComponent(route.noteID)}` : viewPaths[route.view];
}

export function App() {
  const initialRoute = useMemo(() => readRoute(), []);
  const [view, setView] = useState<View>(initialRoute.view);
  const [topicID, setTopicID] = useState<string | undefined>(initialRoute.topicID);
  const [query, setQuery] = useState("");
  const [searchFilter, setSearchFilter] = useState<SearchFilter>("all");
  const [timeFilter, setTimeFilter] = useState<TimeFilter>("any");
  const [searchSelection, setSearchSelection] = useState(0);
  const [draftTitle, setDraftTitle] = useState("");
  const [draft, setDraft] = useState("");
  const [draftTopicID, setDraftTopicID] = useState<string>();
  const [captureExpanded, setCaptureExpanded] = useState(false);
  const [captureModalOpen, setCaptureModalOpen] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [draftStatus, setDraftStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [suggestedSource, setSuggestedSource] = useState<string>();
  const [captureSource, setCaptureSource] = useState<string>();
  const [continuedFromID, setContinuedFromID] = useState<string>();
  const [pendingShares, setPendingShares] = useState<PendingShare[]>([]);
  const [shareReviewOpen, setShareReviewOpen] = useState(false);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [selectedID, setSelectedID] = useState<string | undefined>(initialRoute.noteID);
  const [editing, setEditing] = useState(false);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [accessToken, setAccessToken] = useState("");
  const [loginError, setLoginError] = useState(new URLSearchParams(window.location.search).has("auth_error") ? "登录未完成，请重试并使用服务器允许的账号。" : "");
  const [oidcEnabled, setOIDCEnabled] = useState(false);
  const [tokenLoginEnabled, setTokenLoginEnabled] = useState(false);
  const [showTokenLogin, setShowTokenLogin] = useState(false);
  const [syncStatus, setSyncStatus] = useState("本机保存；联网后自动同步。");
  const [lastSyncSuccess, setLastSyncSuccess] = useState<string>();
  const [lastSyncError, setLastSyncError] = useState<SyncErrorInfo>();
  const [serverVersion, setServerVersion] = useState("读取中…");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<ToastState>();
  const syncClient = useMemo(() => new ServerSync(), []);
  const backupInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const captureInput = useRef<HTMLTextAreaElement>(null);
  const draftSaveVersion = useRef(0);
  const shareInboxChecked = useRef(false);
  const loadedNotes = useLiveQuery(async () => (await db.notes.orderBy("updatedAt").reverse().toArray()), []);
  const notes = loadedNotes ?? [];
  const pendingSyncCount = useLiveQuery(() => db.events.count(), [], 0);
  const allAttachments = useLiveQuery(() => db.attachments.toArray(), [], []);
  const allSources = useLiveQuery(() => db.sources.toArray(), [], []);
  const allMaterialLinks = useLiveQuery(() => db.materialLinks.toArray(), [], []);
  const allVerifications = useLiveQuery(() => db.verifications.toArray(), [], []);
  const allTopics = useLiveQuery(() => db.topics.toArray(), [], []);
  const allTopicMemberships = useLiveQuery(() => db.topicMemberships.toArray(), [], []);
  const attachments = useLiveQuery(async () => selectedID ? db.attachments.where("noteId").equals(selectedID).toArray() : [], [selectedID], []);
  const selected = useMemo(() => notes.find(note => note.id === selectedID), [notes, selectedID]);
  const source = useLiveQuery(async () => selectedID ? db.sources.get(selectedID) : undefined, [selectedID]);

  useEffect(() => {
    void migrateLegacyLibrary().then(async () => {
      const savedDraft = await readLibraryMetadata<HomeDraft>(homeDraftKey);
      const savedPendingShares = await readLibraryMetadata<PendingShare[]>(pendingSharesKey);
      const savedSyncSuccess = await readLibraryMetadata<string>(lastSyncSuccessKey);
      const savedSyncError = await readLibraryMetadata<SyncErrorInfo>(lastSyncErrorKey);
      if (savedDraft) { setDraftTitle(savedDraft.title ?? ""); setDraft(savedDraft.content); setDraftTopicID(savedDraft.topicID); setContinuedFromID(savedDraft.continuedFromID); setCaptureSource(savedDraft.sourceURL); }
      if (Array.isArray(savedPendingShares) && savedPendingShares.length) setPendingShares(savedPendingShares);
      if (typeof savedSyncSuccess === "string") setLastSyncSuccess(savedSyncSuccess);
      if (savedSyncError?.message && savedSyncError.at) setLastSyncError(savedSyncError);
      setDraftLoaded(true); setDraftStatus("saved");
      try {
        const status = await authStatus();
        setAuthenticated(status.authenticated);
        setOIDCEnabled(status.oidcEnabled);
        setTokenLoginEnabled(status.tokenLoginEnabled);
        setShowTokenLogin(!status.oidcEnabled);
        if (!status.authenticated) localStorage.removeItem("thoughtglean.owner-authenticated");
        if (status.authenticated) localStorage.setItem("thoughtglean.owner-authenticated", "1");
      } catch {
        if (localStorage.getItem("thoughtglean.owner-authenticated") === "1") {
          setAuthenticated(true);
          setSyncStatus("离线使用；连接服务器后将自动同步。");
        }
      } finally { setAuthLoaded(true); }
    });
    void navigator.storage?.persist?.();
  }, []);
  useEffect(() => {
    if (!draftLoaded) return;
    const version = ++draftSaveVersion.current;
    setDraftStatus("saving");
    const timer = window.setTimeout(async () => {
      if (draftTitle || draft || continuedFromID || captureSource) await writeLibraryMetadata(homeDraftKey, { title: draftTitle || undefined, content: draft, topicID: draftTopicID, continuedFromID, sourceURL: captureSource } satisfies HomeDraft);
      else await deleteLibraryMetadata(homeDraftKey);
      if (draftSaveVersion.current === version) setDraftStatus("saved");
    }, 250);
    return () => clearTimeout(timer);
  }, [draftTitle, draft, draftTopicID, continuedFromID, captureSource, draftLoaded]);
  useEffect(() => {
    setSearchSelection(0);
  }, [query]);
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.isContentEditable || target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      if (event.key === "/") {
        event.preventDefault(); searchInput.current?.focus();
      } else if (!event.shiftKey && event.key.toLocaleLowerCase() === "n") {
        event.preventDefault(); document.querySelector<HTMLButtonElement>(".top-new")?.click();
      }
    };
    addEventListener("keydown", shortcut);
    return () => removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    if (!toast || toast.persistent) return;
    const timer = window.setTimeout(() => setToast(undefined), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const available = () => setToast({ message: "新版本已准备好", persistent: true, actions: [
      { label: "立即更新", run: applyPWAUpdate }, { label: "稍后", run: () => undefined },
    ] });
    addEventListener(pwaUpdateEvent, available);
    return () => removeEventListener(pwaUpdateEvent, available);
  }, []);
  useEffect(() => {
    const applyLocation = () => {
      const route = readRoute();
      setView(route.view); setTopicID(route.topicID); setSelectedID(route.noteID); setEditing(false);
    };
    addEventListener("popstate", applyLocation);
    const canonical = routePath(readRoute());
    if (canonical !== window.location.pathname) history.replaceState(null, "", canonical);
    return () => removeEventListener("popstate", applyLocation);
  }, []);
  useEffect(() => { if (selectedID) window.scrollTo({ top: 0, behavior: "auto" }); }, [selectedID]);
  useEffect(() => {
    const topic = allTopics.find(item => item.id === topicID && !item.deletedAt);
    document.title = selected ? `${selected.title} · 拾念` : topic ? `${topic.name} · 拾念` : `${viewTitles[view]} · 拾念`;
  }, [selected, view, topicID, allTopics]);
  useEffect(() => {
    const handler = () => { if (authenticated && document.visibilityState === "visible") void syncNow(); };
    addEventListener("online", handler); document.addEventListener("visibilitychange", handler);
    const timer = window.setInterval(() => { if (authenticated) void syncNow(); }, 60_000);
    return () => { removeEventListener("online", handler); document.removeEventListener("visibilitychange", handler); clearInterval(timer); };
  }, [authenticated]);
  useEffect(() => { if (authenticated) void syncNow(); }, [authenticated]);
  useEffect(() => {
    if (!authenticated || shareInboxChecked.current) return;
    shareInboxChecked.current = true;
    void readSharedItems().then(async items => { await importSharedItems(items); await clearSharedItems(); }).catch(() => { shareInboxChecked.current = false; });
  }, [authenticated]);

  useEffect(() => {
    if (!settingsOpen) return;
    setServerVersion("读取中…");
    void serverInfo().then(info => setServerVersion(info.version || "未知")).catch(() => setServerVersion("无法连接"));
  }, [settingsOpen]);

  const attachmentNoteIDs = new Set(allAttachments.map(item => item.noteId));
  const attachmentsByNote = useMemo(() => {
    const map = new Map<string, Attachment[]>();
    const sorted = [...allAttachments].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    for (const item of sorted) map.set(item.noteId, [...(map.get(item.noteId) ?? []), item]);
    return map;
  }, [allAttachments]);
  const sourceByNote = new Map(allSources.map(item => [item.noteId, item]));
  const noteByID = new Map(notes.map(note => [note.id, note]));
  const materialIDsByNote = new Map<string, Set<string>>();
  for (const link of allMaterialLinks) materialIDsByNote.set(link.noteId, new Set([...(materialIDsByNote.get(link.noteId) ?? []), link.materialId]));
  for (const note of notes) if (note.derivedFromId) materialIDsByNote.set(note.id, new Set([...(materialIDsByNote.get(note.id) ?? []), note.derivedFromId]));
  const verificationsByNote = new Map<string, NoteVerification[]>();
  for (const verification of allVerifications) verificationsByNote.set(verification.noteId, [...(verificationsByNote.get(verification.noteId) ?? []), verification]);
  const topics = allTopics.filter(topic => !topic.deletedAt).sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const selectedTopic = topics.find(topic => topic.id === topicID);
  const activeTopicMemberships = allTopicMemberships.filter(membership => !membership.deletedAt && notes.some(note => note.id === membership.noteId && !note.deletedAt));
  const topicMemberships = selectedTopic ? activeTopicMemberships.filter(membership => membership.topicId === selectedTopic.id) : [];
  const hiddenTopicIDs = new Set(topics.filter(topic => topic.hiddenFromDaily || topic.archivedAt).map(topic => topic.id));
  const hiddenNoteIDs = new Set(activeTopicMemberships.filter(item => hiddenTopicIDs.has(item.topicId)).map(item => item.noteId));
  const attachmentNamesByNote = new Map<string, string[]>();
  for (const item of allAttachments) attachmentNamesByNote.set(item.noteId, [...(attachmentNamesByNote.get(item.noteId) ?? []), item.originalName, ...(item.altText ? [item.altText] : [])]);
  const terms = searchTerms(query);
  const conflictNotes = notes.filter(note => !note.deletedAt && isConflict(note));
  const visible = notes.filter(note => {
    const kind = note.kind ?? "note";
    if (view === "trash" ? !note.deletedAt : note.deletedAt) return false;
    if (view === "starred" && !note.starred) return false;
    if (view === "recent" && hiddenNoteIDs.has(note.id)) return false;
    if (kind === "material" && view === "recent" && !terms.length) return false;
    if (searchFilter === "images" && !attachmentNoteIDs.has(note.id)) return false;
    if (searchFilter === "conflicts" && !isConflict(note)) return false;
    if (!matchesTimeFilter(note.createdAt, timeFilter)) return false;
    const source = sourceByNote.get(note.id);
    const materialTitles = [...(materialIDsByNote.get(note.id) ?? [])].map(id => noteByID.get(id)?.title);
    const haystack = normalizeForSearch([note.title, note.content, source?.title, source?.url, ...materialTitles, ...(attachmentNamesByNote.get(note.id) ?? [])].filter(Boolean).join("\n"));
    return terms.every(term => haystack.includes(term));
  }).sort((left, right) => terms.length ? searchScore(right, terms, sourceByNote.get(right.id), attachmentNamesByNote.get(right.id)) - searchScore(left, terms, sourceByNote.get(left.id), attachmentNamesByNote.get(left.id)) || right.updatedAt.localeCompare(left.updatedAt) : right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
  const searchHints = new Map(visible.map(note => [note.id, searchMatchHint(terms, sourceByNote.get(note.id), attachmentNamesByNote.get(note.id))]).filter((item): item is [string, string] => Boolean(item[1])));
  const membershipByNote = new Map(topicMemberships.map(membership => [membership.noteId, membership]));
  const topicVisible = selectedTopic ? visible.filter(note => membershipByNote.has(note.id)).sort((left, right) => Number(membershipByNote.get(right.id)?.pinned) - Number(membershipByNote.get(left.id)?.pinned) || right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)) : [];
  const keyboardNotes = view === "topics" ? topicVisible : visible;
  const keyboardSelectedID = query.trim() && keyboardNotes.length ? keyboardNotes[Math.min(searchSelection, keyboardNotes.length - 1)]?.id : undefined;
  const searchScope = selectedTopic ? `空间：${selectedTopic.name}` : viewTitles[view];
  const searchAllShortcut = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘ ↵" : "Ctrl ↵";
  useEffect(() => {
    if (keyboardSelectedID && document.activeElement === searchInput.current) {
      Array.from(document.querySelectorAll<HTMLElement>("[data-note-id]")).find(element => element.dataset.noteId === keyboardSelectedID)?.scrollIntoView({ block: "nearest" });
    }
  }, [keyboardSelectedID]);
  useEffect(() => {
    if (!keyboardSelectedID) return;
    document.querySelector(`[data-note-id="${CSS.escape(keyboardSelectedID)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [keyboardSelectedID]);

  function navigate(route: Route, replace = false) {
    const path = routePath(route);
    if (replace) history.replaceState(null, "", path); else if (path !== window.location.pathname) history.pushState(null, "", path);
    setView(route.view); setTopicID(route.topicID); setSelectedID(route.noteID); setEditing(false);
  }
  function showView(nextView: View, replace = false) { setQuery(""); setSearchFilter("all"); setTimeFilter("any"); navigate({ view: nextView }, replace); }
  function showTopic(nextTopicID?: string) { setQuery(""); setSearchFilter("all"); setTimeFilter("any"); navigate({ view: "topics", topicID: nextTopicID }); }
  function showNote(noteID: string) { navigate({ view, topicID: view === "topics" ? topicID : undefined, noteID }); }
  function searchAll() {
    setSearchFilter("all"); setTimeFilter("any"); setSearchSelection(0);
    navigate({ view: "all" });
    searchInput.current?.focus();
  }

  async function syncNow() {
    if (!authenticated || !navigator.onLine) return;
    try {
      const count = await syncClient.sync();
      const syncedAt = now();
      setLastSyncSuccess(syncedAt);
      void writeLibraryMetadata(lastSyncSuccessKey, syncedAt).catch(() => undefined);
      setSyncStatus(count ? `已同步 ${count} 条本机变更。` : `已同步 · ${new Date(syncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    }
    catch (error) {
      const message = error instanceof Error ? error.message : "同步失败";
      const failure = { message, at: now() };
      setLastSyncError(failure);
      void writeLibraryMetadata(lastSyncErrorKey, failure).catch(() => undefined);
      setSyncStatus(message);
      if (message === "需要登录") { setAuthenticated(false); localStorage.removeItem("thoughtglean.owner-authenticated"); }
    }
  }
  async function attachSource(note: Note, url: string, title = "") {
    if (!url) return;
    const source = { noteId: note.id, url, title, updatedAt: now() };
    await db.sources.put(source);
    await queue({ kind: "source.upsert", noteSyncId: note.syncId, source });
  }
  async function capture() {
    if ((!draft.trim() && !draftTitle.trim()) || captureBusy) return;
    setCaptureBusy(true);
    try {
      const note = await createSpaceNote(draft, continuedFromID, draftTopicID, draftTitle);
      if (captureSource) await attachSource(note, captureSource);
      setDraftTitle(""); setDraft(""); setDraftTopicID(undefined); setContinuedFromID(undefined); await deleteLibraryMetadata(homeDraftKey);
      setSuggestedSource(undefined); setCaptureSource(undefined); setDraftStatus("saved");
      setCaptureModalOpen(false); setCaptureExpanded(false);
      setToast({ message: "记录已保存", actions: [
        { label: "打开", run: () => showNote(note.id) },
        { label: "撤销", run: () => { void update(note, { deletedAt: now() }); setToast({ message: "已移到回收站" }); } },
      ] });
      void syncNow();
    } catch (error) {
      setToast({ message: error instanceof Error ? `保存失败：${error.message}` : "保存失败，草稿仍已保留", persistent: true });
    } finally { setCaptureBusy(false); }
  }
  async function update(note: Note, patch: Partial<Note>) {
    const next = { ...note, ...patch, revision: note.revision + 1, updatedAt: now() };
    await saveNote(next); void syncNow();
  }
  async function remove(note: Note, stayInList = false) {
    const timestamp = now();
    for (const membership of activeTopicMemberships.filter(item => item.noteId === note.id)) {
      const topic = topics.find(item => item.id === membership.topicId);
      if (topic) await saveTopicMembership(topic, note, { deletedAt: timestamp });
    }
    await update(note, { deletedAt: timestamp });
    if (stayInList) {
      setToast({ message: "已移到回收站", actions: [{ label: "撤销", run: () => { void restore(note); } }] });
      return;
    }
    if (view === "topics") showTopic(topicID); else showView(view);
  }
  async function copyNoteContent(note: Note) {
    try {
      await navigator.clipboard.writeText(note.content || note.title);
      setToast({ message: "已复制内容" });
    } catch {
      setToast({ message: "复制失败，请检查剪贴板权限" });
    }
  }
  async function restore(note: Note) { await update(note, { deletedAt: undefined }); }
  async function addImages(files: FileList | File[]) {
    if (!selected) return;
    const { accepted, rejected } = acceptedImages(files);
    try {
      for (const [index, sourceFile] of accepted.entries()) {
        setToast({ message: `正在处理图片 ${index + 1}/${accepted.length}…`, persistent: true });
        const file = await prepareImage(sourceFile);
        const item: Attachment = { id: newID(), syncId: newID(), noteId: selected.id, originalName: file.name || "image", mimeType: file.type, byteSize: file.size, createdAt: now(), blob: file };
        await saveAttachment(selected.syncId, item);
      }
      if (accepted.length) {
        if (navigator.onLine) { setToast({ message: `正在同步 ${accepted.length} 张图片…`, persistent: true }); await syncNow(); }
        setToast({ message: `已添加 ${accepted.length} 张图片${rejected ? `，${rejected} 张格式或大小不支持` : ""}` });
      }
      else if (rejected) setToast({ message: "仅支持 JPEG、PNG、WebP、GIF；手机照片会自动压缩，GIF 需不超过 20 MiB", persistent: true });
    } catch (error) {
      setToast({ message: error instanceof Error ? `图片保存失败：${error.message}` : "图片保存失败", persistent: true });
    }
    if (!accepted.length) void syncNow();
  }
  async function capturePastedImages(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pastedText = event.clipboardData.getData("text/plain");
    const pastedURL = pastedText.match(/https?:\/\/[^\s<>"']+/i)?.[0];
    if (pastedURL) setSuggestedSource(pastedURL);
    const pastedFiles = [...event.clipboardData.files].filter(file => file.type.startsWith("image/"));
    const { accepted: images, rejected } = acceptedImages(pastedFiles);
    if (!images.length) {
      if (rejected) { event.preventDefault(); setToast({ message: "无法粘贴图片：仅支持 JPEG、PNG、WebP、GIF；文件可能过大或格式不受支持", persistent: true }); }
      return;
    }
    event.preventDefault();
    try {
      setToast({ message: `正在处理粘贴的 ${images.length} 张图片…`, persistent: true });
      const prepared = [] as File[];
      for (const file of images) prepared.push(await prepareImage(file));
      const note = await createSpaceNote(draft || "图片记录", continuedFromID, (draft || draftTitle) ? draftTopicID : selectedTopic?.id, draftTitle); setDraftTitle(""); setDraft(""); setDraftTopicID(undefined); setContinuedFromID(undefined); setCaptureModalOpen(false); setCaptureExpanded(false); showNote(note.id); setEditing(true);
      for (const file of prepared) {
        const item: Attachment = { id: newID(), syncId: newID(), noteId: note.id, originalName: file.name || "pasted-image.png", mimeType: file.type, byteSize: file.size, createdAt: now(), blob: file };
        await saveAttachment(note.syncId, item);
      }
      setToast({ message: `已粘贴 ${prepared.length} 张图片` }); void syncNow();
    } catch (error) { setToast({ message: error instanceof Error ? `图片粘贴失败：${error.message}` : "图片粘贴失败", persistent: true }); }
  }
  async function importSharedItems(items: SharedItem[]) {
    if (!items.length) return;
    let imageNote: Note | undefined;
    const pending = [] as PendingShare[];
    for (const shared of items) {
      if (shared.images.length) {
        const parts = [shared.title.trim(), shared.text.trim(), shared.url.trim()].filter((part, index, values) => part && values.indexOf(part) === index);
        const note = await createNote(parts.join("\n\n") || "图片记录");
        imageNote = note;
        for (const sourceFile of acceptedImages(shared.images).accepted) {
          const file = await prepareImage(sourceFile);
          const item: Attachment = { id: newID(), syncId: newID(), noteId: note.id, originalName: file.name || "shared-image", mimeType: file.type, byteSize: file.size, createdAt: now(), blob: file };
          await saveAttachment(note.syncId, item);
        }
      } else if (shared.title.trim() || shared.text.trim() || shared.url.trim()) {
        pending.push({ id: newID(), title: shared.title.trim(), text: shared.text.trim(), url: shared.url.trim(), createdAt: shared.createdAt || now() });
      }
    }
    if (pending.length) {
      const stored = await readLibraryMetadata<PendingShare[]>(pendingSharesKey);
      const next = [...(Array.isArray(stored) ? stored : []), ...pending];
      await writeLibraryMetadata(pendingSharesKey, next);
      setPendingShares(next);
      setShareReviewOpen(true);
      setToast({ message: pending.length === 1 ? "分享内容已保留，可以直接保存" : `${pending.length} 条分享内容已保留，可以直接保存` });
    } else if (imageNote) { showNote(imageNote.id); setEditing(true); }
    void syncNow();
  }
  async function removePendingShare(item: PendingShare) {
    const next = pendingShares.filter(candidate => candidate.id !== item.id);
    await writeLibraryMetadata(pendingSharesKey, next);
    setPendingShares(next); setShareReviewOpen(next.length > 0);
  }
  async function saveSharedNote(item: PendingShare) {
    const next = pendingShares.filter(candidate => candidate.id !== item.id);
    const note = await db.transaction("rw", [db.notes, db.topics, db.topicMemberships, db.events, db.metadata], async () => {
      const saved = await createSpaceNote(sharedNoteText(item), undefined, selectedTopic && !selectedTopic.archivedAt ? selectedTopic.id : undefined);
      await writeLibraryMetadata(pendingSharesKey, next);
      return saved;
    });
    setPendingShares(next); setShareReviewOpen(next.length > 0);
    showNote(note.id); setToast({ message: "记录已保存" }); void syncNow();
  }
  async function moveSharedToCapture(item: PendingShare) {
    const content = [draft.trim(), sharedNoteText(item)].filter(Boolean).join("\n\n");
    const next = pendingShares.filter(candidate => candidate.id !== item.id);
    await db.transaction("rw", db.metadata, async () => {
      await writeLibraryMetadata(homeDraftKey, { title: draftTitle || undefined, content, topicID: (draft || draftTitle) ? draftTopicID : undefined, continuedFromID, sourceURL: captureSource } satisfies HomeDraft);
      await writeLibraryMetadata(pendingSharesKey, next);
    });
    if (!draft && !draftTitle) setDraftTopicID(undefined);
    setDraft(content); setPendingShares(next); setShareReviewOpen(false); setCaptureExpanded(true);
    setQuery(""); setSearchFilter("all"); setTimeFilter("any"); showView("recent");
    requestAnimationFrame(() => captureInput.current?.focus());
  }
  async function saveSource(url: string, title: string) {
    if (!selected) return;
    const value = { noteId: selected.id, url, title, updatedAt: now() };
    if (url) await attachSource(selected, url, title); else { await db.sources.delete(selected.id); await queue({ kind: "source.upsert", noteSyncId: selected.syncId, source: value }); }
    void syncNow();
  }
  function download(name: string, contents: string, type: string) {
    const href = URL.createObjectURL(new Blob([contents], { type })); const link = document.createElement("a"); link.href = href; link.download = name; link.click(); URL.revokeObjectURL(href);
  }
  async function downloadBackup() { if (confirm("确认下载完整备份？下载会保存一份当前数据副本。")) download(`thoughtglean-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await exportBackup(), null, 2), "application/json"); }
  async function downloadMarkdown() { if (confirm("确认导出 Markdown？")) download(`thoughtglean-export-${new Date().toISOString().slice(0, 10)}.md`, await markdownExport(), "text/markdown;charset=utf-8"); }
  async function importBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; event.target.value = ""; if (!file || !confirm("恢复备份会完全替换当前浏览器内的记录和图片，且无法撤销。继续吗？")) return;
    try { await restoreBackup(JSON.parse(await file.text())); await queueLibrarySnapshot(); showView("recent"); void syncNow(); }
    catch (error) { alert(error instanceof Error ? error.message : "无法恢复备份"); }
  }
  async function signIn() {
    if (!accessToken) return;
    try {
      setLoginError(""); await login(accessToken); setAccessToken(""); setAuthenticated(true);
      localStorage.setItem("thoughtglean.owner-authenticated", "1");
    } catch (error) { setLoginError(error instanceof Error ? error.message : "登录失败"); }
  }
  async function signOut() {
    try { await logout(); } finally {
      localStorage.removeItem("thoughtglean.owner-authenticated"); setAuthenticated(false); setSettingsOpen(false); setSyncStatus("已退出登录。");
    }
  }

  if (!authLoaded) return null;
  if (!authenticated) return <main className="auth-gate"><form className="auth-gate-card" onSubmit={event => { event.preventDefault(); if (showTokenLogin) void signIn(); else loginWithOIDC(); }}>
    <header className="auth-gate-header"><span className="auth-gate-brand"><i />拾念</span><p>THOUGHTGLEAN</p><h1>{showTokenLogin ? "使用密钥登录" : "欢迎回来"}</h1><span className="auth-gate-description">{oidcEnabled && !showTokenLogin ? "使用你的身份账号登录。" : "输入服务器配置的个人访问密钥。"}</span></header>
    <div className="auth-gate-fields">{oidcEnabled && !showTokenLogin ? <>
      <button className="button button-primary button-wide auth-submit" type="submit">使用身份账号登录</button>
      {tokenLoginEnabled && <button className="text-button auth-alternative" type="button" onClick={() => { setShowTokenLogin(true); setLoginError(""); }}>改用个人访问密钥</button>}
    </> : tokenLoginEnabled ? <>
      <label htmlFor="ownerToken">个人访问密钥</label><input id="ownerToken" type="password" value={accessToken} onChange={event => setAccessToken(event.target.value)} autoFocus autoComplete="current-password" placeholder="输入访问密钥" />
      <button className="button button-primary button-wide auth-submit" type="submit" disabled={!accessToken}>登录</button>
      {oidcEnabled && <button className="text-button auth-alternative" type="button" onClick={() => { setShowTokenLogin(false); setLoginError(""); }}>返回身份账号登录</button>}
    </> : <p className="inline-error">服务器尚未配置登录方式或暂时无法连接。</p>}{loginError && <p className="inline-error" role="alert">{loginError}</p>}</div>
    <footer className="auth-gate-footer">个人应用 · 数据仅向你的服务器同步</footer>
  </form></main>;

  const hasCaptureDraft = Boolean(draft || draftTitle);
  const captureProps: CaptureProps = {
    allNotes: notes, draftTitle, draft, draftStatus, suggestedSource, captureSource,
    expanded: captureExpanded, setExpanded: setCaptureExpanded,
    modalOpen: captureModalOpen, setModalOpen: setCaptureModalOpen,
    acceptSource: () => { setCaptureSource(suggestedSource); setSuggestedSource(undefined); },
    dismissSource: () => setSuggestedSource(undefined), removeSource: () => setCaptureSource(undefined),
    continuedFromID,
    setDraftTitle: value => { if (!hasCaptureDraft) setDraftTopicID(selectedTopic?.id); setDraftTitle(value); },
    setDraft: value => { if (!hasCaptureDraft) setDraftTopicID(selectedTopic?.id); setDraft(value); },
    clearContinuation: () => setContinuedFromID(undefined), capture: () => void capture(), captureBusy,
    captureInput, paste: event => void capturePastedImages(event), open: showNote,
    destination: (hasCaptureDraft ? topics.find(topic => topic.id === draftTopicID)?.name : selectedTopic?.name) ?? (draftTopicID && hasCaptureDraft ? "不可用的空间" : "日常"),
    moveToDaily: hasCaptureDraft && draftTopicID ? () => { setDraftTopicID(undefined); showView("recent"); } : undefined,
  };

  return <div className={`app-shell ${selected && editing ? "is-detail-editing" : ""}`}>
    <header className="topbar"><button className="brand" onClick={() => showView("recent")}><span className="brand-mark" /><span className="brand-copy"><strong>拾念</strong></span></button><div className="topbar-main"><div className="search-box"><span className="search-icon" aria-hidden="true" /><input ref={searchInput} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) { event.preventDefault(); searchAll(); }
      else if (event.key === "ArrowDown" && keyboardSelectedID) { event.preventDefault(); setSearchSelection(current => (current + 1) % keyboardNotes.length); }
      else if (event.key === "ArrowUp" && keyboardSelectedID) { event.preventDefault(); setSearchSelection(current => (current - 1 + keyboardNotes.length) % keyboardNotes.length); }
      else if (event.key === "Enter" && keyboardSelectedID) { event.preventDefault(); showNote(keyboardSelectedID); }
      else if (event.key === "Escape") { event.preventDefault(); if (query) setQuery(""); else searchInput.current?.blur(); }
    }} aria-label="搜索记录或空间" aria-describedby="search-help" title={`搜索范围：${searchScope}（/ 聚焦）`} type="search" placeholder={selectedTopic ? `搜索「${selectedTopic.name}」内的记录…` : view === "topics" ? "查找空间…" : view === "recent" ? "搜索日常记录…" : view === "all" ? "搜索全部记录…" : "找找以前记过的…"} /><span id="search-help" className="search-help">{keyboardSelectedID ? <><kbd>↑↓</kbd> 选择 <kbd>↵</kbd> 打开</> : <><kbd>/</kbd> 搜索</>}</span><button className="search-all" aria-label="搜全部" aria-keyshortcuts="Meta+Enter Control+Enter" title={`搜索全部记录，包括收起和归档空间的内容，不含回收站（${searchAllShortcut}）`} onClick={searchAll}>搜全部<kbd className="search-all-shortcut" aria-hidden="true">{searchAllShortcut}</kbd></button></div><button className="button button-primary top-new" aria-label="新记录" aria-keyshortcuts="n" title="新记录（N）" onClick={() => { setQuery(""); setSearchFilter("all"); setTimeFilter("any"); setCaptureExpanded(true); if (selectedTopic && !selectedTopic.archivedAt) showTopic(selectedTopic.id); else showView("recent"); requestAnimationFrame(() => captureInput.current?.focus()); }}><span aria-hidden="true">＋</span><span className="button-label">新记录</span></button></div></header>
    <div className="workspace"><aside className="sidebar"><nav className="primary-nav">{([ ["recent", "日常"], ["starred", "星标"], ["all", "全部记录"], ["topics", "空间"] ] as [View, string][]).map(([key, label]) => <button key={key} className={`nav-item ${view === key && (key !== "topics" || !topicID) ? "active" : ""}`} aria-current={view === key && (key !== "topics" || !topicID) ? "page" : undefined} onClick={() => showView(key)}>{label}</button>)}</nav><nav className="topic-nav-section" aria-label="常用空间">{topics.filter(topic => !topic.archivedAt).map(topic => <button key={topic.id} className={`nav-item ${topicID === topic.id ? "active" : ""}`} onClick={() => showTopic(topic.id)}><span>{topic.name}</span></button>)}</nav>{pendingShares.length > 0 && <button className="nav-item share-review-nav" onClick={() => setShareReviewOpen(true)}>收到的分享</button>}<button className="nav-item settings-nav" onClick={() => setSettingsOpen(true)}>设置</button><div className="storage-note"><span className="status-dot" /><span>{syncStatus}</span></div></aside>
      <main className="main-content">{selected ? <Detail key={selected.id} note={selected} notes={notes} source={source} materialLinks={allMaterialLinks} verifications={verificationsByNote.get(selected.id) ?? []} topics={topics} topicMemberships={activeTopicMemberships.filter(item => item.noteId === selected.id)} attachments={attachments} editing={editing} setEditing={setEditing} onBack={() => view === "topics" ? showTopic(topicID) : showView(view)} onSelect={showNote} onOpenTopic={showTopic} onContinue={() => { setContinuedFromID(selected.id); setCaptureExpanded(true); if (!hasCaptureDraft) setDraftTopicID(selectedTopic?.id); setQuery(""); setSearchFilter("all"); setTimeFilter("any"); if (selectedTopic && !selectedTopic.archivedAt) showTopic(selectedTopic.id); else showView("recent"); requestAnimationFrame(() => captureInput.current?.focus()); }} saveSource={saveSource} update={update} remove={remove} restore={restore} addImages={addImages} /> : selectedID && loadedNotes ? <RouteNotFound onBack={() => view === "topics" ? showTopic(topicID) : showView(view, true)} /> : view === "topics" ? <SpacesView key={topicID ?? "overview"} topics={topics} selectedTopic={selectedTopic} requestedTopicID={topicID} notes={topicVisible} allNotes={notes} memberships={activeTopicMemberships} query={query} keyboardSelectedID={keyboardSelectedID} onOpenTopic={showTopic} onOpenNote={showNote} onChange={() => void syncNow()}>{!selectedTopic?.archivedAt && <QuickCapture {...captureProps} />}</SpacesView> : <Library view={view} notes={visible} attachmentsByNote={attachmentsByNote} query={query} searchHints={searchHints} keyboardSelectedID={keyboardSelectedID} searchFilter={searchFilter} setSearchFilter={setSearchFilter} timeFilter={timeFilter} setTimeFilter={setTimeFilter} conflictCount={conflictNotes.length} openFirstConflict={() => conflictNotes[0] && showNote(conflictNotes[0].id)} {...captureProps} update={update} remove={note => remove(note, true)} copyNote={copyNoteContent} restore={restore} />}</main></div>
    {shareReviewOpen && pendingShares[0] && <ShareReview key={pendingShares[0].id} item={pendingShares[0]} onClose={() => setShareReviewOpen(false)} onDiscard={removePendingShare} onMoveToCapture={moveSharedToCapture} onSave={saveSharedNote} />}
    {settingsOpen && <div className="modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setSettingsOpen(false); }}>
      <section className="dialog-card settings-dialog" role="dialog" aria-modal="true" aria-label="设置">
        <header><div><p className="eyebrow">ThoughtGlean</p><h2>设置</h2></div><button className="text-button" onClick={() => setSettingsOpen(false)}>关闭</button></header>
        <div className="settings-section">
          <h3>记录</h3>
          <button className="button button-secondary" onClick={() => { setSettingsOpen(false); setQuery(""); setSearchFilter("all"); setTimeFilter("any"); showView("trash"); }}>回收站</button>
        </div>
        <div className="settings-section">
          <h3>备份与导出</h3>
          <button className="button button-secondary" onClick={() => void downloadBackup()}>下载完整备份</button>
          <button className="button button-secondary" onClick={() => void downloadMarkdown()}>导出 Markdown</button>
          <button className="button button-secondary" onClick={() => backupInput.current?.click()}>恢复备份</button>
          <input ref={backupInput} hidden type="file" accept="application/json,.json" onChange={event => void importBackup(event)} />
        </div>
        <div className="settings-section">
          <h3>同步与运行状态</h3>
          <p className="muted">{syncStatus}</p>
          <dl className="diagnostic-grid">
            <div><dt>待同步操作</dt><dd>{pendingSyncCount}</dd></div>
            <div><dt>最近同步成功</dt><dd>{formatDiagnosticTime(lastSyncSuccess)}</dd></div>
            <div><dt>本地数据</dt><dd>{notes.filter(note => !note.deletedAt).length} 条记录 · {allAttachments.length} 张图片</dd></div>
            <div><dt>服务器版本</dt><dd>{serverVersion}</dd></div>
          </dl>
          <div className={`diagnostic-error ${lastSyncError ? "has-error" : ""}`}>
            <span>最近同步错误</span>
            <strong>{lastSyncError ? lastSyncError.message : "无"}</strong>
            {lastSyncError && <small>{formatDiagnosticTime(lastSyncError.at)}</small>}
          </div>
          <button className="button button-secondary" onClick={() => void syncNow()}>立即同步</button>
        </div>
        {oidcEnabled && <div className="settings-section"><h3>身份账号</h3><p className="muted">登录验证由你的身份服务提供。退出登录会结束此设备在拾念中的会话。</p></div>}
        <div className="settings-section settings-danger"><button className="button button-secondary" onClick={() => void signOut()}>退出登录</button></div>
      </section>
    </div>}
    {toast && <aside className="toast" role="status"><span>{toast.message}</span>{toast.actions?.map(action => <button key={action.label} onClick={() => { action.run(); setToast(undefined); }}>{action.label}</button>)}</aside>}
  </div>;
}

const viewTitles: Record<View, string> = { recent: "日常", starred: "星标", all: "全部记录", topics: "空间", trash: "回收站" };
function formatDiagnosticTime(value?: string) {
  if (!value) return "尚未同步";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "未知" : date.toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
const isConflict = (note: Note) => note.title.startsWith("同步冲突：") || note.title === "同步冲突记录";
const supportedImageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const maxImageBytes = 20 * 1024 * 1024;
const maxOriginalImageBytes = 60 * 1024 * 1024;
function acceptedImages(files: FileList | File[]) {
  const all = Array.from(files);
  const accepted = all.filter(file => supportedImageTypes.has(file.type) && file.size > 0 && file.size <= (file.type === "image/gif" ? maxImageBytes : maxOriginalImageBytes));
  return { accepted, rejected: all.length - accepted.length };
}

async function prepareImage(file: File) {
  if (file.type === "image/gif") return file;
  const orientation = file.type === "image/jpeg" ? await jpegOrientation(file).catch(() => 1) : 1;
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const longest = Math.max(bitmap.width, bitmap.height);
  const mustResize = longest > 2560;
  const mustCompress = file.size > 4 * 1024 * 1024;
  if (!mustResize && !mustCompress && orientation === 1) { bitmap.close(); return file; }
  const scale = mustResize ? 2560 / longest : 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale)); canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) { bitmap.close(); throw new Error("当前浏览器无法处理这张图片"); }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
  const outputType = file.type === "image/png" && file.size <= 10 * 1024 * 1024 ? "image/png" : file.type === "image/png" ? "image/webp" : file.type;
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("图片压缩失败")), outputType, .86));
  if (blob.size > maxImageBytes) throw new Error("压缩后仍超过 20 MiB，请先缩小图片");
  const extension = outputType === "image/webp" ? ".webp" : outputType === "image/jpeg" ? ".jpg" : ".png";
  const name = outputType === file.type ? file.name : file.name.replace(/\.[^.]+$/, "") + extension;
  return new File([blob], name, { type: outputType, lastModified: file.lastModified });
}

async function jpegOrientation(file: File) {
  const view = new DataView(await file.slice(0, 128 * 1024).arrayBuffer());
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return 1;
  let offset = 2;
  while (offset + 4 < view.byteLength) {
    const marker = view.getUint16(offset); offset += 2;
    const length = view.getUint16(offset); offset += 2;
    if (marker === 0xffe1 && offset + length - 2 <= view.byteLength && view.getUint32(offset) === 0x45786966) {
      const tiff = offset + 6; const little = view.getUint16(tiff) === 0x4949;
      const firstIFD = tiff + view.getUint32(tiff + 4, little);
      const entries = view.getUint16(firstIFD, little);
      for (let index = 0; index < entries; index += 1) {
        const entry = firstIFD + 2 + index * 12;
        if (entry + 12 <= view.byteLength && view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
      }
      return 1;
    }
    if (length < 2) break;
    offset += length - 2;
  }
  return 1;
}
const normalizeForSearch = (value: string) => value.normalize("NFKC").toLocaleLowerCase();
const searchTerms = (value: string) => normalizeForSearch(value).split(/[\s\p{P}\p{S}]+/u).filter(Boolean);

function matchesTimeFilter(value: string, filter: TimeFilter) {
  if (filter === "any") return true;
  const timestamp = new Date(value).getTime();
  const nowValue = new Date();
  if (filter === "today") {
    const start = new Date(nowValue.getFullYear(), nowValue.getMonth(), nowValue.getDate()).getTime();
    return timestamp >= start;
  }
  const days = filter === "week" ? 7 : 30;
  return timestamp >= nowValue.getTime() - days * 24 * 60 * 60 * 1000;
}

function searchScore(note: Note, terms: string[], source?: { title: string; url: string }, attachmentNames: string[] = []) {
  const title = normalizeForSearch(note.title);
  const content = normalizeForSearch(note.content);
  const code = normalizeForSearch([...note.content.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map(match => match[1]).join("\n"));
  const related = normalizeForSearch([source?.title, source?.url, ...attachmentNames].filter(Boolean).join("\n"));
  return terms.reduce((score, term) => score + (title === term ? 100 : title.startsWith(term) ? 50 : title.includes(term) ? 30 : 0) + (code.includes(term) ? 20 : content.includes(term) ? 10 : 0) + (related.includes(term) ? 5 : 0), 0);
}

function searchMatchHint(terms: string[], source?: { title: string; url: string }, attachmentNames: string[] = []) {
  if (!terms.length) return "";
  const sourceLabel = source?.title || source?.url || "";
  if (sourceLabel && terms.some(term => normalizeForSearch(`${source?.title}\n${source?.url}`).includes(term))) return `来源：${sourceLabel}`;
  const image = attachmentNames.find(name => terms.some(term => normalizeForSearch(name).includes(term)));
  return image ? `图片：${image}` : "";
}

function excerptForSearch(content: string, query: string) {
  const terms = searchTerms(query);
  if (!terms.length) return content;
  const normalized = normalizeForSearch(content);
  const positions = terms.map(term => normalized.indexOf(term)).filter(position => position >= 0);
  if (!positions.length) return content;
  const position = Math.min(...positions);
  const start = Math.max(0, position - 46);
  const end = Math.min(content.length, position + 150);
  return `${start ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`;
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const terms = searchTerms(query);
  if (!terms.length) return text;
  const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const matcher = new RegExp(`(${escaped.join("|")})`, "gi");
  return <>{text.split(matcher).map((part, index) => terms.some(term => part.toLocaleLowerCase() === term.toLocaleLowerCase()) ? <mark key={index}>{part}</mark> : part)}</>;
}

function RouteNotFound({ onBack }: { onBack: () => void }) {
  return <section className="route-not-found"><p className="eyebrow">404</p><h1>这条记录不存在</h1><p className="muted">它可能已被其他设备永久移除，或者链接不完整。</p><button className="button button-primary" onClick={onBack}>返回记录列表</button></section>;
}

function latestVerificationForRevision(note: Note, verifications: NoteVerification[]) {
  return verifications.filter(item => item.noteRevision === note.revision).sort((left, right) => right.verifiedAt.localeCompare(left.verifiedAt) || right.id.localeCompare(left.id))[0];
}

function verificationLabel(note: Note, verifications: NoteVerification[]) {
  const current = latestVerificationForRevision(note, verifications);
  if (current?.result === "success") return `已验证 · ${current.environment}`;
  if (current?.result === "partial") return "最近使用部分成功";
  if (current?.result === "failed") return "最近使用失败";
  if (verifications.length) return "正文更新后待重新验证";
  return "未实际验证";
}

function matchingCommand(content: string, query: string) {
  const terms = searchTerms(query);
  if (!terms.length) return undefined;
  return [...content.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map(match => match[1].trim()).find(block => {
    const normalized = normalizeForSearch(block);
    return terms.some(term => normalized.includes(term));
  });
}

function CommandCopyButton({ command }: { command: string }) {
  const [label, setLabel] = useState("复制命令");
  const copy = async () => {
    if (/(?:<[^>\n]+>|\{\{[^}\n]+\}\}|\b(?:YOUR|REPLACE)_[A-Z0-9_]+\b)/.test(command) && !confirm("命令中包含可能需要替换的占位符。确认已经检查后再复制吗？")) return;
    try { await navigator.clipboard.writeText(command); setLabel("已复制"); window.setTimeout(() => setLabel("复制命令"), 1600); }
    catch { setLabel("复制失败"); }
  };
  return <button className="button button-secondary" type="button" onClick={() => void copy()}>{label}</button>;
}

type CaptureProps = {
  allNotes: Note[]; draftTitle: string; draft: string; draftStatus: "idle" | "saving" | "saved";
  expanded: boolean; setExpanded: (value: boolean) => void;
  modalOpen: boolean; setModalOpen: (value: boolean) => void;
  suggestedSource?: string; captureSource?: string; acceptSource: () => void;
  dismissSource: () => void; removeSource: () => void; continuedFromID?: string;
  setDraftTitle: (value: string) => void; setDraft: (value: string) => void;
  clearContinuation: () => void; capture: () => void;
  captureBusy: boolean; captureInput: RefObject<HTMLTextAreaElement | null>;
  paste: (event: ClipboardEvent<HTMLTextAreaElement>) => void; open: (noteID: string) => void;
  destination: string; moveToDaily?: () => void;
};

function QuickCapture({ allNotes, draftTitle, draft, draftStatus, expanded, setExpanded, modalOpen, setModalOpen, suggestedSource, captureSource, acceptSource, dismissSource, removeSource, continuedFromID, setDraftTitle, setDraft, clearContinuation, capture, captureBusy, captureInput, paste, open, destination, moveToDaily }: CaptureProps) {
  const cardRef = useRef<HTMLFormElement>(null);
  const hasContent = Boolean(draft || draftTitle || continuedFromID || captureSource || suggestedSource);
  const isExpanded = expanded || modalOpen || hasContent;

  useLayoutEffect(() => {
    fitCaptureTextarea(captureInput.current, isExpanded, modalOpen);
  }, [captureInput, draft, isExpanded, modalOpen]);

  useEffect(() => {
    const resize = () => fitCaptureTextarea(captureInput.current, isExpanded, modalOpen);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [captureInput, isExpanded, modalOpen]);

  useEffect(() => {
    if (!expanded || modalOpen || hasContent) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !cardRef.current?.contains(event.target)) {
        setExpanded(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, [expanded, modalOpen, hasContent, setExpanded]);

  useEffect(() => {
    if (!modalOpen) return;
    captureInput.current?.focus();
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        setModalOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [modalOpen, setModalOpen, captureInput]);

  const continuationParent = allNotes.find(note => note.id === continuedFromID);
  const canSave = Boolean(draft.trim() || draftTitle.trim());
  const openModal = () => { setExpanded(true); setModalOpen(true); };
  const collapseIfEmpty = () => {
    if (modalOpen) { setModalOpen(false); return; }
    if (!hasContent) setExpanded(false);
  };

  const renderFormBody = (inModal: boolean) => <>
    {continuedFromID && <div className="continuation-chip"><span>续写自：</span>{continuationParent ? <button className="continuation-source" type="button" onClick={() => { setModalOpen(false); open(continuationParent.id); }}>{continuationParent.title}{continuationParent.deletedAt ? "（已在回收站）" : ""}</button> : <span>原记录暂不可用</span>}<button className="continuation-cancel" type="button" aria-label="取消续写" onClick={clearContinuation}>×</button></div>}
    {captureSource && <div className="source-suggestion accepted"><span>来源：{captureSource}</span><button type="button" onClick={removeSource}>移除</button></div>}
    <input
      className="capture-title-input"
      aria-label="标题（可选）"
      value={draftTitle}
      onChange={event => { setExpanded(true); setDraftTitle(event.target.value); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); capture(); }
        else if (event.key === "Enter") { event.preventDefault(); captureInput.current?.focus(); }
        else if (event.key === "Escape") { event.preventDefault(); collapseIfEmpty(); }
      }}
      placeholder="标题（可选）"
    />
    <textarea
      ref={captureInput}
      aria-label="随手记"
      id="captureInput"
      value={draft}
      onFocus={() => setExpanded(true)}
      onChange={event => { setExpanded(true); setDraft(event.target.value); }}
      onPaste={paste}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); capture(); }
        else if (event.key === "Escape") { event.preventDefault(); collapseIfEmpty(); }
      }}
      placeholder={continuedFromID ? "继续写…" : "写下想法…"}
    />
    {suggestedSource && !captureSource && <aside className="source-suggestion"><span>识别到链接，设为这条记录的来源？<small>{suggestedSource}</small></span><div><button type="button" onClick={dismissSource}>忽略</button><button type="button" onClick={acceptSource}>设为来源</button></div></aside>}
    <footer className="capture-footer">
      <div className="capture-meta">
        <div className="capture-context">
          <span className="capture-destination" aria-label={`记录归属：${destination}`} title={`记录归属：${destination}`}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 2.5h9v11l-4.5-3-4.5 3v-11Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" /></svg>
            <span>{destination}</span>
          </span>
          {moveToDaily && <button className="text-button capture-move" type="button" onClick={moveToDaily}>改存到日常</button>}
        </div>
        <span className="draft-state"><i className={draftStatus} />{draftStatus === "saving" ? "正在保存草稿…" : draftStatus === "saved" ? "草稿已保存" : "草稿自动保存"}</span>
      </div>
      <div className="capture-actions">
        <button className="text-button capture-expand-btn" type="button" aria-label={inModal ? "收起到页面内" : "放大编辑"} title={inModal ? "收起到页面内" : "放大编辑"} onClick={() => setModalOpen(!inModal)}>{inModal ? "收起弹窗" : "放大"}</button>
        {!inModal && !hasContent && <button className="text-button" type="button" onClick={() => setExpanded(false)}>收起</button>}
        <span className="shortcut-hint"><kbd>⌘</kbd><kbd>↵</kbd> 保存</span>
        <button className="button button-primary" disabled={captureBusy || !canSave}>{captureBusy ? "保存中…" : "保存"}</button>
      </div>
    </footer>
  </>;

  if (modalOpen) {
    return <>
      <div className="capture-card is-collapsed capture-modal-placeholder" aria-hidden="true"><span>正在大窗口中编辑…</span></div>
      <div className="modal-backdrop capture-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setModalOpen(false); }}>
        <form className={`dialog-card capture-modal-card ${!draftTitle && /^\s*#\s+\S/.test(draft) ? "has-title-line" : ""}`} role="dialog" aria-modal="true" aria-label="写新记录" onSubmit={event => { event.preventDefault(); capture(); }}>
          {renderFormBody(true)}
        </form>
      </div>
    </>;
  }

  if (!isExpanded) {
    return <form ref={cardRef} className="capture-card is-collapsed" onSubmit={event => { event.preventDefault(); capture(); }}>
      <span className="capture-collapsed-icon" aria-hidden="true">＋</span>
      <textarea
        ref={captureInput}
        rows={1}
        aria-label="随手记"
        id="captureInput"
        value={draft}
        onFocus={() => setExpanded(true)}
        onChange={event => { setExpanded(true); setDraft(event.target.value); }}
        onPaste={paste}
        placeholder={continuedFromID ? "继续写…" : "写下想法…"}
      />
      <button className="text-button capture-expand-trigger" type="button" aria-label="放大编辑" title="放大编辑" onClick={openModal}>放大写</button>
    </form>;
  }

  return <form ref={cardRef} className={`capture-card is-expanded ${!draftTitle && /^\s*#\s+\S/.test(draft) ? "has-title-line" : ""}`} onSubmit={event => { event.preventDefault(); capture(); }}>
    {renderFormBody(false)}
  </form>;
}

function Library({ view, notes, allNotes, attachmentsByNote, query, searchHints, keyboardSelectedID, searchFilter, setSearchFilter, timeFilter, setTimeFilter, conflictCount, openFirstConflict, draftTitle, draft, draftStatus, expanded, setExpanded, modalOpen, setModalOpen, suggestedSource, captureSource, acceptSource, dismissSource, removeSource, continuedFromID, setDraftTitle, setDraft, clearContinuation, capture, captureBusy, captureInput, paste, open, update, remove, copyNote, restore, destination, moveToDaily }: { view: View; notes: Note[]; allNotes: Note[]; attachmentsByNote: Map<string, Attachment[]>; query: string; searchHints: Map<string, string>; keyboardSelectedID?: string; searchFilter: SearchFilter; setSearchFilter: (value: SearchFilter) => void; timeFilter: TimeFilter; setTimeFilter: (value: TimeFilter) => void; conflictCount: number; openFirstConflict: () => void; update: (note: Note, patch: Partial<Note>) => Promise<void>; remove: (note: Note) => Promise<void>; copyNote: (note: Note) => Promise<void>; restore: (note: Note) => Promise<void> } & CaptureProps) {
  const noteByID = new Map(allNotes.map(note => [note.id, note]));
  const continuationCounts = new Map<string, number>();
  for (const note of allNotes) {
    if (note.continuedFromId && !note.deletedAt && !isConflict(note)) continuationCounts.set(note.continuedFromId, (continuationCounts.get(note.continuedFromId) ?? 0) + 1);
  }
  const [filtersOpen, setFiltersOpen] = useState(false);
  return <section className="library-view">
    {view !== "trash" && <QuickCapture {...{ allNotes, draftTitle, draft, draftStatus, expanded, setExpanded, modalOpen, setModalOpen, suggestedSource, captureSource, acceptSource, dismissSource, removeSource, continuedFromID, setDraftTitle, setDraft, clearContinuation, capture, captureBusy, captureInput, paste, open, destination, moveToDaily }} />}
    <div className="library-controls"><header className="view-heading"><h1>{viewTitles[view]}</h1>{notes.length > 0 && <p className="muted">{notes.length} 条</p>}</header><button className="text-button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}>{searchFilter !== "all" || timeFilter !== "any" ? "筛选中" : "筛选"}</button></div>
    {query.trim() && <p className="search-context" role="status">在{viewTitles[view]}中找到 {notes.length} 条记录</p>}
    {filtersOpen && <div className="search-filter-rows"><div className="search-filters" aria-label="内容筛选">{([['all', '全部'], ['images', '图片'], ['conflicts', '冲突']] as [SearchFilter, string][]).map(([key, label]) => <button key={key} aria-pressed={searchFilter === key} onClick={() => setSearchFilter(key)}>{label}</button>)}</div><div className="search-filters time-filters" aria-label="时间筛选">{([['any', '不限时间'], ['today', '今天'], ['week', '最近一周'], ['month', '最近一月']] as [TimeFilter, string][]).map(([key, label]) => <button key={key} aria-pressed={timeFilter === key} onClick={() => setTimeFilter(key)}>{label}</button>)}</div></div>}
    {conflictCount > 0 && searchFilter !== "conflicts" && view !== "trash" && <aside className="conflict-notice"><span><strong>{conflictCount} 条同步冲突待处理</strong><small>原版本和另一设备版本均已保留。</small></span><button className="button button-secondary" onClick={openFirstConflict}>查看</button></aside>}
    {notes.length ? <div className="note-grid">{notes.map(note => <NoteCard key={note.id} note={note} attachments={attachmentsByNote.get(note.id) ?? []} noteByID={noteByID} continuationCount={continuationCounts.get(note.id) ?? 0} query={query} searchHint={searchHints.get(note.id)} keyboardSelected={keyboardSelectedID === note.id} view={view} open={open} update={update} remove={remove} copyNote={copyNote} restore={restore} />)}</div> : <section className="empty-state"><h2>{view === "trash" ? "回收站是空的" : view === "starred" ? "还没有星标" : query || searchFilter !== "all" || timeFilter !== "any" ? "没有匹配的记录" : "还没有记录"}</h2><p>{view === "trash" ? "删除的记录会保留在这里，可随时恢复。" : query || searchFilter !== "all" || timeFilter !== "any" ? "换个关键词或筛选条件试试。" : "写下第一条内容。"}</p></section>}
  </section>;
}

function fitCaptureTextarea(textarea: HTMLTextAreaElement | null, expanded: boolean, inModal: boolean) {
  if (!textarea) return;
  if (!expanded) {
    textarea.style.height = "";
    textarea.style.overflowY = "hidden";
    return;
  }
  const maxHeight = inModal ? 460 : captureMaxHeight;
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
  textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
}

function NoteCardThumb({ attachments }: { attachments: Attachment[] }) {
  const first = attachments[0];
  const [url, setURL] = useState("");
  useEffect(() => {
    if (!first) return;
    const value = URL.createObjectURL(first.blob);
    setURL(value);
    return () => URL.revokeObjectURL(value);
  }, [first]);
  if (!first || !url) return null;
  return <span className="note-card-thumb">
    <img src={url} alt={first.altText || first.originalName} loading="lazy" />
    {attachments.length > 1 && <span className="note-card-thumb-count">+{attachments.length - 1}</span>}
  </span>;
}

function NoteCard({ note, attachments, noteByID, continuationCount, query, searchHint, keyboardSelected, view, open, update, remove, copyNote, restore }: { note: Note; attachments: Attachment[]; noteByID: Map<string, Note>; continuationCount: number; query: string; searchHint?: string; keyboardSelected: boolean; view: View; open: (noteID: string) => void; update: (note: Note, patch: Partial<Note>) => Promise<void>; remove: (note: Note) => Promise<void>; copyNote: (note: Note) => Promise<void>; restore: (note: Note) => Promise<void> }) {
  const command = query ? matchingCommand(note.content, query) : undefined;
  const lines = note.content.trimStart().split(/\r?\n/);
  const preview = !query && lines[0].trim() === note.title ? lines.slice(1).join("\n").trimStart() : excerptForSearch(note.content, query);
  const hasThumb = attachments.length > 0;
  return <article className={`note-card ${hasThumb ? "has-thumb" : ""} ${command ? "has-command-match" : ""} ${keyboardSelected ? "keyboard-selected" : ""}`} data-note-id={note.id}>
    <button className="note-card-open" onClick={() => open(note.id)}>
      {hasThumb && <NoteCardThumb attachments={attachments} />}
      <span className="note-card-body">
        <strong className="note-card-title note-row-title"><HighlightedText text={note.title} query={query} /></strong>
        {preview && <span className="note-card-excerpt"><HighlightedText text={preview} query={query} /></span>}
        {(note.continuedFromId || continuationCount > 0 || searchHint) && <span className="note-meta">
          {note.continuedFromId && <span className="relation-label">{isConflict(note) ? "同步冲突" : `续写自：${noteByID.get(note.continuedFromId)?.title ?? "原记录暂不可用"}`}</span>}
          {continuationCount > 0 && <span className="relation-label">{continuationCount} 条后续续写</span>}
          {searchHint && <span><HighlightedText text={searchHint} query={query} /></span>}
        </span>}
      </span>
    </button>
    {command && <div className="search-command-match card-command-match"><code>{command}</code><CommandCopyButton command={command} /></div>}
    <footer className="note-card-footer">
      <time className="note-card-time" title={new Date(note.createdAt).toLocaleString()}>{formatCardTime(note.createdAt)}</time>
      <span className="card-actions">{view === "trash" ? <button className="icon-action restore-action" onClick={() => void restore(note)}>恢复</button> : <>
        <button className={`icon-action ${note.starred ? "active is-pinned-action" : ""}`} aria-label={note.starred ? "取消星标" : "添加星标"} title={note.starred ? "取消星标" : "添加星标"} onClick={() => void update(note, { starred: !note.starred })}>{note.starred ? "★" : "☆"}</button>
        <button className="icon-action" aria-label="复制内容" title="复制内容" onClick={() => void copyNote(note)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" /><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" stroke="currentColor" strokeWidth="1.3" /></svg>
        </button>
        <button className="icon-action danger" aria-label="移到回收站" title="移到回收站" onClick={() => void remove(note)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3.2c0-.4.3-.7.7-.7h2.6c.4 0 .7.3.7.7v1.3M4.5 4.5l.6 8.2c.1.5.5.8 1 .8h3.8c.5 0 .9-.3 1-.8l.6-8.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </>}</span>
    </footer>
  </article>;
}

function localDateKey(value: string) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatCardTime(value: string) {
  const date = new Date(value);
  const key = localDateKey(value);
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const hm = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (key === localDateKey(today.toISOString())) return `今天 ${hm}`;
  if (key === localDateKey(yesterday.toISOString())) return `昨天 ${hm}`;
  if (date.getFullYear() === today.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function Detail({ note, notes, source, materialLinks, verifications, topics, topicMemberships, attachments, editing, setEditing, onBack, onSelect, onOpenTopic, onContinue, saveSource, update, remove, restore, addImages }: { note: Note; notes: Note[]; source?: { url: string; title: string }; materialLinks: NoteMaterialLink[]; verifications: NoteVerification[]; topics: Topic[]; topicMemberships: TopicMembership[]; attachments: Attachment[]; editing: boolean; setEditing: (value: boolean) => void; onBack: () => void; onSelect: (noteID: string) => void; onOpenTopic: (topicID?: string) => void; onContinue: () => void; saveSource: (url: string, title: string) => Promise<void>; update: (note: Note, patch: Partial<Note>) => Promise<void>; remove: (note: Note) => Promise<void>; restore: (note: Note) => Promise<void>; addImages: (files: FileList | File[]) => Promise<void> }) {
  const [title, setTitle] = useState(note.title); const [content, setContent] = useState(note.content); const [lightbox, setLightbox] = useState<string>();
  const [editDraftLoaded, setEditDraftLoaded] = useState(false);
  const [hasEditDraft, setHasEditDraft] = useState(false);
  const [mergingConflict, setMergingConflict] = useState(false);
  const [sourceMode, setSourceMode] = useState(false);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [noteActionsOpen, setNoteActionsOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const titleEditor = useRef<HTMLInputElement>(null);
  const editor = useRef<MarkdownEditorHandle>(null);
  const reader = useRef<HTMLDivElement>(null);
  const initialSelection = useRef<SourceSelection>(undefined);
  const initialViewport = useRef<SourceViewport>(undefined);
  const readingScroll = useRef(0);
  const editButton = useRef<HTMLButtonElement>(null);
  const draftWrites = useRef(Promise.resolve());
  const editorTools = useRef<HTMLDivElement>(null);
  const noteActions = useRef<HTMLDivElement>(null);
  const noteActionsToggle = useRef<HTMLButtonElement>(null);
  const editDraftKey = `draft.note.${note.syncId}`;
  const conflictParent = isConflict(note) && note.continuedFromId ? notes.find(item => item.id === note.continuedFromId) : undefined;
  useEffect(() => {
    let active = true;
    setEditDraftLoaded(false);
    void readLibraryMetadata<EditDraft>(editDraftKey).then(saved => {
      if (!active) return;
      setTitle(saved?.title ?? note.title); setContent(saved?.content ?? note.content);
      setHasEditDraft(Boolean(saved)); setEditDraftLoaded(true);
    });
    return () => { active = false; };
  }, [note.id]);
  useEffect(() => {
    if (!editing && editDraftLoaded && !hasEditDraft) { setTitle(note.title); setContent(note.content); }
  }, [note.updatedAt, editing, editDraftLoaded, hasEditDraft]);
  useEffect(() => {
    if (!editing || !editDraftLoaded) return;
    const changed = title !== note.title || content !== note.content;
    setHasEditDraft(changed);
    // Draft writes must finish in order and survive navigation.
    draftWrites.current = draftWrites.current.then(async () => {
      if (changed) await writeLibraryMetadata(editDraftKey, { title, content } satisfies EditDraft);
      else await deleteLibraryMetadata(editDraftKey);
    }).catch(() => setEditError("草稿未能保存在本机，请先不要关闭页面。"));
  }, [title, content, editing, editDraftLoaded, editDraftKey, note.title, note.content]);
  useEffect(() => {
    if (!mobileToolsOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !editorTools.current?.contains(event.target)) setMobileToolsOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [mobileToolsOpen]);
  useEffect(() => {
    if (!noteActionsOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !noteActions.current?.contains(event.target)) setNoteActionsOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [noteActionsOpen]);
  useLayoutEffect(() => {
    if (editing) editor.current?.focus();
  }, [editing]);
  useEffect(() => {
    const shortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== "e") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.isContentEditable || target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      const button = editButton.current;
      if (!button || button.disabled) return;
      event.preventDefault();
      button.click();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const save = async () => {
    if (saveBusy) return;
    setSaveBusy(true); setEditError("");
    const viewport = editor.current?.getViewport();
    try {
      if (mergingConflict && conflictParent) {
        await update(conflictParent, { title: title.trim() || "未命名记录", content });
        await update(note, { deletedAt: now() });
        onSelect(conflictParent.id);
      } else if (title !== note.title || content !== note.content) {
        await update(note, { title: title.trim() || "未命名记录", content });
      }
      await draftWrites.current;
      await deleteLibraryMetadata(editDraftKey); setHasEditDraft(false); setMergingConflict(false); setEditing(false);
      requestAnimationFrame(() => { restoreReadingViewport(reader.current, viewport); editButton.current?.focus({ preventScroll: true }); });
    } catch (error) {
      setEditError(error instanceof Error ? `保存失败：${error.message}` : "保存失败，修改仍保留在编辑器中。");
    } finally { setSaveBusy(false); }
  };
  const cancel = () => {
    if (saveBusy) return;
    if ((title !== note.title || content !== note.content) && !confirm("放弃这次正文和标题的修改？")) return;
    setTitle(note.title); setContent(note.content); setHasEditDraft(false); setMergingConflict(false); setEditError("");
    draftWrites.current = draftWrites.current.then(() => deleteLibraryMetadata(editDraftKey)).catch(() => setEditError("草稿未能清除，请重新进入编辑后重试。")); setEditing(false);
    requestAnimationFrame(() => {
      window.scrollTo({ top: readingScroll.current });
      editButton.current?.focus({ preventScroll: true });
    });
  };
  const editorKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); cancel(); }
    else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(); }
  };
  const beginEditing = () => {
    if (!note.deletedAt && editDraftLoaded) {
      initialSelection.current = content === note.content ? readingSelection(reader.current, note.content) : undefined;
      initialViewport.current = content === note.content && window.scrollY > 0 ? readingViewport(reader.current) : undefined;
      if (!initialSelection.current && initialViewport.current) initialSelection.current = { anchor: initialViewport.current.position, head: initialViewport.current.position };
      readingScroll.current = window.scrollY;
      setSourceMode(false); setNoteActionsOpen(false); setEditError(""); setEditing(true);
    }
  };
  const beginConflictMerge = () => {
    if (!conflictParent) return;
    setMergingConflict(true); setTitle(conflictParent.title);
    setContent(conflictParent.content === note.content ? conflictParent.content : `${conflictParent.content}\n\n--- 另一设备版本 ---\n\n${note.content}`);
    initialSelection.current = undefined; setSourceMode(false); setEditing(true);
  };
  const editSource = async () => { const url = prompt("来源链接（留空移除）", source?.url || ""); if (url === null) return; const sourceTitle = url ? prompt("来源标题（可选）", source?.title || "") : ""; if (sourceTitle === null) return; await saveSource(url.trim(), sourceTitle.trim()); };

  const resolveConflict = async (replaceOriginal: boolean) => {
    if (!conflictParent) return;
    if (replaceOriginal) {
      const cleanTitle = note.title.replace(/^同步冲突：/, "");
      await update(conflictParent, { title: cleanTitle || "未命名记录", content: note.content, starred: note.starred });
    }
    await update(note, { deletedAt: now() });
    onSelect(conflictParent.id);
  };
  return <section className="detail-view"><header className={`note-toolbar ${editing ? "is-editing" : ""}`}><button className="text-button note-back" onClick={onBack}>← 返回</button><div className="note-toolbar-actions">{editing && <div className="edit-actions">{editError && <span className="inline-error" role="alert">{editError}</span>}<span className="shortcut-hint"><kbd>Esc</kbd> 取消 · <kbd>⌘</kbd><kbd>↵</kbd> 保存</span><button className="button button-ghost" disabled={saveBusy} onClick={cancel}>取消</button><button className="button button-primary" disabled={saveBusy} onClick={() => void save()}>{saveBusy ? "保存中…" : mergingConflict ? "保存并解决冲突" : "保存修改"}</button></div>}{!editing ? <>{!note.deletedAt && !conflictParent && <button ref={editButton} className="button button-primary note-edit-action" disabled={!editDraftLoaded} aria-keyshortcuts="e" title="编辑（E）" onMouseDown={event => event.preventDefault()} onClick={beginEditing}>编辑<kbd className="button-shortcut" aria-hidden="true">E</kbd></button>}<button className="text-button note-secondary-action" aria-pressed={note.starred} onClick={() => void update(note, { starred: !note.starred })}>{note.starred ? "★ 已星标" : "☆ 星标"}</button>
      {note.deletedAt && <button className="text-button note-secondary-action" onClick={() => void restore(note)}>恢复</button>}
      <div ref={noteActions} className="note-actions" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setNoteActionsOpen(false); }} onKeyDown={event => {
        if (event.key === "Escape" && noteActionsOpen) { event.preventDefault(); event.stopPropagation(); setNoteActionsOpen(false); noteActionsToggle.current?.focus(); }
      }}>
        <button ref={noteActionsToggle} className="text-button note-actions-toggle" aria-expanded={noteActionsOpen} aria-controls="note-actions-menu" onClick={() => {
          setNoteActionsOpen(value => !value);
          if (!noteActionsOpen) requestAnimationFrame(() => noteActions.current?.querySelector<HTMLButtonElement>(".note-actions-menu button")?.focus());
        }}>更多</button>
        <div id="note-actions-menu" className="note-actions-menu" hidden={!noteActionsOpen} role="group" aria-label="更多操作">
          <CopyButton text={note.content} />
          {!note.deletedAt && <button className="text-button danger" onClick={() => { setNoteActionsOpen(false); void remove(note); }}>移到回收站</button>}
        </div>
      </div></> : null}</div></header>
    <div className="note-detail-layout"><article className={`note-paper ${editing ? "is-editing" : ""}`}>{isConflict(note) && <aside className="conflict-detail"><span><strong>{mergingConflict ? "合并两个版本" : "检测到另一设备的并发修改"}</strong><small>{mergingConflict ? "编辑合并后的正文并保存；完成后冲突记录会自动移入回收站。" : conflictParent ? `原版本“${conflictParent.title}”仍然保留，请明确选择处理方式。` : "原版本仍然保留，可编辑本记录完成手动合并。"}</small></span>{!editing && !note.deletedAt && <div className="conflict-actions">{conflictParent && <><button className="button button-secondary" onClick={() => void resolveConflict(false)}>保留当前</button><button className="button button-secondary" onClick={() => void resolveConflict(true)}>使用另一版本</button><button className="button button-primary" onClick={beginConflictMerge}>合并后保存</button></>}</div>}</aside>}<div className="note-origin"><time>{new Date(note.createdAt).toLocaleString()}</time><span>{editing ? mergingConflict ? "正在合并" : "编辑中" : "已保存在本机"}</span></div>
      {editing ? <><div ref={editorTools} className="editor-action-dock" role="toolbar" aria-label="编辑操作"><button className="button button-secondary mobile-editor-tools-toggle" aria-expanded={mobileToolsOpen} aria-controls="editor-tools-menu" onMouseDown={event => event.preventDefault()} onClick={() => setMobileToolsOpen(value => !value)}>工具</button><div id="editor-tools-menu" className="editor-tools" data-mobile-open={mobileToolsOpen}><button className="button button-secondary" aria-pressed={sourceMode} onMouseDown={event => event.preventDefault()} onClick={() => { setMobileToolsOpen(false); setSourceMode(value => !value); editor.current?.focus(); }}>{sourceMode ? "返回实时预览" : "Markdown 源码"}</button><button className="button button-secondary" onMouseDown={event => event.preventDefault()} onClick={() => { setMobileToolsOpen(false); editor.current?.insertCode(); }}>插入代码片段</button><label className="button button-secondary">添加图片<input hidden type="file" accept="image/*" multiple onChange={event => { const files = event.target.files ? [...event.target.files] : []; event.target.value = ""; setMobileToolsOpen(false); if (files.length) void addImages(files); }} /></label><button className="button button-secondary" onClick={() => { setMobileToolsOpen(false); void editSource(); }}>关联来源</button></div></div><input ref={titleEditor} aria-label="记录标题" disabled={saveBusy} className="note-title-input" value={title} onChange={event => setTitle(event.target.value)} onKeyDown={editorKeyDown} enterKeyHint="next" placeholder="标题（可选）" /><MarkdownEditor ref={editor} value={content} onChange={setContent} sourceMode={sourceMode} disabled={saveBusy || !editDraftLoaded} initialSelection={initialSelection.current} initialViewport={initialViewport.current} onSave={() => void save()} onCancel={cancel} onPasteImages={files => void addImages(files)} /></> : conflictParent ? <section className="conflict-compare"><article><header><strong>当前版本</strong><time>{new Date(conflictParent.updatedAt).toLocaleString()}</time></header><h2>{conflictParent.title}</h2><div className="note-rendered"><MarkdownContent content={conflictParent.content} /></div></article><article><header><strong>另一设备版本</strong><time>{new Date(note.updatedAt).toLocaleString()}</time></header><h2>{note.title.replace(/^同步冲突：/, "")}</h2><div className="note-rendered"><MarkdownContent content={note.content} /></div></article></section> : <><h1 className="note-title">{note.title}</h1><div ref={reader} className="note-rendered" onCopy={copyReadingSelection}><MarkdownContent content={note.content} /></div></>}
      {source && <p className="note-source">来源：<a href={source.url} target="_blank" rel="noreferrer">{source.title || source.url}</a></p>}
      <section className="attachments">{attachments.map(item => <AttachmentPreview key={item.id} item={item} onOpen={() => setLightbox(item.id)} onEdit={editing ? async () => { const value = prompt("图片说明或替代文本（可选）", item.altText ?? ""); if (value !== null) await updateAttachmentAlt(item, value.trim().slice(0, 500)); } : undefined} onDelete={editing ? async () => { await deleteAttachment(item); } : undefined} />)}</section>
      {!editing && verifications.length > 0 && <VerificationHistory note={note} verifications={verifications} />}
    </article><NoteContext note={note} notes={notes} materialLinks={materialLinks} topics={topics} topicMemberships={topicMemberships} onSelect={onSelect} onOpenTopic={onOpenTopic} onContinue={onContinue} /></div>
    {lightbox && <ImageLightbox items={attachments} selectedID={lightbox} onSelect={setLightbox} onClose={() => setLightbox(undefined)} />}
  </section>;
}

function VerificationHistory({ note, verifications }: { note: Note; verifications: NoteVerification[] }) {
  const history = [...verifications].sort((left, right) => right.verifiedAt.localeCompare(left.verifiedAt));
  return <details className="legacy-details"><summary>以往的使用记录</summary><p className="muted">{verificationLabel(note, verifications)}</p><div className="verification-history">{history.map(item => <article key={item.id}><span className={`verification-result ${item.result}`}><strong>{item.result === "success" ? "成功" : item.result === "partial" ? "部分成功" : "失败"}</strong><small>{item.noteRevision === note.revision ? "当前版本" : "较早版本"}</small></span><span><b>{item.environment}</b><time>{new Date(item.verifiedAt).toLocaleString()}</time>{item.comment && <p>{item.comment}</p>}</span></article>)}</div></details>;
}

function NoteContext({ note, notes, materialLinks, topics, topicMemberships, onSelect, onOpenTopic, onContinue }: { note: Note; notes: Note[]; materialLinks: NoteMaterialLink[]; topics: Topic[]; topicMemberships: TopicMembership[]; onSelect: (noteID: string) => void; onOpenTopic: (topicID?: string) => void; onContinue: () => void }) {
  const parentID = !isConflict(note) ? note.continuedFromId : undefined;
  const parent = parentID ? notes.find(item => item.id === parentID) : undefined;
  const continuations = notes.filter(item => item.continuedFromId === note.id && !item.deletedAt && !isConflict(item)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const sourceMaterialIDs = new Set(materialLinks.filter(link => link.noteId === note.id).map(link => link.materialId));
  if (note.derivedFromId) sourceMaterialIDs.add(note.derivedFromId);
  const sourceMaterials = [...sourceMaterialIDs].map(id => notes.find(item => item.id === id)).filter((item): item is Note => Boolean(item));
  const derivedNoteIDs = new Set(materialLinks.filter(link => link.materialId === note.id).map(link => link.noteId));
  for (const item of notes) if (item.derivedFromId === note.id) derivedNoteIDs.add(item.id);
  const derivedNotes = [...derivedNoteIDs].map(id => notes.find(item => item.id === id)).filter((item): item is Note => Boolean(item && !item.deletedAt)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const timeline = notes.filter(item => ((!item.deletedAt && item.kind !== "material") || item.id === note.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const currentIndex = timeline.findIndex(item => item.id === note.id);
  const context = timeline.slice(Math.max(0, currentIndex - 2), currentIndex + 3);
  const membershipByTopic = new Map(topicMemberships.map(membership => [membership.topicId, membership]));
  const joinedTopics = topics.filter(topic => membershipByTopic.has(topic.id));

  return <aside className="context-rail">
    {joinedTopics.length > 0 && <section className="context-section"><h2>所属空间</h2>{joinedTopics.map(topic => <button key={topic.id} className="text-button" onClick={() => onOpenTopic(topic.id)}>{topic.name}{topic.archivedAt ? "（已归档）" : ""}</button>)}</section>}
    {(sourceMaterials.length > 0 || derivedNotes.length > 0) && <details className="legacy-details"><summary>以往的归类与来源</summary>
      {sourceMaterials.length > 0 && <section className="context-section"><h2>提炼自</h2>{sourceMaterials.map(item => <button className="related-note" key={item.id} onClick={() => onSelect(item.id)}>{item.title}{item.deletedAt && "（已在回收站）"}</button>)}</section>}
      {derivedNotes.length > 0 && <section className="context-section"><h2>相关记录</h2>{derivedNotes.map(item => <button className="related-note" key={item.id} onClick={() => onSelect(item.id)}>{item.title}</button>)}</section>}
    </details>}
    {note.kind !== "material" && <section className="context-section" aria-label="续写关系">{(parentID || continuations.length > 0) && <h2>接着想</h2>}
      {parentID && <div className="continuation-group"><h3>续写自</h3>{parent ? <button className="related-note" onClick={() => onSelect(parent.id)}><span>{parent.title}</span><time>{new Date(parent.createdAt).toLocaleString()}</time>{parent.deletedAt && <small>已在回收站</small>}</button> : <p className="context-copy">原记录暂不可用，关联仍保留。</p>}</div>}
      {continuations.length > 0 && <div className="continuation-group"><h3>后续续写{continuations.length > 0 && <span>{continuations.length}</span>}</h3>{continuations.length ? <div className="related-notes">{continuations.map(item => <button className="related-note" key={item.id} onClick={() => onSelect(item.id)}><span>{item.title}</span><time>{new Date(item.createdAt).toLocaleString()}</time></button>)}</div> : null}</div>}
      {!note.deletedAt && <button className="button button-secondary button-wide" onClick={onContinue}>继续写</button>}
    </section>}
    {note.kind !== "material" && <details className="context-section"><summary>当时的记录</summary><section aria-label="当时的记录"><div className="context-timeline">{context.map(item => <div className={`context-item ${item.id === note.id ? "current" : ""}`} key={item.id}><button aria-current={item.id === note.id ? "true" : undefined} onClick={() => item.id !== note.id && onSelect(item.id)}><time>{new Date(item.createdAt).toLocaleString()}</time><span>{item.title}</span></button></div>)}</div></section></details>}
  </aside>;
}

function AttachmentPreview({ item, onOpen, onEdit, onDelete }: { item: Attachment; onOpen: () => void; onEdit?: () => Promise<void>; onDelete?: () => Promise<void> }) {
  const [url, setURL] = useState("");
  useEffect(() => { const value = URL.createObjectURL(item.blob); setURL(value); return () => URL.revokeObjectURL(value); }, [item.blob]);
  return <span className="attachment-thumb"><button onClick={onOpen}><img src={url} alt={item.altText || item.originalName} loading="lazy" /></button><small>{item.altText || item.originalName}</small>{onEdit && <button className="attachment-caption" aria-label={`编辑 ${item.originalName} 的图片说明`} onClick={() => void onEdit()}>说明</button>}{onDelete && <button className="attachment-delete" aria-label={`移除 ${item.originalName}`} onClick={() => void onDelete()}>×</button>}</span>;
}

function ImageLightbox({ items, selectedID, onSelect, onClose }: { items: Attachment[]; selectedID: string; onSelect: (id: string) => void; onClose: () => void }) {
  const index = Math.max(0, items.findIndex(item => item.id === selectedID));
  const item = items[index];
  const [url, setURL] = useState("");
  const [copyState, setCopyState] = useState("复制");
  const selectOffset = (offset: number) => {
    if (items.length < 2) return;
    onSelect(items[(index + offset + items.length) % items.length].id);
  };
  useEffect(() => {
    if (!item) return;
    const value = URL.createObjectURL(item.blob);
    setURL(value);
    return () => URL.revokeObjectURL(value);
  }, [item]);
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      else if (event.key === "ArrowLeft") selectOffset(-1);
      else if (event.key === "ArrowRight") selectOffset(1);
    };
    addEventListener("keydown", keydown);
    return () => removeEventListener("keydown", keydown);
  }, [index, items]);
  if (!item) return null;
  const downloadImage = () => {
    const link = document.createElement("a");
    link.href = url; link.download = item.originalName || "thoughtglean-image"; link.click();
  };
  const copyImage = async () => {
    try {
      if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("当前浏览器不支持复制图片");
      let blob = item.blob;
      if (blob.type !== "image/png") {
        const bitmap = await createImageBitmap(blob); const canvas = document.createElement("canvas");
        canvas.width = bitmap.width; canvas.height = bitmap.height; canvas.getContext("2d")?.drawImage(bitmap, 0, 0); bitmap.close();
        blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("无法转换图片")), "image/png"));
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]); setCopyState("已复制");
      window.setTimeout(() => setCopyState("复制"), 1800);
    } catch (error) { setCopyState(error instanceof Error ? error.message : "复制失败"); }
  };
  return <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={`查看图片 ${item.originalName}`} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header><span>{index + 1} / {items.length} · {item.originalName} · {formatBytes(item.byteSize)}</span><div><button onClick={() => void copyImage()}>{copyState}</button><button onClick={downloadImage}>下载原图</button><button autoFocus onClick={onClose}>关闭</button></div></header>
    {items.length > 1 && <button className="lightbox-previous" aria-label="上一张图片" onClick={() => selectOffset(-1)}>‹</button>}
    <img src={url} alt={item.originalName} />
    {items.length > 1 && <button className="lightbox-next" aria-label="下一张图片" onClick={() => selectOffset(1)}>›</button>}
  </div>;
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / 1024 / 1024).toFixed(1)} MiB`;
}
