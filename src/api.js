// MeetStream API client - mirrors the live OpenAPI spec (https://docs.meetstream.ai/openapi.json)
// Auth: `Authorization: Token <key>` · Base: https://api.meetstream.ai/api/v1
const BASE_URL = process.env.MEETSTREAM_API_URL || 'https://api.meetstream.ai/api/v1';

export class ApiError extends Error {
  constructor(message, { status, body, path } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

export class MeetStreamClient {
  constructor(apiKey, { baseUrl = BASE_URL, fetchImpl = fetch } = {}) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async request(method, path, { body, headers = {}, query } = {}) {
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams(query).toString();
      if (qs) url += `?${qs}`;
    }
    const res = await this.fetch(url, {
      method,
      headers: {
        Authorization: `Token ${this.apiKey}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    // 507 = idempotent replay of an existing bot - a success, not an error.
    if (!res.ok && res.status !== 507) {
      const detail = typeof data === 'object' && data !== null
        ? (data.detail || data.message || data.error || JSON.stringify(data))
        : String(data).slice(0, 300);
      throw new ApiError(`${method} ${path} → HTTP ${res.status}: ${detail}`, {
        status: res.status, body: data, path,
      });
    }
    return { status: res.status, data };
  }

  // ── Bots ──────────────────────────────────────────────────────────────
  createBot(payload, { idempotencyKey } = {}) {
    const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
    return this.request('POST', '/bots/create_bot', { body: payload, headers });
  }
  listBots() { return this.request('GET', '/bots'); }
  botStatus(botId) { return this.request('GET', `/bots/${botId}/status`); }
  botDetail(botId) { return this.request('GET', `/bots/${botId}/detail`); }
  botSummary(botId) { return this.request('GET', `/bots/${botId}/summary`); }
  botAudio(botId) { return this.request('GET', `/bots/${botId}/get_audio`); }
  botVideo(botId) { return this.request('GET', `/bots/${botId}/get_video`); }
  recordingStreams(botId) { return this.request('GET', `/bots/${botId}/get_recording_streams`); }
  audioStreams(botId) { return this.request('GET', `/bots/${botId}/get_audio_streams`); }
  speakerTimeline(botId) { return this.request('GET', `/bots/${botId}/get_speaker_timeline`); }
  chats(botId) { return this.request('GET', `/bots/${botId}/get_chats`); }
  screenshots(botId) { return this.request('GET', `/bots/${botId}/get_screenshots`); }
  participants(botId) { return this.request('GET', `/bots/${botId}/get_participants`); }
  removeBot(botId) { return this.request('GET', `/bots/${botId}/remove_bot`); } // GET, not DELETE
  deleteBotData(botId) { return this.request('DELETE', `/bots/${botId}/delete`); }
  sendMessage(botId, message, metadata) {
    return this.request('POST', `/bots/${botId}/send_message`, { body: { message, ...(metadata ? { metadata } : {}) } });
  }
  sendImage(botId, imgUrl, displayDuration, metadata) {
    return this.request('POST', `/bots/${botId}/send_image`, {
      body: { img_url: imgUrl, ...(displayDuration ? { display_duration: displayDuration } : {}), ...(metadata ? { metadata } : {}) },
    });
  }

  // ── Transcription ─────────────────────────────────────────────────────
  transcriptions(botId) { return this.request('GET', `/bots/${botId}/transcriptions`); }
  transcribe(botId, provider, callbackUrl) {
    return this.request('POST', `/bots/${botId}/transcribe`, {
      body: { provider, ...(callbackUrl ? { callback_url: callbackUrl } : {}) },
    });
  }
  getTranscriptById(transcriptId, { raw = false } = {}) {
    return this.request('GET', `/transcript/${transcriptId}/get_transcript`, { query: { raw: String(raw) } });
  }

  /**
   * Resolve a bot's transcript_id. transcript_id is NOT delivered in webhooks -
   * canonical sources: GET /bots/{id}/detail (bot_details.transcript_id),
   * the create_bot response, or GET /bots/{id}/transcriptions.
   */
  async resolveTranscriptId(botId) {
    try {
      const { data } = await this.botDetail(botId);
      const tid = data?.bot_details?.transcript_id || data?.transcript_id;
      if (tid) return tid;
    } catch { /* fall through to /transcriptions */ }
    const { data } = await this.transcriptions(botId);
    const items = data?.transcriptions || [];
    const done = items.find((t) => /success|completed/i.test(t.status || '')) || items[0];
    return done?.transcript_id || null;
  }

  /** Fetch a bot's transcript, optionally polling until it is ready. */
  async getTranscript(botId, { raw = false, wait = false, timeoutMs = 600_000, intervalMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    // one immediate attempt, then poll if wait=true
    for (;;) {
      const tid = await this.resolveTranscriptId(botId);
      if (tid) {
        try {
          const { data } = await this.getTranscriptById(tid, { raw });
          // Live API may wrap segments in a `message` key: { message: [ {speaker, transcript, ...} ] }
          const segments = Array.isArray(data) ? data : (Array.isArray(data?.message) ? data.message : data);
          if (segments && (Array.isArray(segments) ? segments.length : true)) {
            return { transcript_id: tid, transcript: segments };
          }
        } catch (e) {
          if (!wait || (e.status && e.status !== 404 && e.status !== 400)) throw e;
        }
      }
      if (!wait || Date.now() > deadline) {
        if (!wait) return { transcript_id: tid, transcript: null };
        throw new ApiError(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for transcript of bot ${botId}`, { path: `/bots/${botId}` });
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  // ── Calendar ──────────────────────────────────────────────────────────
  connectCalendar({ clientId, clientSecret, refreshToken }) {
    return this.request('POST', '/calendar/create_calendar', {
      body: { google_client_id: clientId, google_client_secret: clientSecret, google_refresh_token: refreshToken },
    });
  }
  disconnectCalendar({ clientId, clientSecret, refreshToken }) {
    return this.request('POST', '/calendar/disconnect', {
      body: { google_client_id: clientId, google_client_secret: clientSecret, google_refresh_token: refreshToken },
    });
  }
  listCalendars() { return this.request('GET', '/calendar'); }
  calendarEvents() { return this.request('GET', '/calendar/events'); }
  scheduleEvent(eventId) { return this.request('POST', `/calendar/schedule/${eventId}`); }
  unscheduleEvent(eventId) { return this.request('DELETE', `/calendar/schedule/${eventId}`); }
  toggleRecurrence(eventId, enabled) {
    return this.request('POST', '/calendar/toggle-recurrence', { body: { event_id: eventId, recurring_enabled: enabled } });
  }
  autoScheduleEnable(defaultBotConfig) {
    return this.request('POST', '/calendar/auto-schedule/enable', { body: { default_bot_config: defaultBotConfig } });
  }
  autoScheduleDisable(defaultBotConfig) {
    return this.request('POST', '/calendar/auto-schedule/disable', { body: { default_bot_config: defaultBotConfig || {} } });
  }
  rescheduleBot(botId, joinTime) {
    return this.request('PATCH', `/calendar/scheduled_bots/${botId}`, { body: { scheduled_join_time: joinTime } });
  }
  deleteScheduledBot(botId) { return this.request('DELETE', `/calendar/scheduled_bots/${botId}`); }

  // ── MIA (conversational agents) ───────────────────────────────────────
  miaList() { return this.request('GET', '/mia'); }
  miaCreate(config) { return this.request('POST', '/mia', { body: config }); }
  miaUpdate(config) { return this.request('PUT', '/mia', { body: config }); }
  miaDelete(agentConfigId) { return this.request('DELETE', '/mia', { query: { agent_config_id: agentConfigId } }); }

  // ── Zoom RTMS (botless Zoom sessions, stored as bots with platform "ZoomRTMS") ──
  // Registering a Zoom app needs its client secret, so this server only reads apps.
  listZoomApps() { return this.request('GET', '/zoom/oauth/apps'); }
  rtmsSession(botId) { return this.request('GET', `/meeting_direct_connect/${encodeURIComponent(botId)}`); }
  leaveRtmsSession(botId) { return this.request('POST', `/meeting_direct_connect/${encodeURIComponent(botId)}/leave`); }
}

const ZOOM_APP_SECRET_KEYS = ['client_secret', 'webhook_secret', 'secret_token'];

/** Drop Zoom app credentials from an API response. The API never returns them; this is a guard. */
export function redactZoomApps(data) {
  const strip = (app) => {
    if (!app || typeof app !== 'object') return app;
    const out = { ...app };
    for (const k of ZOOM_APP_SECRET_KEYS) delete out[k];
    return out;
  };
  if (Array.isArray(data?.apps)) return { ...data, apps: data.apps.map(strip) };
  return strip(data);
}

/** Build a create_bot payload from CLI-ish options, applying safe defaults. */
export function buildCreateBotPayload(opts) {
  const payload = {
    meeting_link: opts.meetingLink,
    bot_name: opts.name || 'MeetStream Bot',
    video_required: Boolean(opts.video),
  };
  if (opts.botMessage) payload.bot_message = opts.botMessage;
  if (opts.imageUrl) payload.bot_image_url = opts.imageUrl; // must be a PUBLIC url
  if (opts.callback) payload.callback_url = opts.callback;
  if (opts.joinAt) payload.join_at = opts.joinAt;
  if (opts.agentConfigId) payload.agent_config_id = opts.agentConfigId;
  if (opts.separateAudio) payload.audio_separate_streams = true;
  // Per-participant video is opt-in only: never set implicitly.
  if (opts.separateVideo) payload.video_separate_streams = true;
  if (opts.liveTranscriptWebhook) payload.live_transcription_required = { webhook_url: opts.liveTranscriptWebhook };
  if (opts.liveAudioWs) payload.live_audio_required = { websocket_url: opts.liveAudioWs };
  if (opts.liveVideoWs) payload.live_video_required = { websocket_url: opts.liveVideoWs };
  if (opts.socketWs) payload.socket_connection_url = { websocket_url: opts.socketWs };
  if (opts.attrs && Object.keys(opts.attrs).length) payload.custom_attributes = opts.attrs;

  // Signed-in joins. The domain must already be registered on the account
  // (google-login-domains / teams-login-domains); the API returns 400 otherwise.
  if (opts.googleLoginDomain && opts.teamsLoginDomain) {
    throw new Error('Pass only one of google_login_domain or teams_login_domain.');
  }
  if ((opts.signInEmail || opts.strictEmail !== undefined) && !opts.googleLoginDomain && !opts.teamsLoginDomain) {
    throw new Error('sign_in_email and strict_email need google_login_domain or teams_login_domain.');
  }
  const signIn = (domainKey, domain) => ({
    login_required: true,
    [domainKey]: domain,
    ...(opts.signInEmail ? { sign_in_email: opts.signInEmail } : {}),
    ...(opts.strictEmail !== undefined ? { strict_email: Boolean(opts.strictEmail) } : {}),
  });
  if (opts.googleLoginDomain) payload.google_meet = signIn('google_login_domain', opts.googleLoginDomain);
  if (opts.teamsLoginDomain) payload.teams = signIn('teams_login_domain', opts.teamsLoginDomain);

  // Authenticated Zoom joins: HTTPS endpoints on the caller's server that return a fresh token.
  if (opts.zoomZakUrl && opts.zoomObfUrl) throw new Error('Pass only one of zoom_zak_url or zoom_obf_url.');
  if (opts.zoomZakUrl) payload.zoom = { zak_url: opts.zoomZakUrl };
  if (opts.zoomObfUrl) payload.zoom = { obf_url: opts.zoomObfUrl };

  if (opts.transcript) {
    const provider = {};
    const p = opts.transcript;
    if (p === 'deepgram') provider.deepgram = { model: 'nova-3', language: opts.language || 'en', diarize: true };
    else if (p === 'assemblyai') provider.assemblyai = { speech_models: ['best'], language_code: opts.language || 'en_us', speaker_labels: true };
    else if (p === 'sarvam') provider.sarvam = { model: 'saarika:v2', language_code: opts.language || 'en-IN', mode: 'batch', with_diarization: true };
    else if (p === 'meetstream') provider.meetstream = { language: opts.language || 'auto', translate: false };
    else if (p === 'jigsawstack') provider.jigsawstack = { language: opts.language || 'auto', translate: false, by_speaker: true };
    else if (p === 'meeting_captions') provider.meeting_captions = {};
    else if (p === 'deepgram_streaming') provider.deepgram_streaming = { model: 'nova-3', language: opts.language || 'en' };
    else if (p === 'assemblyai_streaming') provider.assemblyai_streaming = {};
    else provider[p] = {};
    payload.recording_config = {
      ...(payload.recording_config || {}),
      transcript: { provider },
    };
  }
  if (opts.retentionHours) {
    payload.recording_config = {
      ...(payload.recording_config || {}),
      retention: { type: 'timed', hours: Number(opts.retentionHours) },
    };
  }

  // Video defaults: audio only unless video was asked for, and when it was,
  // speaker view unless grid was asked for (the API itself defaults to grid_view).
  // video_layout only applies to mixed video, so it is skipped for audio-only bots.
  if (payload.video_required) {
    const layout = (opts.videoLayout || 'speaker_view').toLowerCase();
    if (!['speaker_view', 'grid_view'].includes(layout)) {
      throw new Error("video_layout must be 'speaker_view' or 'grid_view'.");
    }
    payload.recording_config = { ...(payload.recording_config || {}), video_layout: layout };
  } else if (opts.videoLayout) {
    throw new Error('video_layout needs record_video: true (an audio-only bot records no mixed video).');
  }

  // Sensible timeouts so bots never sit in empty meetings.
  // recording_permission_denied_timeout: Zoom-only, MINIMUM 60 (lower → HTTP 400).
  payload.automatic_leave = {
    waiting_room_timeout: Number(opts.waitingRoomTimeout ?? 300),
    everyone_left_timeout: Number(opts.everyoneLeftTimeout ?? 60),
    in_call_recording_timeout: Number(opts.maxRecordingSeconds ?? 14400),
    recording_permission_denied_timeout: Math.max(60, Number(opts.permissionDeniedTimeout ?? 60)),
  };
  return payload;
}
