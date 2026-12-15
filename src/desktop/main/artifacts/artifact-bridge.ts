// Main's end of an artifact page's `window.damocles` calls (docs/artifacts.md "Saved state", "Page actions", docs/invariants.md
// "Artifacts"): every call is hostile until its sender, shape, bounds and rate pass, and then goes only to the tab's host
// chat's own core.
import { randomUUID } from 'node:crypto';
import type { IpcMain, WebContents, WebFrameMain } from 'electron';
import { ARTIFACT_PAGE_CHANNEL, MAX_ARTIFACT_TOOL_CALLS_IN_FLIGHT, type ArtifactActionRequest, type ArtifactPageError, type ArtifactPageResult, type ArtifactStateRequest } from '../../../shared/artifact-page-api';
import type { ArtifactStateSnapshot } from '../../../shared/artifact-check';
import type { LocalizedText } from '../../../shared/localized-text';
import type { ArtifactModelAnswer, ArtifactModelRequest, ArtifactOpenFileAnswer, ArtifactSendAnswer, ArtifactToolAnswer } from '../../../shared/types/artifacts';
import { ARTIFACT_CHECK_STATE_CHANNEL, isStateRequest, newPageRate, pageCallRefusal, parseArtifactPageRequest, type PageRate } from '../../preload/artifact-page-channels';
import { originOf } from '../security';
import type { ArtifactViewTarget } from './artifact-session';

/** A live artifact view: its own `damocles-artifact://<token>` origin and the artifact its tab shows in its host chat. */
export interface ArtifactPageView {
  readonly origin: string;
  readonly target: ArtifactViewTarget;
  // takes the grant the last primary click or activation key main observed in the shown view left; true once per grant
  readonly takeGesture: () => boolean;
  // aborts when the view's document goes: it navigates, the view is destroyed or its tab closes
  readonly document: AbortSignal;
}

/** An artifact view from main's close of it until its webContents is destroyed, while its page still runs. */
export interface ClosingArtifactView {
  readonly origin: string;
  readonly target: ArtifactViewTarget;
  // its saved state calls still run; false once a clear of its artifact started, so none saves a cleared value back
  readonly state: boolean;
}

/** The page actions on the host chat's own core (feature artifacts.actions), which resolves the artifact and checks the chat may open it. */
export interface ArtifactActionCalls {
  sendToChat(target: ArtifactViewTarget, text: string): Promise<ArtifactSendAnswer>;
  openFile(target: ArtifactViewTarget, path: string, line: number): Promise<ArtifactOpenFileAnswer>;
  model(target: ArtifactViewTarget, request: ArtifactModelRequest, signal: AbortSignal): Promise<ArtifactModelAnswer>;
  // feature artifacts.liveData; `callId` names the call in the access prompt core raises for it
  toolCall(target: ArtifactViewTarget, callId: string, name: string, json: string, signal: AbortSignal): Promise<ArtifactToolAnswer>;
}

/** A model call in flight: the view whose page made it and its tab's host chat. */
export interface ArtifactModelCall {
  readonly contents: WebContents;
  readonly target: ArtifactViewTarget;
}

/** A tool call in flight: its id, the view whose page made it and its tab's host chat. */
export interface ArtifactToolCall extends ArtifactModelCall {
  readonly callId: string;
}

export interface ArtifactBridge {
  // the model call in flight for the artifact on the authority; there is at most one
  modelCall(authority: string, artifactId: string): ArtifactModelCall | undefined;
  // the tool call in flight with this id
  toolCall(callId: string): ArtifactToolCall | undefined;
}

/** The artifacts.state* calls on the host chat's own core, which resolves the artifact and checks the chat may open it. */
export interface ArtifactStateCalls {
  get(target: ArtifactViewTarget, key: string): Promise<{ readonly json: string } | undefined>;
  set(target: ArtifactViewTarget, key: string, json: string): Promise<{ readonly bytes: number } | 'quotaExceeded'>;
  remove(target: ArtifactViewTarget, key: string): Promise<{ readonly bytes: number }>;
  keys(target: ArtifactViewTarget): Promise<{ readonly keys: readonly string[]; readonly bytes: number }>;
}

export interface ArtifactBridgeDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>;
  // the live artifact view whose webContents this is, else undefined
  readonly viewOf: (contents: WebContents) => ArtifactPageView | undefined;
  // the closing artifact view whose webContents this is, else undefined
  readonly closingViewOf: (contents: WebContents) => ClosingArtifactView | undefined;
  // the authority's core serves artifacts.state now
  readonly stateSupported: (authority: string) => boolean;
  readonly state: ArtifactStateCalls;
  // the artifact's saved state size after a call that reported it
  readonly stateBytes: (target: ArtifactViewTarget, bytes: number) => void;
  // the authority's core serves artifacts.actions now
  readonly actionsSupported: (authority: string) => boolean;
  readonly actions: ArtifactActionCalls;
  // a model call settled: the access bar its tab may show for it goes
  readonly modelCallSettled: (call: ArtifactModelCall) => void;
  // the authority's core serves artifacts.liveData now
  readonly liveDataSupported: (authority: string) => boolean;
  // a tool call settled: the access bar its tab may show for it goes
  readonly toolCallSettled: (call: ArtifactToolCall) => void;
  // the host chat's reason in the app's language
  readonly render: (text: LocalizedText) => string;
  readonly log: (line: string) => void;
  // milliseconds on a clock that never goes back
  readonly now?: () => number;
}

export interface ArtifactBridgeEvent {
  readonly sender: WebContents;
  readonly senderFrame: Pick<WebFrameMain, 'detached' | 'processId' | 'routingId' | 'url' | 'origin'> | null;
}

interface ViewRate {
  readonly page: PageRate;
  overflowLogged: boolean;
}

const refused = (error: Extract<ArtifactPageResult, { ok: false }>['error']): ArtifactPageResult => ({ ok: false, error });
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Why `event` is not a page call main accepts: the sender must be a live or closing artifact view, the frame its current main
 * frame (a stale document's frame is detached or reads null; a WebFrameMain wrapper's identity is not stable, its process and
 * routing ids are), and both the committed URL's origin and Chromium's security origin the view's own. Undefined when it passes.
 */
export function senderRefusal(event: ArtifactBridgeEvent, view: Pick<ArtifactPageView, 'origin'> | undefined): string | undefined {
  if (!view) return 'not a live artifact view';
  const frame = event.senderFrame;
  if (frame === null || frame.detached) return 'a frame that is gone';
  const main = event.sender.mainFrame;
  if (frame.processId !== main.processId || frame.routingId !== main.routingId) return 'not its main frame';
  if (originOf(frame.url) !== view.origin || frame.origin !== view.origin) return 'another origin';
  return undefined;
}

// state gets in flight at once while a snapshot is read
const SNAPSHOT_READS = 32;

/**
 * The artifact's saved state as its core holds it now, `[key, json][]`, through artifacts.stateKeys and artifacts.stateGet: the
 * snapshot an artifact check's page reads. A key removed between the two calls is left out.
 */
export async function readStateSnapshot(state: Pick<ArtifactStateCalls, 'keys' | 'get'>, target: ArtifactViewTarget, signal: AbortSignal): Promise<Array<[string, string]>> {
  const { keys } = await state.keys(target);
  const entries: Array<[string, string]> = [];
  for (let at = 0; at < keys.length; at += SNAPSHOT_READS) {
    signal.throwIfAborted();
    const read = await Promise.all(keys.slice(at, at + SNAPSHOT_READS).map(async (key) => [key, (await state.get(target, key))?.json] as const));
    for (const [key, json] of read) if (json !== undefined) entries.push([key, json]);
  }
  return entries;
}

/**
 * The saved state a check's or render's page reads: the snapshot its core sent with the request, else, from a core before
 * ARTIFACTS_STATE_SNAPSHOT_FEATURE, `readStateSnapshot` through `state`; none from a core without saved state (`state` undefined).
 */
export async function requestStateSnapshot(sent: ArtifactStateSnapshot | undefined, state: Pick<ArtifactStateCalls, 'keys' | 'get'> | undefined, target: ArtifactViewTarget, signal: AbortSignal): Promise<ArtifactStateSnapshot> {
  if (sent !== undefined) return sent;
  return state ? readStateSnapshot(state, target, signal) : [];
}

export interface CheckStateDeps {
  readonly ipcMain: Pick<IpcMain, 'handle'>;
  // the saved state main sent with the run whose page has `origin`, `[]` for an export's; undefined for no run's page
  readonly snapshotOf: (origin: string) => readonly (readonly [string, string])[] | undefined;
  readonly log: (line: string) => void;
}

/**
 * The design renderer process's end of a check-mode page's one call: its run's saved state snapshot, only to that run's page
 * from its main frame and origin. The page's writes stay in its own memory, so none reaches main, core or state.json.
 */
export function installCheckStateSnapshot(deps: CheckStateDeps): void {
  deps.ipcMain.handle(ARTIFACT_CHECK_STATE_CHANNEL, (event) => {
    const bridgeEvent = event as ArtifactBridgeEvent;
    const origin = bridgeEvent.sender.isDestroyed() ? undefined : originOf(bridgeEvent.sender.getURL());
    const snapshot = origin === undefined ? undefined : deps.snapshotOf(origin);
    const refusal = senderRefusal(bridgeEvent, snapshot && origin !== undefined ? { origin } : undefined);
    if (refusal !== undefined || !snapshot) {
      deps.log(`[design-renderer] refused a check page's saved state call from webContents ${bridgeEvent.sender.id}: ${refusal}`);
      // answered, never thrown: a reload or navigation detaches a document whose call is still on its way, and Electron logs a throwing handler
      return null;
    }
    return snapshot;
  });
}

const modelKey = (authority: string, artifactId: string): string => `${authority}\n${artifactId}`;

const MODEL_REFUSALS: Readonly<Record<Extract<ArtifactModelAnswer, { readonly refused: unknown }>['refused'], ArtifactPageError>> = {
  denied: 'denied', refused: 'refused', failed: 'failed', timeout: 'timeout',
};

/** Registers the one handler of the page channel. Call once per process. */
export function installArtifactBridge(deps: ArtifactBridgeDeps): ArtifactBridge {
  const now = deps.now ?? (() => performance.now());
  // a view's buckets live as long as its webContents
  const rates = new Map<WebContents, ViewRate>();
  const modelCalls = new Map<string, ArtifactModelCall>();
  const toolCalls = new Map<string, ArtifactToolCall>();
  const toolCallsOf = new Map<WebContents, number>();

  const rateOf = (contents: WebContents): ViewRate => {
    let rate = rates.get(contents);
    if (!rate) {
      rate = { page: newPageRate(now()), overflowLogged: false };
      rates.set(contents, rate);
      contents.once('destroyed', () => rates.delete(contents));
    }
    return rate;
  };

  const forward = async (target: ArtifactViewTarget, request: ArtifactStateRequest): Promise<ArtifactPageResult> => {
    if (request.op === 'state.get') {
      const found = await deps.state.get(target, request.args[0]);
      return found ? { ok: true, value: found.json } : { ok: true };
    }
    if (request.op === 'state.keys') {
      const { keys, bytes } = await deps.state.keys(target);
      deps.stateBytes(target, bytes);
      return { ok: true, value: keys };
    }
    const answer = request.op === 'state.set' ? await deps.state.set(target, request.args[0], request.args[1]) : await deps.state.remove(target, request.args[0]);
    if (answer === 'quotaExceeded') return refused('quotaExceeded');
    deps.stateBytes(target, answer.bytes);
    return { ok: true };
  };

  // A page reads its tools as it opens, so a tool call takes no click grant; a view has at most MAX_ARTIFACT_TOOL_CALLS_IN_FLIGHT.
  const tool = async (contents: WebContents, view: ArtifactPageView, [name, json]: readonly [string, string]): Promise<ArtifactPageResult> => {
    const { target } = view;
    if (!deps.liveDataSupported(target.authority)) return refused('unavailable');
    const running = toolCallsOf.get(contents) ?? 0;
    if (running >= MAX_ARTIFACT_TOOL_CALLS_IN_FLIGHT) return refused('busy');
    toolCallsOf.set(contents, running + 1);
    const call: ArtifactToolCall = { callId: randomUUID(), contents, target };
    toolCalls.set(call.callId, call);
    try {
      const answer = await deps.actions.toolCall(target, call.callId, name, json, view.document);
      if ('refused' in answer) return { ok: false, error: 'refused', message: deps.render(answer.refused) };
      return { ok: true, value: { text: answer.text, isError: answer.isError === true } };
    } catch (err) {
      if (view.document.aborted) return refused('cancelled');
      deps.log(`[artifacts] tools.call of artifact ${target.artifactId} failed: ${errorText(err)}`);
      return refused('unavailable');
    } finally {
      toolCalls.delete(call.callId);
      const left = (toolCallsOf.get(contents) ?? 1) - 1;
      if (left > 0) toolCallsOf.set(contents, left);
      else toolCallsOf.delete(contents);
      deps.toolCallSettled(call);
    }
  };

  // Each call takes the view's click grant, and an artifact has one model call in flight whichever view of it asks.
  const act = async (contents: WebContents, view: ArtifactPageView, request: ArtifactActionRequest): Promise<ArtifactPageResult> => {
    const { target } = view;
    if (request.op === 'tools.call') return tool(contents, view, request.args);
    if (!deps.actionsSupported(target.authority)) return refused('unavailable');
    if (!view.takeGesture()) {
      deps.log(`[artifacts] refused ${request.op} of artifact ${target.artifactId}: no click or key in the page before it`);
      return refused('noGesture');
    }
    if (request.op === 'model.complete') return model(contents, view, request.args);
    try {
      const answer = request.op === 'chat.send' ? await deps.actions.sendToChat(target, request.args[0]) : await deps.actions.openFile(target, request.args[0], request.args[1]);
      return answer === 'refused' ? refused('refused') : { ok: true };
    } catch (err) {
      deps.log(`[artifacts] ${request.op} of artifact ${target.artifactId} failed: ${errorText(err)}`);
      return refused('unavailable');
    }
  };

  const model = async (contents: WebContents, view: ArtifactPageView, [prompt, system, maxTokens]: readonly [string, string | null, number | null]): Promise<ArtifactPageResult> => {
    const { target } = view;
    const key = modelKey(target.authority, target.artifactId);
    if (modelCalls.has(key)) return refused('busy');
    const call: ArtifactModelCall = { contents, target };
    modelCalls.set(key, call);
    try {
      const request: ArtifactModelRequest = { prompt, ...(system !== null ? { system } : {}), ...(maxTokens !== null ? { maxTokens } : {}) };
      const answer = await deps.actions.model(target, request, view.document);
      return 'reply' in answer ? { ok: true, value: answer.reply } : refused(MODEL_REFUSALS[answer.refused]);
    } catch (err) {
      if (view.document.aborted) return refused('cancelled');
      deps.log(`[artifacts] model.complete of artifact ${target.artifactId} failed: ${errorText(err)}`);
      return refused('unavailable');
    } finally {
      modelCalls.delete(key);
      deps.modelCallSettled(call);
    }
  };

  deps.ipcMain.handle(ARTIFACT_PAGE_CHANNEL, async (event, raw: unknown): Promise<ArtifactPageResult> => {
    const bridgeEvent = event as ArtifactBridgeEvent;
    const destroyed = bridgeEvent.sender.isDestroyed();
    const live = destroyed ? undefined : deps.viewOf(bridgeEvent.sender);
    const closing = destroyed || live ? undefined : deps.closingViewOf(bridgeEvent.sender);
    const view = live ?? closing;
    const refusal = senderRefusal(bridgeEvent, view);
    if (refusal !== undefined || !view) {
      // never the frame's URL: its host is the view's token
      deps.log(`[artifacts] refused a page call from webContents ${bridgeEvent.sender.id}${view ? ` of artifact ${view.target.artifactId}` : ''}: ${refusal}`);
      // answered, never thrown: a reload or navigation detaches a document whose call is still on its way, and Electron logs a throwing handler
      return refused('unavailable');
    }
    const { target } = view;
    const request = parseArtifactPageRequest(raw);
    if (!request) return refused('invalid');
    // a closing view takes no click and acts on nothing; its saved state calls already sent still land
    if (!live && !(closing?.state === true && isStateRequest(request))) return refused('unavailable');
    const rate = rateOf(bridgeEvent.sender);
    const bounds = pageCallRefusal(request, rate.page, now());
    if (bounds === 'rateLimited' && isStateRequest(request) && !rate.overflowLogged) {
      rate.overflowLogged = true;
      deps.log(`[artifacts] the page of artifact ${target.artifactId} passed its saved state call rate; its calls are refused until it slows`);
    }
    if (bounds) return refused(bounds);
    if (!isStateRequest(request)) return live ? act(bridgeEvent.sender, live, request) : refused('unavailable');
    if (!deps.stateSupported(target.authority)) return refused('unavailable');
    try {
      return await forward(target, request);
    } catch (err) {
      deps.log(`[artifacts] ${request.op} of artifact ${target.artifactId} failed: ${errorText(err)}`);
      return refused('unavailable');
    }
  });

  return { modelCall: (authority, artifactId) => modelCalls.get(modelKey(authority, artifactId)), toolCall: (callId) => toolCalls.get(callId) };
}
