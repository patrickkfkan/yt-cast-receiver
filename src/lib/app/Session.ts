import EventEmitter from 'events';
import AbortController from 'abort-controller';
import fetch from 'node-fetch';
import { v4 as uuidv4 } from 'uuid';
import AsyncTaskQueue, { Task } from '../utils/AsyncTaskQueue.js';
import BindParams from './BindParams.js';
import Message from './Message.js';
import RPCConnection from './RPCConnection.js';
import PairingCodeRequestService from './PairingCodeRequestService.js';
import { BadResponseError, ConnectionError, DataError, IncompleteAPIDataError, SessionError } from '../utils/Errors.js';
import Logger from '../utils/Logger.js';
import { CLIENTS, STATUSES, URLS } from '../Constants.js';
import { ValueOf } from '../utils/Type.js';
import Client from './Client.js';
import DataStore from '../utils/DataStore.js';

/**
 * @internal
 *
 * Data obtained from YouTube specific to a {@link Screen}.
 */
export interface LoungeToken {
  expiration: number; // Date in milliseconds
  loungeToken: string;
  loungeTokenLifespanMs: number;
  refreshIntervalInMillis: number;
  screenId: string; // Passed back in `get_lounge_token_batch` response
}

/**
 * @internal
 *
 * Identifying info for a {@link YouTubeCastReceiver} instance.
*/
export interface Screen {
  /** Screen Id obtained from YouTube */
  id?: string;

  /**
   * Secret YouTube issues with the screen Id. Sent with lounge requests; without it,
   * YouTube Music ignores the screen's playback state (since December 2026).
   */
  secret?: string;

  /** Screen name */
  name: string;

  /** Screen app */
  app: string;
}

/** @internal */
export interface SessionOptions {
  client: Client;
  screenName: string;
  screenApp: string;
  brand: string;
  model: string;
  dataStore: DataStore | null;
  logger: Logger;
}

export interface MDXContext {
  deviceId?: string;
  screenId?: string;
  screenIdSecret?: string;
}

type SessionStatus = ValueOf<typeof STATUSES> | 'refreshing';

/**
 * @internal
 *
 * The `Session` class encapsulates the process of setting up the environment for casting:
 *
 * ```
 * const session = new Session(options);
 *
 * // Casting not yet possible
 *
 * await session.begin();
 *
 * // Casting now possible.
 * ```
 *
 * To receive incoming messages, add `messages` event listener:
 * ```
 * session.on('messages', (messages: Message[]) => { // handle messages... });
 * ```
 *
 * To send a message:
 * ```
 * session.sendMessage(message: Message | Message[]);
 * ```
 *
 * To disable casting:
 * ```
 * await session.end();
 * ```
 */
export default class Session extends EventEmitter {

  #client: Client;
  #screen: Screen;
  #bindParams: BindParams;
  #rpcConnection: RPCConnection | null;
  #ofs: number;
  #dataStore: DataStore | null;
  #logger: Logger;
  #taskQueue: AsyncTaskQueue;
  #deferredMessages: Record<string, {
    task: SendMessageTask,
    timeout: NodeJS.Timeout
  }>;
  #loungeTokenRefreshTimer: NodeJS.Timeout | null;
  #sessionEpoch: number;
  #pairingCodeRequestService: PairingCodeRequestService;
  #status: SessionStatus;

  constructor(options: SessionOptions) {
    super();
    this.#client = options.client || CLIENTS.YT;
    this.#screen = {
      name: options.screenName,
      app: options.screenApp
    };
    this.#bindParams = new BindParams({
      theme: this.#client.theme,
      deviceId: uuidv4(),
      screenName: this.#screen.name,
      screenApp: this.#screen.app,
      brand: options.brand,
      model: options.model
    });
    this.#dataStore = options.dataStore;
    this.#logger = options.logger;
    this.#taskQueue = new AsyncTaskQueue();
    this.#deferredMessages = {};
    this.#rpcConnection = null;
    this.#loungeTokenRefreshTimer = null;
    this.#sessionEpoch = 0;
    this.#pairingCodeRequestService = new PairingCodeRequestService(this.#screen, this.#bindParams);
    this.#status = STATUSES.STOPPED;
  }

  async begin(): Promise<void> {
    const isRefreshing = this.#status === 'refreshing';
    if (this.#status !== STATUSES.STOPPED && !isRefreshing) {
      return;
    }

    const epoch = this.#sessionEpoch;

    if (!isRefreshing) {
      this.#status = STATUSES.STARTING;
      this.#taskQueue.setAutoStart(true);
      this.#taskQueue.start();
    }

    // Use stored MDX context if session is not refreshing or restarting (screenId: undefined).
    const mdxContextStorageKey = `mdxContext.${this.#client.theme}`;
    let isScreenIdFromDataStore = false;
    if (!isRefreshing && !this.#screen.id && this.#dataStore) {
      const storedMdxContext = await this.#dataStore.get<MDXContext>(mdxContextStorageKey);
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Configuring session with stored MDX context:`,
        storedMdxContext ? {
          deviceId: storedMdxContext.deviceId,
          screenId: storedMdxContext.screenId,
          hasSecret: Boolean(storedMdxContext.screenIdSecret)
        } : null);
      if (storedMdxContext) {
        this.#bindParams.updateWithMdxContext(storedMdxContext);
      }
      // A screen Id stored without a valid secret (by an earlier version) is not used;
      // A fresh one, with a secret, is generated instead.
      const storedScreenId = typeof storedMdxContext?.screenId === 'string' ? storedMdxContext.screenId.trim() : '';
      const storedSecret = typeof storedMdxContext?.screenIdSecret === 'string' ? storedMdxContext.screenIdSecret.trim() : '';
      if (storedScreenId && storedSecret) {
        this.#setScreenId(storedScreenId, storedSecret);
        isScreenIdFromDataStore = true;
      }
    }

    if (this.#isStale(epoch)) {
      return;
    }

    // 1. Generate screenId and complete `Screen` info.
    //    - Do not generate if already available, e.g. if refreshing session.
    // 2. With `Screen`, obtain `LoungeToken`.
    // 3. With `Screen` and `LoungeToken`, obtain session-specific params.
    // 4. Finally, with all the above info, create `RPCConnection` to receive remote messages.

    const establishBind = async (): Promise<LoungeToken | null> => {
      const loungeToken = await this.#getLoungeToken();
      if (this.#isStale(epoch)) {
        return null;
      }
      this.#bindParams.updateWithLoungeToken(loungeToken);

      const initSessionMessages = await this.#getInitSessionMessages();
      if (this.#isStale(epoch)) {
        return null;
      }
      for (const cmd of initSessionMessages) {
        if (cmd.name === 'c' || cmd.name === 'S') {
          this.#bindParams.updateWithMessage(cmd);
        }
        else if (cmd.name === 'loungeStatus') {
          this.#handleMessage([ cmd ]);
        }
      }
      // Test if we can start posting state / rpc
      try {
        this.#bindParams.toQueryString('rpc');
      }
      catch (err) {
        if (err instanceof IncompleteAPIDataError) {
          throw new IncompleteAPIDataError(`(${this.#client.name}) Query string test failed`, (err as IncompleteAPIDataError).info?.missing as string[]);
        }
        throw err;
      }
      return loungeToken;
    };

    const isRejectedCredential = (err: unknown): boolean =>
      (err instanceof BadResponseError && [ 400, 401, 403 ].includes(err.info?.response?.status)) ||
      err instanceof IncompleteAPIDataError ||
      (err instanceof DataError && err.cause?.message === 'Missing lounge token in response');

    let error;
    let loungeToken: LoungeToken | null = null;
    try {
      this.#ofs = 0;
      if (!this.#screen.id) {
        const { screenId, screenIdSecret } = await this.#generateScreenId();
        if (this.#isStale(epoch)) {
          return;
        }
        this.#setScreenId(screenId, screenIdSecret);
      }

      try {
        loungeToken = await establishBind();
      }
      catch (err) {
        if (this.#isStale(epoch)) {
          return;
        }
        if (!isScreenIdFromDataStore || !isRejectedCredential(err)) {
          throw err;
        }
        // Stored screenId/screenIdSecret was explicitly rejected; generate a fresh pair once.
        this.#logger.error(`[yt-cast-receiver] (${this.#client.name}) Stored MDX context (${this.#screen.id}) rejected:`,
          err, 'Going to generate fresh screen Id and try again...');
        isScreenIdFromDataStore = false;
        this.#bindParams.reset();
        const { screenId, screenIdSecret } = await this.#generateScreenId();
        if (this.#isStale(epoch)) {
          return;
        }
        this.#setScreenId(screenId, screenIdSecret);
        loungeToken = await establishBind();
      }
    }
    catch (err) {
      error = new SessionError(`(${this.#client.name}) Failed to establish session`, err);
    }

    if (this.#isStale(epoch)) {
      return;
    }

    if (!error) {

      const rpc = new RPCConnection({
        bindParams: this.#bindParams,
        logger: this.#logger
      });
      this.#rpcConnection = rpc;

      rpc.on('messages', this.#handleMessage.bind(this));
      rpc.on('terminate', (termError) => {
        if (this.#isStale(epoch)) {
          return;
        }
        this.#logger.error(`[yt-cast-receiver] (${this.#client.name}) RPC connection terminated due to error:`, termError);
        this.#refreshLoungeToken().catch((refreshError) => {
          this.end(refreshError);
        });
      });

      try {
        await rpc.connect();
        if (this.#isStale(epoch)) {
          rpc.removeAllListeners();
          rpc.close();
          if (this.#rpcConnection === rpc) {
            this.#rpcConnection = null;
          }
          return;
        }
        this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Session established.`);

        // Refresh `LoungeToken` upon its expiry
        this.#clearLoungeTokenRefreshTimer();
        this.#loungeTokenRefreshTimer = setTimeout(async () => {
          if (this.#isStale(epoch)) {
            return;
          }
          try {
            await this.#refreshLoungeToken();
          }
          catch (refreshError) {
            // Session must end if `LoungeToken` can't be obtained
            await this.end(refreshError);
          }
        }, loungeToken?.refreshIntervalInMillis || 1123200000); // Fallback to 13 days

        if (!isRefreshing) {
          this.#status = STATUSES.RUNNING;
        }
      }
      catch (err) {
        error = new SessionError(`(${this.#client.name}) Failed to establish session`, err);
      }
    }

    if (this.#isStale(epoch)) {
      return;
    }

    if (error) {
      // Refreshing happens internally, so we need to emit the error instead of
      // Throwing it (i.e. don't pass it to `end()`).
      if (isRefreshing) {
        await this.end(error);
      }
      else {
        try {
          await this.end();
        }
        catch (err) {
          // Do nothing - we're quitting anyway.
        }

        throw error;
      }
    }
    else if (this.#dataStore) {
      // Session started successfully - store MDX context.
      const mdxContext = this.#mdxContext;
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Saving MDX context to data store:`, {
        deviceId: mdxContext.deviceId,
        screenId: mdxContext.screenId,
        hasSecret: Boolean(mdxContext.screenIdSecret)
      });
      await this.#dataStore.set<MDXContext>(mdxContextStorageKey, mdxContext);
    }
  }

  async end(error?: any) {
    if (this.#status === STATUSES.STOPPED || this.#status === STATUSES.STOPPING) {
      return;
    }

    const wasRunning = this.#status === STATUSES.RUNNING;
    this.#status = STATUSES.STOPPING;
    this.#sessionEpoch++;
    this.#clearLoungeTokenRefreshTimer();

    try {
      this.#pairingCodeRequestService.stop();
      if (this.#rpcConnection) {
        this.#rpcConnection.removeAllListeners();
        this.#rpcConnection.close();
        this.#rpcConnection = null;
      }
      this.#taskQueue.clear();
      this.#clearDeferredMessages();
      let disconnectUrl: string | null = null;
      if (wasRunning) {
        try {
          disconnectUrl = `${URLS.BIND}?${this.#bindParams.toQueryString('sendMessage')}`;
        }
        catch (err) {
          disconnectUrl = null;
        }
      }
      if (disconnectUrl) {
        const ac = new AbortController();
        let timer: NodeJS.Timeout | null = null;
        try {
          const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              ac.abort();
              resolve();
            }, 1000);
          });
          await Promise.race([
            fetch(disconnectUrl, {
              method: 'POST',
              body: new URLSearchParams(this.#getSendMessagePayload(new Message.LoungeScreenDisconnected())),
              signal: ac.signal as any
            }).then((res) => (res.body as any)?.resume?.(), () => undefined),
            timeout
          ]);
        }
        finally {
          if (timer) {
            clearTimeout(timer);
          }
        }
      }
    }
    catch (err) {
      if (!error) {
        throw new SessionError(`(${this.#client.name}) Error while ending session`, err);
      }
    }
    finally {
      this.#clearLoungeTokenRefreshTimer();
      this.#bindParams.reset();
      this.#status = STATUSES.STOPPED;
    }
    if (error) {
      this.emit('terminate', error);
    }
  }

  async #refreshLoungeToken() {
    if (this.#status === STATUSES.STOPPING || this.#status === STATUSES.STOPPED) {
      return;
    }

    const epoch = this.#sessionEpoch;
    this.#status = 'refreshing';
    this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Refreshing lounge token...`);

    this.#clearLoungeTokenRefreshTimer();

    const oldRPC = this.#rpcConnection;
    this.#rpcConnection = null;

    this.#taskQueue.setAutoStart(false);
    this.#taskQueue.stop();

    const pairingCodeRequestServiceStatus = this.#pairingCodeRequestService.status;
    this.#pairingCodeRequestService.stop();

    this.#bindParams.reset();

    try {
      await this.begin();
    }
    catch (error) {
      throw new SessionError(`(${this.#client.name}) Error while refreshing lounge token`, error);
    }
    finally {
      if (oldRPC) {
        this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Closing old RPC connection...`);
        oldRPC.removeAllListeners();
        oldRPC.close();
      }
    }

    if (this.#isStale(epoch)) {
      return;
    }

    if (pairingCodeRequestServiceStatus === STATUSES.RUNNING) {
      this.#pairingCodeRequestService.start();
    }

    // Nullify AIDs of pending Messages, because AID restarts from 0 after refresh.
    Object.values(this.#deferredMessages).forEach((dc) => {
      const sc = Array.isArray(dc.task.message) ? dc.task.message : [ dc.task.message ];
      sc.forEach((c) => c.AID = null);
    });
    this.#taskQueue.forEach((task) => {
      if (task instanceof SendMessageTask) {
        const sc = Array.isArray(task.message) ? task.message : [ task.message ];
        sc.forEach((c) => c.AID = null);
      }
    });

    this.#taskQueue.setAutoStart(true);
    this.#status = STATUSES.RUNNING;
  }

  #isStale(epoch: number): boolean {
    return epoch !== this.#sessionEpoch || this.#status === STATUSES.STOPPING || this.#status === STATUSES.STOPPED;
  }

  #clearDeferredMessages() {
    Object.values(this.#deferredMessages).forEach((c) => {
      clearTimeout(c.timeout);
      c.task.cancel();
    });
    this.#deferredMessages = {};
  }

  #clearLoungeTokenRefreshTimer() {
    if (this.#loungeTokenRefreshTimer) {
      clearTimeout(this.#loungeTokenRefreshTimer);
      this.#loungeTokenRefreshTimer = null;
    }
  }

  async restart() {
    this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Restarting session...`);
    const pairingCodeRequestServiceStatus = this.#pairingCodeRequestService.status;
    try {
      await this.end();
      await this.begin();
      if (pairingCodeRequestServiceStatus === STATUSES.RUNNING) {
        this.#pairingCodeRequestService.start();
      }
    }
    catch (error) {
      throw new SessionError(`(${this.#client.name}) Error while restarting session`, error);
    }
  }

  #setScreenId(screenId: string, secret?: string) {
    this.#screen.id = screenId;
    this.#screen.secret = secret;
    this.#bindParams.screenIdSecret = secret;
  }

  #screenIdSecretParams(): Record<string, string> {
    return this.#screen.secret ? {
      screenIdSecret: this.#screen.secret,
      enforce_screen_id_secret_validation: 'true'
    } : {};
  }

  async #generateScreenId(): Promise<{ screenId: string; screenIdSecret?: string; }> {
    // With `enable_screen_id_secret_generation`, YouTube returns JSON with
    // `screenId` and `screenIdSecret` (as requested by YouTube's own TV client).
    const url = `${URLS.GENERATE_SCREEN_ID}?enable_screen_id_secret_generation=true`;

    let response;
    try {
      response = await fetch(url);
    }
    catch (error) {
      throw new ConnectionError(`(${this.#client.name}) Connection error in generating screen Id`, url, error);
    }
    if (!response.ok) {
      throw new BadResponseError(`(${this.#client.name}) Bad response in generating screen Id`, url, response);
    }
    try {
      const text = (await response.text()).trim();
      if (!text) {
        throw Error('Empty screen Id response');
      }
      if (!text.startsWith('{')) {
        // Plain screen Id, without secret
        this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Obtained screen ID (without secret): ${text}`);
        return { screenId: text };
      }
      const parsed = JSON.parse(text);
      const screenId = typeof parsed?.screenId === 'string' ? parsed.screenId.trim() : '';
      if (!screenId) {
        throw Error('Missing or invalid screenId in JSON response');
      }
      let screenIdSecret: string | undefined;
      if (parsed?.screenIdSecret !== undefined) {
        if (typeof parsed.screenIdSecret !== 'string' || !parsed.screenIdSecret.trim()) {
          throw Error('Invalid screenIdSecret in JSON response');
        }
        screenIdSecret = parsed.screenIdSecret.trim();
      }
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Obtained screen ID: ${screenId}${screenIdSecret ? ' (with secret)' : ''}`);
      return { screenId, screenIdSecret };
    }
    catch (error) {
      throw new DataError(`(${this.#client.name}) Screen Id data error`, error);
    }
  }

  async #getLoungeToken(): Promise<LoungeToken> {
    if (!this.#screen.id) {
      throw new IncompleteAPIDataError(`(${this.#client.name}) Missing data required to get lounge token`, [ 'screenId' ]);
    }

    const url = URLS.GET_LOUNGE_TOKEN_BATCH;
    const params = new URLSearchParams({
      'screen_ids': this.#screen.id
    });
    let response;
    try {
      response = await fetch(URLS.GET_LOUNGE_TOKEN_BATCH, {
        method: 'POST',
        body: params
      });
    }
    catch (error) {
      throw new ConnectionError(`(${this.#client.name}) Connection error in getting lounge token`, url, error);
    }
    if (!response.ok) {
      throw new BadResponseError(`(${this.#client.name}) Bad response in getting lounge token`, url, response);
    }
    try {
      const token = (await response.json())?.screens?.[0] as LoungeToken | undefined;
      if (!token || typeof token.loungeToken !== 'string' || !token.loungeToken) {
        throw Error('Missing lounge token in response');
      }
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Obtained lounge token:`, {
        screenId: token.screenId,
        expiration: token.expiration,
        refreshIntervalInMillis: token.refreshIntervalInMillis
      });
      return token;
    }
    catch (error) {
      throw new DataError(`(${this.#client.name}) Lounge token data error`, error);
    }
  }

  async #getInitSessionMessages(): Promise<Message[]> {
    const url = `${URLS.BIND}?${this.#bindParams.toQueryString('initSession')}`;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({ count: '0' })
      });
    }
    catch (error) {
      throw new ConnectionError(`(${this.#client.name}) Connection error in fetching session data`, url, error);
    }
    if (!response.ok) {
      throw new BadResponseError(`(${this.#client.name}) Bad response in fetching session data`, url, response);
    }
    try {
      const body = await response.text();
      const messages = Message.parseIncoming(body);
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Received messages for establishing session:`, messages);
      return messages;
    }
    catch (error) {
      throw new DataError(`(${this.#client.name}) Session data error`, error);
    }
  }

  async registerPairingCode(code: string) {
    this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Registering pairing code: ${code}`);

    if (!this.#screen.id) {
      throw new IncompleteAPIDataError(`(${this.#client.name}) Missing data required to register pairing code`, [ 'screenId' ]);
    }

    const params = new URLSearchParams({
      'access_type': 'permanent',
      'app': this.#screen.app,
      'pairing_code': code,
      'screen_id': this.#screen.id,
      'screen_name': this.#screen.name,
      'device_id': this.#bindParams.id,
      ...this.#screenIdSecretParams()
    });

    const url = URLS.REGISTER_PAIRING_CODE;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        body: params
      });
    }
    catch (error) {
      throw new ConnectionError(`(${this.#client.name}) Connection error in registering pairing code`, url, error);
    }

    if (response.ok) {
      this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Pairing code registered.`);
      return;
    }

    throw new BadResponseError(`(${this.#client.name}) Failed to register pairing code`, url, response);
  }

  /**
   * Sends `messages`. If `defer: {key, interval}` is specified, only send after `defer.interval` (in milliseconds) has lapsed.
   *
   * @param messages - `Message` object or array of `Message` objects.
   * @param defer - Specify `{key, interval}` to defer sending, or `false` to send as soon as possible.
   * @param defer.key - If there is already a deferred message with the same `key`, it will be canceled and replaced with the current one.
   * @param defer.interval - The interval in milliseconds to lapse before sending.
   * @returns A Promise that resolves to `true` when the message has been sent, or `false` if it is cancelled prior to dispatch.
   */
  sendMessage(messages: Message | Message[], defer: { key: string, interval: number } | false = false): Promise<boolean> {
    // Use `AsyncTaskQueue` for sending messages. This ensures that messages will be sent in order.
    if (defer) {
      return new Promise((resolve, reject) => {
        const {key, interval} = defer;

        const existing = this.#deferredMessages[key];
        if (existing) {
          clearTimeout(existing.timeout);
          delete this.#deferredMessages[key];
          existing.task.cancel();
        }

        const timeout = setTimeout(async () => {
          try {
            const task = this.#deferredMessages[key].task;
            delete this.#deferredMessages[key];
            this.#taskQueue.push(task);
          }
          catch (error) {
            reject(error);
          }
        }, interval);

        this.#deferredMessages[key] = {
          task: this.#createSendMessageTask(messages, resolve, reject),
          timeout
        };
      });
    }

    return new Promise((resolve, reject) => {
      this.#taskQueue.push(this.#createSendMessageTask(messages, resolve, reject));
    });
  }

  #createSendMessageTask(sc: Message | Message[], resolve: (v: boolean) => void, reject: (e: any) => void) {
    return new SendMessageTask({
      message: sc,
      run: this.#doSendMessage.bind(this, sc, resolve, reject),
      cancel: () => {
        resolve(false);
      },
      onError: (task: Task, error: any) => {
        if (this.#status === STATUSES.STOPPING || this.#status === STATUSES.STOPPED) {
          return;
        }
        const smTask = task as SendMessageTask;
        this.#logger.error(`[yt-cast-receiver] (${this.client.name}) Error occurred in SendMessageTask:`, smTask.message, error);
        // Retry task after refreshToken, but if it fails again then we would have to end session.
        smTask.onError = (retryTask: Task, retryError: any) => {
          this.end(retryError);
        };
        this.#taskQueue.unshift(smTask);
        this.#logger.debug(`[yt-cast-receiver] (${this.#client.name}) Retry task after refreshing lounge token...`);
        this.#refreshLoungeToken().catch((err) => {
          this.end(err);
        });
      }
    });
  }

  async #doSendMessage(sc: Message | Message[], resolve: (v: boolean) => void, reject: (e: any) => void) {
    const AID = Array.isArray(sc) ? sc[0]?.AID : sc.AID;
    const url = `${URLS.BIND}?${this.#bindParams.toQueryString('sendMessage', AID)}`;
    const postData = this.#getSendMessagePayload(sc);
    const debugMsgNameStr = Array.isArray(sc) ? `messages '${sc.map((c) => c.name).join(' + ')}'` : `message '${sc.name}'`;

    this.#logger.debug(`[yt-cast-receiver] ${AID ? `(AID: ${AID}) ` : ''}(${this.#client.name}) Sending ${debugMsgNameStr} with payload:`, postData);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams(postData)
      });
      this.#logger.debug(`[yt-cast-receiver] ${AID ? `(AID: ${AID}) ` : ''}(${this.#client.name}) Response received for sent ${debugMsgNameStr}. Status: ${response.status}`);
    }
    catch (error) {
      reject(new ConnectionError(`(${this.#client.name}) Connection error in sending ${debugMsgNameStr}${AID ? ` (AID: ${AID})` : ''}`, url, error));
      return;
    }

    if (response.ok) {
      resolve(true);
      return;
    }

    reject(new BadResponseError(`(${this.#client.name}) Bad response received for ${debugMsgNameStr}${AID ? ` (AID: ${AID})` : ''}`, url, response));
  }

  #getSendMessagePayload(sc: Message | Message[]): any {
    const states = Array.isArray(sc) ? sc : [ sc ];

    const postData = {
      'count': states.length,
      'ofs': `${this.#ofs}`
    } as any;

    states.forEach((state, index) => {
      const keyPrefix = `req${index}_`;
      postData[`${keyPrefix}_sc`] = state.name;
      for (const [ key, value ] of Object.entries(state.payload)) {
        postData[keyPrefix + key] = value;
      }
    });

    this.#ofs += states.length;

    return postData;
  }

  #handleMessage(messages: Message[]) {
    this.#bindParams.updateWithMessage(messages);
    this.emit('messages', messages, this);
  }

  get pairingCodeRequestService(): PairingCodeRequestService {
    return this.#pairingCodeRequestService;
  }

  get client(): Client {
    return this.#client;
  }

  get #mdxContext(): MDXContext {
    return {
      deviceId: this.#bindParams.id,
      screenId: this.#screen.id,
      screenIdSecret: this.#screen.secret
    };
  }

  /**
   * @event
   * Emitted when incoming messages arrive.
   * @param listener.messages - An array of `Message` objects.
   */
  on(event: 'messages', listener: (messages: Message[], session: Session) => void): this;
  /**
   * @event
   * Emitted when session terminated due to irrecoverable error.
   * @param listener.error - the error that triggered the event.
   */
  on(event: 'terminate', listener: (error: Error) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    super.on(event, listener);
    return this;
  }
}

/**
 * @internal
 *
 * An {@link AsyncTaskQueue} {@link Task} that sends a {@link Message}.
 */
export class SendMessageTask implements Task {

  message;
  #run;
  #cancel;
  #onError;

  constructor(data: {
    message: Message | Message[],
    run: (...args: any) => Promise<void>,
    cancel: () => void,
    onError: (task: Task, error: any) => any
  }) {
    this.message = data.message;
    this.#run = data.run;
    this.#cancel = data.cancel;
    this.#onError = data.onError;
  }

  async run() {
    await this.#run();
  }

  cancel(): void {
    this.#cancel();
  }

  onError(task: Task, error: any): any {
    this.#onError(task, error);
  }
}
