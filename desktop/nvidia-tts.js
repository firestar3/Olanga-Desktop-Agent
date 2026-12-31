'use strict';

const http2 = require('node:http2');
const zlib = require('node:zlib');
const { setTimeout: delay } = require('node:timers/promises');

const GRPC_TTS_AUTHORITY = 'grpc.nvcf.nvidia.com:443';
// Official nvidia-riva-client uses the nvidia.riva.tts package (not nvidia.riva).
const GRPC_TTS_SERVICE = 'nvidia.riva.tts.RivaSpeechSynthesis';
const GRPC_TTS_SYNTHESIZE_PATH = `/${GRPC_TTS_SERVICE}/Synthesize`;
const GRPC_TTS_CONFIG_PATH = `/${GRPC_TTS_SERVICE}/GetRivaSynthesisConfig`;

// Public NVIDIA NVCF function id for the hosted Magpie TTS Multilingual model.
// Works for any account with a valid nvapi key, so no per-account discovery is required.
const MAGPIE_TTS_FUNCTION_ID = '877104f7-e885-42b9-8de8-f6e4c6303969';
// Official Magpie hosted demo default (build.nvidia.com / HF NIM docs).
const DEFAULT_TTS_VOICE_NAME = 'Magpie-Multilingual.EN-US.Sofia';
// Magpie returns raw LINEAR_PCM audio; this rate must match the WAV header built in the renderer.
const TTS_SAMPLE_RATE_HZ = 22050;
const AUDIO_ENCODING_LINEAR_PCM = 1;

function concatUint8Arrays(chunks) {
  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function encodeVarint(value) {
  let current = value >>> 0;
  const bytes = [];
  while (current > 127) {
    bytes.push((current & 0x7f) | 0x80);
    current >>>= 7;
  }
  bytes.push(current);
  return Uint8Array.from(bytes);
}

function encodeLengthDelimitedField(fieldNumber, bytes) {
  return concatUint8Arrays([
    encodeVarint((fieldNumber << 3) | 2),
    encodeVarint(bytes.length),
    bytes
  ]);
}

function encodeStringField(fieldNumber, text) {
  return encodeLengthDelimitedField(fieldNumber, Buffer.from(text, 'utf8'));
}

function encodeVarintField(fieldNumber, value) {
  return concatUint8Arrays([
    encodeVarint((fieldNumber << 3) | 0),
    encodeVarint(value)
  ]);
}

function buildGrpcFrame(messageBytes) {
  const payload = Buffer.from(messageBytes);
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame.writeUInt8(0, 0);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, 5);
  return frame;
}

function readVarint(bytes, startOffset) {
  let result = 0;
  let shift = 0;
  let offset = startOffset;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, offset };
    }
    shift += 7;
  }
  throw new Error('Unexpected end of protobuf varint');
}

function readDelimited(bytes, startOffset) {
  const lengthInfo = readVarint(bytes, startOffset);
  const endOffset = lengthInfo.offset + lengthInfo.value;
  if (endOffset > bytes.length) throw new Error('Truncated protobuf field');
  return {
    value: bytes.slice(lengthInfo.offset, endOffset),
    offset: endOffset
  };
}

function parseGrpcFrames(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const messages = [];
  let offset = 0;

  while (offset < bytes.length) {
    if (bytes.length - offset < 5) throw new Error('Truncated gRPC frame header');
    const compressed = bytes.readUInt8(offset);
    const length = bytes.readUInt32BE(offset + 1);
    offset += 5;

    if (offset + length > bytes.length) throw new Error('Truncated gRPC frame data');
    if (compressed > 1) throw new Error('Invalid gRPC compression flag');

    const frame = bytes.slice(offset, offset + length);
    offset += length;

    if (compressed === 0) {
      messages.push(frame);
    } else {
      // gRPC compression flag is set — try gzip then deflate.
      try {
        messages.push(zlib.gunzipSync(frame));
      } catch {
        try {
          messages.push(zlib.inflateSync(frame));
        } catch (err) {
          throw new Error(`Failed to decompress gRPC frame: ${err.message}`);
        }
      }
    }
  }

  return messages;
}

function parseSynthesisConfigResponse(buffer) {
  const messages = parseGrpcFrames(buffer);
  const responseBytes = messages[0] || Buffer.alloc(0);
  let offset = 0;
  const modelConfig = [];

  while (offset < responseBytes.length) {
    const tagInfo = readVarint(responseBytes, offset);
    offset = tagInfo.offset;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 7;

    if (fieldNumber === 1 && wireType === 2) {
      const configInfo = readDelimited(responseBytes, offset);
      offset = configInfo.offset;
      const configBytes = configInfo.value;
      let configOffset = 0;
      const config = { model_name: '', parameters: {} };

      while (configOffset < configBytes.length) {
        const configTagInfo = readVarint(configBytes, configOffset);
        configOffset = configTagInfo.offset;
        const configFieldNumber = configTagInfo.value >>> 3;
        const configWireType = configTagInfo.value & 7;

        if (configFieldNumber === 1 && configWireType === 2) {
          const modelInfo = readDelimited(configBytes, configOffset);
          configOffset = modelInfo.offset;
          config.model_name = Buffer.from(modelInfo.value).toString('utf8');
        } else if (configFieldNumber === 2 && configWireType === 2) {
          const entryInfo = readDelimited(configBytes, configOffset);
          configOffset = entryInfo.offset;
          const entryBytes = entryInfo.value;
          let entryOffset = 0;
          const entry = { key: '', value: '' };

          while (entryOffset < entryBytes.length) {
            const entryTagInfo = readVarint(entryBytes, entryOffset);
            entryOffset = entryTagInfo.offset;
            const entryFieldNumber = entryTagInfo.value >>> 3;
            const entryWireType = entryTagInfo.value & 7;

            if (entryWireType !== 2) {
              if (entryWireType === 0) {
                entryOffset = readVarint(entryBytes, entryOffset).offset;
              } else {
                throw new Error(`Unsupported config entry wire type: ${entryWireType}`);
              }
              continue;
            }

            const valueInfo = readDelimited(entryBytes, entryOffset);
            entryOffset = valueInfo.offset;
            const text = Buffer.from(valueInfo.value).toString('utf8');
            if (entryFieldNumber === 1) {
              entry.key = text;
            } else if (entryFieldNumber === 2) {
              entry.value = text;
            }
          }

          if (entry.key) {
            config.parameters[entry.key] = entry.value;
          }
        } else {
          if (configWireType === 0) {
            configOffset = readVarint(configBytes, configOffset).offset;
          } else if (configWireType === 2) {
            configOffset = readDelimited(configBytes, configOffset).offset;
          } else {
            throw new Error(`Unsupported config wire type: ${configWireType}`);
          }
        }
      }

      modelConfig.push(config);
    } else if (wireType === 0) {
      offset = readVarint(responseBytes, offset).offset;
    } else if (wireType === 2) {
      offset = readDelimited(responseBytes, offset).offset;
    } else {
      throw new Error(`Unsupported config response wire type: ${wireType}`);
    }
  }

  return { modelConfig };
}

function parseSynthResponse(buffer) {
  // Magpie/NVCF may return audio across multiple gRPC frames (and multiple
  // field-1 audio chunks within a frame). Concatenate everything.
  const messages = parseGrpcFrames(buffer);
  const audioChunks = [];

  for (const responseBytes of messages) {
    let offset = 0;
    while (offset < responseBytes.length) {
      const tagInfo = readVarint(responseBytes, offset);
      offset = tagInfo.offset;
      const fieldNumber = tagInfo.value >>> 3;
      const wireType = tagInfo.value & 7;

      if (fieldNumber === 1 && wireType === 2) {
        const audioInfo = readDelimited(responseBytes, offset);
        audioChunks.push(audioInfo.value);
        offset = audioInfo.offset;
        continue;
      }

      if (wireType === 0) {
        offset = readVarint(responseBytes, offset).offset;
      } else if (wireType === 2) {
        offset = readDelimited(responseBytes, offset).offset;
      } else if (wireType === 5) {
        offset += 4; // fixed32
      } else if (wireType === 1) {
        offset += 8; // fixed64
      } else {
        throw new Error(`Unsupported synth response wire type: ${wireType}`);
      }
      if (offset > responseBytes.length) throw new Error('Truncated synthesis response');
    }
  }

  // One frame is common. Keep its existing buffer until the IPC conversion.
  const audio = audioChunks.length === 1 ? audioChunks[0] : Buffer.concat(audioChunks);
  if (!audio.length) throw new Error('No audio returned from NVIDIA TTS');
  if (audio.length % 2) throw new Error('Incomplete 16-bit audio sample');
  return audio;
}

// Builds a Riva SynthesizeSpeechRequest protobuf message.
// Field numbers follow riva/proto/riva_tts.proto:
//   1=text, 2=language_code, 3=encoding, 4=sample_rate_hz, 5=voice_name
function buildSynthesisRequest({ text, voiceName, languageCode, sampleRateHz }) {
  return Buffer.from(concatUint8Arrays([
    encodeStringField(1, text),
    encodeStringField(2, languageCode || 'en-US'),
    encodeVarintField(3, AUDIO_ENCODING_LINEAR_PCM),
    encodeVarintField(4, sampleRateHz || TTS_SAMPLE_RATE_HZ),
    encodeStringField(5, voiceName || DEFAULT_TTS_VOICE_NAME)
  ]));
}

const NVCF_FUNCTIONS_URL = 'https://api.nvcf.nvidia.com/v2/nvcf/functions';

function normalizeText(value) {
  return String(value || '').trim().toLowerCase();
}

function collectFunctionRecords(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data.flatMap(collectFunctionRecords);
  if (typeof data !== 'object') return [];

  const nestedLists = [];
  for (const key of ['functions', 'items', 'data', 'results']) {
    if (Array.isArray(data[key])) nestedLists.push(...data[key]);
  }

  if (nestedLists.length > 0) {
    return nestedLists.flatMap(collectFunctionRecords);
  }

  return [data];
}

function extractFunctionId(record) {
  return (
    record?.functionId ||
    record?.function_id ||
    record?.id ||
    record?.function?.id ||
    record?.deployment?.functionId ||
    record?.deployment?.function_id ||
    null
  );
}

function extractFunctionName(record) {
  return [
    record?.name,
    record?.functionName,
    record?.function_name,
    record?.displayName,
    record?.display_name,
    record?.title,
    record?.modelName,
    record?.model_name
  ].filter(Boolean).join(' ').trim();
}

const TRANSIENT_TTS_ERROR = /no worker available|failed to establish link to worker|did not respond within|unavailable|gRPC 4:/i;
// Retry only a failure that came back quickly: a call that already burned its
// deadline would just double how long the caller waits before speaking.
const FAST_FAILURE_MS = 4000;

function createNvidiaTts({ connect = http2.connect, fetchImpl = globalThis.fetch, timeoutMs = 12000, idleMs = 300000 } = {}) {
  // Voice requests share the TLS session. Closing one utterance must not
  // interrupt another or make the next command pay for a new handshake.
  let session = null;
  let idleTimer = null;
  let disposed = false;
  const pending = new Map();

  function retire(client) {
    if (client === session) session = null;
    if (!client || client.closed || client.destroyed) return;
    try { client.close(); } catch (_) {}
  }

  function getSession() {
    if (session && !session.closed && !session.destroyed) return session;
    const client = connect(`https://${GRPC_TTS_AUTHORITY}`);
    client.on('error', () => retire(client));
    client.on('goaway', () => retire(client));
    client.once('close', () => { if (client === session) session = null; });
    session = client;
    return client;
  }

  async function run(owner, requestId, operation) {
    if (disposed) throw new Error('Speech service is closing.');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(requestId))) {
      throw new Error('Invalid speech request id.');
    }
    // Config checks and older callers don't supply an id. They still belong
    // to the renderer and must stop when it reloads.
    const id = requestId ?? Symbol();
    if (pending.has(id)) throw new Error('Speech request is already running.');
    const controller = new AbortController();
    pending.set(id, { owner, controller });
    clearTimeout(idleTimer);
    try {
      const result = await operation(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      pending.delete(id);
      if (!disposed && !pending.size && session) {
        idleTimer = setTimeout(() => retire(session), idleMs);
        idleTimer.unref();
      }
    }
  }

  function cancel(owner, id) {
    const job = pending.get(id);
    if (!job || job.owner !== owner || job.controller.signal.aborted) return false;
    job.controller.abort();
    return true;
  }

  function cancelOwner(owner) {
    for (const job of pending.values()) if (job.owner === owner) job.controller.abort();
  }

  function dispose() {
    disposed = true;
    clearTimeout(idleTimer);
    for (const job of pending.values()) job.controller.abort();
    retire(session);
  }

  function grpcUnaryCall({ pathName, apiKey, functionId, requestBytes, signal }) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const client = getSession();
      const chunks = [];
      let headers, trailers, request, deadline;
      let settled = false;

      function finish(error, data) {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        client.off('error', onSessionError);
        chunks.length = 0;
        if (error) reject(error);
        else resolve(data);
      }
      function cancelStream(error) {
        finish(error);
        try { request.close(http2.constants.NGHTTP2_CANCEL); } catch (_) {}
      }
      const abort = () => cancelStream(signal.reason);
      const onSessionError = error => finish(error);
      try {
        request = client.request({
          ':method': 'POST',
          ':path': pathName,
          ':scheme': 'https',
          ':authority': GRPC_TTS_AUTHORITY,
          'content-type': 'application/grpc',
          'te': 'trailers',
          'grpc-accept-encoding': 'identity',
          'user-agent': 'olanga-control/1.0 grpc-node-http2',
          'authorization': `Bearer ${apiKey}`,
          'function-id': functionId,
          'grpc-timeout': `${timeoutMs}m`
        });
      } catch (error) {
        retire(client);
        finish(error);
        return;
      }
      client.on('error', onSessionError);
      request.on('error', error => finish(error));
      request.on('aborted', () => finish(new Error('Magpie closed the speech stream early.')));
      request.on('close', () => {
        if (!settled) finish(new Error('Magpie closed the speech stream before sending a reply.'));
      });
      request.on('response', value => { headers = value; });
      request.on('trailers', value => { trailers = value; });
      request.on('data', chunk => { if (!settled) chunks.push(chunk); });
      request.on('end', () => {
        if (settled) return;
        const status = String(trailers?.['grpc-status'] ?? headers?.['grpc-status'] ?? '0');
        if (status !== '0') {
          let message = String(trailers?.['grpc-message'] || headers?.['grpc-message'] || 'gRPC request failed');
          try { message = decodeURIComponent(message); } catch (_) { /* Keep the original message. */ }
          if (status === '5' && /function .*not found for account/i.test(message)) {
            return finish(new Error(`TTS function id not found for this account (${functionId})`));
          }
          if (/failed to establish link to worker/i.test(message)) {
            return finish(new Error('Magpie has no worker available right now (NVIDIA capacity)'));
          }
          return finish(new Error(`gRPC ${status}: ${message}`));
        }
        if (headers?.[':status'] && headers[':status'] !== 200) {
          return finish(new Error(`Magpie HTTP ${headers[':status']}`));
        }
        finish(null, chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      deadline = setTimeout(() => cancelStream(new Error(`Magpie did not respond within ${timeoutMs}ms`)), timeoutMs + 500);
      try { request.end(buildGrpcFrame(requestBytes)); } catch (error) { cancelStream(error); }
    });
  }

  // Returns every NVCF function id this account is authorized for that looks like a
  // TTS model, ordered by preference (Magpie first). Never throws: returns [] on failure.
  async function discoverTtsFunctionIds(apiKey, signal) {
    let data;
    try {
      const response = await fetchImpl(`${NVCF_FUNCTIONS_URL}?visibility=authorized,private,public`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        headers: {
          Authorization: `Bearer ${apiKey}`
        }
      });
      if (!response.ok) return [];
      data = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      return [];
    }

    const records = collectFunctionRecords(data);
    const preferredNames = [
      'magpie-tts-multilingual',
      'magpie-multilingual',
      'magpie',
      'chatterbox-multilingual-tts',
      'tts'
    ];

    const ids = [];
    for (const preferredName of preferredNames) {
      for (const record of records) {
        const name = normalizeText(extractFunctionName(record));
        const blob = normalizeText(JSON.stringify(record));
        if (name.includes(preferredName) || blob.includes(preferredName)) {
          const functionId = extractFunctionId(record);
          if (functionId && !ids.includes(functionId)) {
            ids.push(functionId);
          }
        }
      }
    }

    return ids;
  }

  async function resolveTtsFunctionId(apiKey, functionId, signal) {
    const explicitFunctionId = (functionId || '').trim();
    if (explicitFunctionId) return explicitFunctionId;

    // Prefer a function this account is actually authorized for; fall back to the
    // public hosted Magpie function id when discovery turns up nothing.
    const [discovered] = await discoverTtsFunctionIds(apiKey, signal);
    return discovered || MAGPIE_TTS_FUNCTION_ID;
  }

  async function fetchNvidiaTtsConfig(apiKey, functionId, signal) {
    const resolvedFunctionId = await resolveTtsFunctionId(apiKey, functionId, signal);
    try {
      const responseBuffer = await grpcUnaryCall({
        pathName: GRPC_TTS_CONFIG_PATH,
        apiKey,
        functionId: resolvedFunctionId,
        signal, requestBytes: Buffer.alloc(0)
      });
      const config = parseSynthesisConfigResponse(responseBuffer);
      return {
        functionId: resolvedFunctionId,
        modelConfig: config.modelConfig || []
      };
    } catch (error) {
      signal.throwIfAborted();
      console.warn('[Main] Magpie voice config fetch failed:', error.message);
      return {
        functionId: resolvedFunctionId,
        modelConfig: []
      };
    }
  }

  // NVIDIA Magpie/Riva TTS is a gRPC-only service exposed via NVCF. We speak the
  // Riva RivaSpeechSynthesis/Synthesize protocol over HTTP/2 (see grpcUnaryCall),
  // which returns raw LINEAR_PCM audio that the renderer wraps into a WAV.
  //
  // Function ids are account-scoped, so we try the fast path (an explicit id from
  // Settings, then the public Magpie id) and, if those aren't authorized for the
  // account, fall back to discovering a TTS function the account can actually call.
  let lastWorkingTtsFunctionId = null;

  async function synthesizeNvidiaTts(apiKey, functionId, text, voiceName, languageCode, signal) {
    const startedAt = Date.now();
    try {
      return await synthesizeNvidiaTtsOnce(apiKey, functionId, text, voiceName, languageCode, signal);
    } catch (error) {
      signal.throwIfAborted();
      const failedFast = Date.now() - startedAt < FAST_FAILURE_MS;
      if (!failedFast || !TRANSIENT_TTS_ERROR.test(error.message || '')) throw error;
      console.warn(`[Main] Magpie unavailable, retrying once: ${error.message}`);
      await delay(600, undefined, { signal });
      return synthesizeNvidiaTtsOnce(apiKey, functionId, text, voiceName, languageCode, signal);
    }
  }

  async function synthesizeNvidiaTtsOnce(apiKey, functionId, text, voiceName, languageCode, signal) {
    const requestBytes = buildSynthesisRequest({
      text,
      voiceName: voiceName || DEFAULT_TTS_VOICE_NAME,
      languageCode: languageCode || 'en-US',
      sampleRateHz: TTS_SAMPLE_RATE_HZ
    });

    const tried = new Set();
    let lastError = null;

    const attempt = async (candidateId) => {
      signal.throwIfAborted();
      const id = (candidateId || '').trim();
      if (!id || tried.has(id)) return null;
      tried.add(id);
      try {
        const responseBuffer = await grpcUnaryCall({
          pathName: GRPC_TTS_SYNTHESIZE_PATH,
          apiKey,
          functionId: id,
          signal, requestBytes
        });
        signal.throwIfAborted();
        const audio = parseSynthResponse(responseBuffer);
        lastWorkingTtsFunctionId = id;
        return audio;
      } catch (error) {
        signal.throwIfAborted();
        lastError = error;
        // Only move on to another id when this one simply isn't usable for the
        // account; any other failure (auth, network, bad audio) is real.
        if (!/not (available|found)/i.test(error.message || '')) {
          throw error;
        }
        return null;
      }
    };

    let audio = await attempt(functionId);
    if (audio) return audio;
    // Whatever worked last time first: re-walking the candidate list (and the
    // function-discovery request behind it) costs a round trip per chunk.
    audio = await attempt(lastWorkingTtsFunctionId);
    if (audio) return audio;
    audio = await attempt(MAGPIE_TTS_FUNCTION_ID);
    if (audio) return audio;

    for (const discoveredId of await discoverTtsFunctionIds(apiKey, signal)) {
      audio = await attempt(discoveredId);
      if (audio) return audio;
    }

    throw lastError || new Error('No NVIDIA TTS function id is available for this account');
  }

  return {
    configure: (owner, apiKey, functionId) => run(owner, undefined, signal => fetchNvidiaTtsConfig(apiKey, functionId, signal)),
    synthesize: (owner, { requestId, apiKey, functionId, text, voiceName, languageCode }) =>
      run(owner, requestId, signal => synthesizeNvidiaTts(apiKey, functionId, text, voiceName, languageCode, signal)),
    cancel, cancelOwner, dispose
  };
}

module.exports = { createNvidiaTts };
