async (request, {load, call, commands, enums, getChat, readChatMessageEntities, forwardPath, scope}) => {
  const chunkSize = 256 * 1024;
  const idleTime = 120000;
  const registry = Symbol.for("persona.attachment_transfers");
  const transfers = globalThis[registry] ??= new Map();

  function entries(message) {
    if (message.isRecalled === true || message.isDeleted === true) return [];
    const content = message.content ?? {};
    const types = enums.IRZ;
    const result = [];
    function add(kind, key, data, size) {
      if (typeof key !== "string" || !key) return;
      const number = size ?? data.size;
      const bytes = number === undefined || number === null || number === "" ? null : Number(number);
      result.push({
        key,
        metadata: {
          index: result.length + 1,
          kind,
          name: data.name ?? null,
          declared_mime_type: data.mime ?? data.mimeType ?? null,
          declared_size: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
        },
      });
    }
    if (message.type === types.IMAGE && content.image?.origin) {
      add("image", content.image.origin.key, content.image.origin, content.originSize);
    }
    if (message.type === types.STICKER) add("sticker", content.key, content);
    if (message.type === types.FILE) add("file", content.key, content);
    if (Number.isInteger(types.AUDIO) && message.type === types.AUDIO) {
      add("audio", content.key, content);
    }
    if (message.type === types.MEDIA && content.mediaContent) {
      const media = content.mediaContent;
      add("video", media.key, media, media.fileSize);
    }
    if (message.type === types.POST) {
      const rich = content.richText;
      for (const id of rich?.imageIds ?? []) {
        const image = rich.elements?.[id]?.property?.image;
        if (image) add("image", image.originKey || image.origin?.key || image.token, image, image.originSize);
      }
    }
    return result;
  }

  async function authorize(path, entity, chat, resource, isImage) {
    const dlp = enums.LnT;
    if (!dlp || ![103990, 106774, 371033, 592050, 618588, 730607].every(id => load.m[id])) {
      throw new Error("messenger_build_unsupported");
    }
    const {message, forward} = path.at(-1);
    if (chat.isCrypto || path.some(({message: entry}) =>
      entry.isCrypto || entry.isRestricted || entry.hasResourceAccessAuth === false ||
      entry.content?.riskObjectKeys?.length || [dlp.DLP_IN_PROGRESS, dlp.DLP_BLOCK].includes(entry.dlpState)
    )) {
      throw new Error("attachment_download_denied");
    }

    const {EntityOperate, Effect} = load(730607);
    const type = load(371033).p;
    const key = isImage ? resource.key.slice(resource.key.indexOf(":") + 1) : resource.key;
    const sender = message.originalSenderId || message.fromId;
    const author = forward?.chatters?.[sender] ?? entity.chatters?.[sender];
    if (forward) {
      const action = enums.wXD?.DOWNLOAD;
      if (action === undefined || !load.m[248826] || !load.m[44083]) {
        throw new Error("messenger_build_unsupported");
      }
      const originChat = forward.originChat ?? chat;
      const policy = load(248826).VA(action, message, {rootMessage: path[0].message, author});
      if (originChat.isCrypto || load(44083).Z(originChat, ["download"])?.[0] !== true || policy?.isAllow !== true) {
        throw new Error("attachment_download_denied");
      }
    }
    const decision = await load(618588).X.checkAuthority(load(103990).$X.File.Download, load(106774).sA({
      operate: EntityOperate.IMFileDownload,
      fileType: isImage ? type.IMAGE : type.FILE,
      chatId: request.chat,
      chatType: chat.type,
      fileKey: key,
      senderUserId: sender,
      senderTenantId: author?.tenantId,
    }));
    if (decision?.effect !== (Effect.Permit ?? "PERMIT")) throw new Error("attachment_download_denied");
    if ((await load(592050).a_([key]))?.canDownload !== true) throw new Error("attachment_download_denied");
  }

  async function downloadFilePath(payload, signal) {
    const sdk = load(973848);
    const push = commands.bb3;
    const states = load(619737).oT;
    if (!push?.endsWith("|PUSH_DOWNLOAD_FILE") || !Number.isInteger(states?.DOWNLOAD_SUCCESS) ||
        typeof sdk.on !== "function" || typeof sdk.AU !== "function") {
      return (await call(commands.C4R, payload))?.path;
    }

    const owner = scope();
    const terminalStates = new Set([
      states.DOWNLOAD_SUCCESS, states.DOWNLOAD_FAIL, states.DOWNLOAD_CANCEL,
      states.DOWNLOAD_FAIL_RECALL, states.DOWNLOAD_FAIL_BURNED, states.CANCEL_BY_RISK,
    ].filter(Number.isInteger));
    let finish;
    const completed = new Promise(resolve => { finish = resolve; });
    let timer;
    let progress = -1;
    const receive = event => {
      if (event?.key !== payload.key || String(event.messageId) !== payload.messageId ||
          event.sourceType !== payload.sourceType || event.isCache !== true) return;
      if (terminalStates.has(event.state)) {
        finish(event);
      } else if (event.state === states.DOWNLOADING && Number.isFinite(event.progress) && event.progress > progress) {
        progress = event.progress;
        if (timer !== undefined) startWait();
      }
    };
    let subscribed = false;
    const stop = () => {
      finish(null);
      if (!subscribed) return;
      subscribed = false;
      try {
        sdk.AU(push, receive);
      } catch {
        // The SDK may have already cleared its subscriptions on disconnect.
      }
    };
    const startWait = () => {
      clearTimeout(timer);
      timer = setTimeout(stop, idleTime);
    };
    signal.addEventListener("abort", stop, {once: true});
    try {
      sdk.on(push, receive);
      subscribed = true;
      const result = await call(commands.C4R, payload);
      if (signal.aborted) throw new Error("attachment_transfer_unavailable");
      if (scope() !== owner) throw new Error("messenger_account_changed");
      if (result?.path) return result.path;

      startWait();
      const event = await completed;
      if (signal.aborted) throw new Error("attachment_transfer_unavailable");
      if (scope() !== owner) throw new Error("messenger_account_changed");
      if (!event || event.state === states.DOWNLOAD_SUCCESS) return event?.path;

      const status = event.error?.status;
      const denied = event.state === states.CANCEL_BY_RISK || status === 401 || status === 403;
      const error = new Error(denied ? "attachment_download_denied" : "attachment_download_failed");
      if (Number.isInteger(status) && status > 0) error.code = status;
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      stop();
    }
  }

  async function prepare(lineage, resource, isImage, signal) {
    let path;
    if (isImage) {
      if (!commands.Aeq?.endsWith("|MGET_RESOURCES")) throw new Error("messenger_build_unsupported");
      const result = await call(commands.Aeq, {sets: [{key: resource.key}]});
      path = result?.resources?.[resource.key]?.path;
    } else {
      const {message, forward} = lineage.at(-1);
      const action = load(619737).F4?.DOWNLOAD;
      const type = enums.WNC?.MESSAGE;
      const sourceType = forward ? enums.ly9?.TYPE_FROM_MERGEFORWARD : enums.ly9?.TYPE_FROM_MESSAGE;
      if (!commands.C4R?.endsWith("|DOWNLOAD_FILE") || ![action, type, sourceType].every(Number.isInteger)) {
        throw new Error("messenger_build_unsupported");
      }
      const sourceId = String(message.sourceId ?? "");
      if (forward && (message.sourceType !== sourceType ||
          !lineage.slice(0, -1).some(({message: parent}) => String(parent.id) === sourceId))) {
        throw new Error("forward_attachment_source_unavailable");
      }
      path = await downloadFilePath({
        messageId: String(message.id), channelId: request.chat, key: resource.key,
        action, type, sourceType, ...(forward ? {sourceId} : {}),
        isCache: true, isFolder: false, replaceExisting: false,
        options: {watermarkScene: load(770299).$x},
      }, signal);
    }
    if (typeof path !== "string" || !path.startsWith("blob:") || new URL(path).origin !== location.origin) {
      throw new Error("attachment_blob_unavailable");
    }
    const response = await fetch(path, {signal});
    if (!response.ok) throw new Error("attachment_blob_unavailable");
    const blob = await response.blob();
    if (!isImage) return blob;
    if (!blob.type.startsWith("image/")) throw new Error("attachment_blob_unavailable");
    return load(770299).zb(blob);
  }

  function release(id) {
    const record = transfers.get(id);
    if (!record) return false;
    clearTimeout(record.timer);
    record.abort.abort();
    transfers.delete(id);
    return true;
  }

  function keepAlive(id, record) {
    clearTimeout(record.timer);
    record.timer = setTimeout(() => release(id), idleTime);
  }

  if (request.method === "attachment_close") {
    return {closed: release(request.transfer)};
  }

  if (request.method === "attachment_read") {
    const record = transfers.get(request.transfer);
    if (!record) throw new Error("attachment_transfer_unavailable");
    if (scope() !== record.scope) {
      release(request.transfer);
      throw new Error("messenger_account_changed");
    }
    keepAlive(request.transfer, record);
    if (record.error) throw record.error;
    if (!record.blob) return {state: "preparing"};
    const {blob} = record;
    const {offset} = request;
    if (offset > blob.size) throw new Error("invalid_attachment_offset");
    const bytes = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
    if (scope() !== record.scope) {
      release(request.transfer);
      throw new Error("messenger_account_changed");
    }
    let binary = "";
    for (let start = 0; start < bytes.length; start += 16384) {
      binary += String.fromCharCode(...bytes.subarray(start, start + 16384));
    }
    return {state: "ready", offset, size: blob.size, mime_type: blob.type, chunk: btoa(binary)};
  }

  const owner = scope();
  const {entity, message} = await readChatMessageEntities(request.message);
  const lineage = forwardPath(message);
  const resources = entries(lineage.at(-1).message);
  if (scope() !== owner) throw new Error("messenger_account_changed");
  if (request.method === "attachments") {
    return {
      chat_id: request.chat, message_id: request.message,
      ...(request.item ? {item: request.item} : {}),
      attachments: resources.map(entry => entry.metadata),
    };
  }

  const resource = resources[request.index - 1];
  if (!resource) throw new Error("attachment_not_found");
  const chat = await getChat();
  if (String(chat?.id) !== request.chat) throw new Error("messenger_chat_unavailable");
  const isImage = ["image", "sticker"].includes(resource.metadata.kind);
  if (!load.m[770299] || (!isImage && !load.m[619737])) {
    throw new Error("messenger_build_unsupported");
  }
  await authorize(lineage, entity, chat, resource, isImage);
  if (scope() !== owner) throw new Error("messenger_account_changed");
  const transfer = crypto.randomUUID();
  const record = {scope: owner, abort: new AbortController()};
  transfers.set(transfer, record);
  keepAlive(transfer, record);
  prepare(lineage, resource, isImage, record.abort.signal).then(
    blob => { record.blob = blob; },
    error => { record.error = error; },
  );
  return {transfer, ...resource.metadata};
}
