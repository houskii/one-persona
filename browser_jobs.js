async (read, request, id) => {
  const key = Symbol.for("persona.web.read_jobs");
  const jobs = globalThis[key] ??= new Map();
  const failure = error => JSON.stringify({ok: false, error});
  const account = async () => JSON.parse(await read({method: "account"}));
  const initial = await account();
  if (!initial.ok) return JSON.stringify(initial);
  const scope = initial.result.scope;
  if (request.scope && request.scope !== scope) return failure("messenger_account_changed");

  const pending = JSON.stringify({ok: true, pending: id});
  let result = null;
  const expiry = setTimeout(() => jobs.delete(id), 45_000);
  const remove = () => {
    clearTimeout(expiry);
    jobs.delete(id);
  };
  const entry = {
    async take() {
      const current = await account();
      if (!current.ok || current.result.scope !== scope) {
        remove();
        return current.ok ? failure("messenger_account_changed") : JSON.stringify(current);
      }
      if (result === null) return pending;
      remove();
      return result;
    },
  };
  jobs.set(id, entry);

  async function compress(value) {
    if (!["messages", "archive_first_histories", "archive_discussion_histories"].includes(request.method) ||
        value.length < 256 * 1024 ||
        typeof CompressionStream !== "function") return value;
    try {
      const stream = new Blob([value]).stream().pipeThrough(new CompressionStream("gzip"));
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      const packed = JSON.stringify({ok: true, gzip_json: btoa(binary)});
      return packed.length < value.length ? packed : value;
    } catch {
      return value;
    }
  }

  const work = Promise.resolve()
    .then(() => read({...request, scope}))
    .catch(() => failure("browser_call_failed"))
    .then(compress)
    .then(value => { result = value; return value; });
  let timer;
  const wait = new Promise(resolve => { timer = setTimeout(resolve, 250, pending); });
  try {
    const first = await Promise.race([work, wait]);
    return first === pending ? pending : await entry.take();
  } finally {
    clearTimeout(timer);
  }
}
