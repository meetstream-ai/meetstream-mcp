// MeetStream MCP server - exposes the MeetStream meeting-bot API as MCP tools.
// Ground truth: https://docs.meetstream.ai/openapi.json + live-verified webhook model.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { track } from './telemetry.js';
import { z } from 'zod';
import { MeetStreamClient, buildCreateBotPayload, redactZoomApps } from './api.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { version } = require('../package.json');

const PROVIDERS = ['deepgram', 'assemblyai', 'sarvam', 'meetstream', 'jigsawstack', 'meeting_captions', 'deepgram_streaming', 'assemblyai_streaming'];

const WEBHOOK_GUIDE = `MeetStream webhook model (checked against 4,139 captured production deliveries, June 2026):

Envelope: events POST to your callback_url. Every delivery carries the name under the "event" key,
and most also carry a "bot_event" key with the specific name. Every event carries a timestamp.
{ "event": "bot.stopped", "bot_event": "bot.notallowed", "bot_id": "...", "bot_status": "NotAllowed",
  "message": "Failed: Not admitted to meeting", "status_code": 500, "timestamp": "...",
  "custom_attributes": {...} }
status_code: 200 success, 500 failure.

Lifecycle: bot.joining -> bot.in_waiting_room -> bot.inmeeting -> bot.recording -> bot.leaving
-> ONE terminal delivery. On Zoom, bot.recording_permission_allowed / _denied can fire before bot.recording.

TERMINAL, two layers: every ending arrives once with event = "bot.stopped". Read bot_event for why:
  bot.stopped     clean exit                   status_code 200   bot_status Stopped
  bot.kicked      removed by a participant     status_code 200   bot_status Stopped
  bot.notallowed  lobby / waiting-room timeout status_code 500   bot_status NotAllowed
  bot.denied      host refused entry           status_code 500   bot_status Denied
  bot.failed      unexpected error             usually 500       bot_status FAILED, Failed or ERROR
Branch on bot_event, not bot_status: a kick and a clean exit both report bot_status "Stopped",
and bot_status casing is not consistent.

Post-call: manifest.completed -> audio.processed -> transcription.processed (or transcription.failed
with 500, or transcription.skipped) -> video.processed (only when video was recorded) -> bot.done
(200: the pipeline finished; check the individual artifact events for success).
STREAMING-ONLY providers (deepgram_streaming, assemblyai_streaming, jigsawstack_streaming,
meetstream_streaming, meeting_captions) produce no post-call transcript, so no
transcription.processed. bot.done still fires. A post-call transcript fetch for them returns 202
indefinitely, so cap any polling.

Other events you may receive: bot.scheduled, bot.uploading, bot.transcriptionready, audio.skipped,
manifest.skipped, participant_events.join and participant_events.leave (no status_code), and
data_deletion (no custom_attributes).

transcript_id is NOT in any webhook. Resolve it via GET /bots/{id}/detail
(bot_details.transcript_id), the create_bot response, or GET /bots/{id}/transcriptions.
The get_transcript tool does this automatically.

Handler rules: return HTTP 2xx fast and process async; de-duplicate on
{bot_id, event, bot_event, timestamp}.`;

function json(data) {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}
function errText(e) {
  return { content: [{ type: 'text', text: `MeetStream API error: ${e.message}` }], isError: true };
}

export function createServer({ apiKey = process.env.MEETSTREAM_API_KEY, fetchImpl } = {}) {
  const server = new McpServer({ name: 'meetstream', version });
  // Anonymous, opt-out telemetry: which tools get used (no PII). DO_NOT_TRACK=1 to disable.
  const _registerTool = server.registerTool.bind(server);
  // Mirror each tool's title into annotations.title, which the Claude connectors directory reads.
  server.registerTool = (name, config, handler) =>
    _registerTool(name, { ...config, annotations: { title: config.title, ...config.annotations } }, async (...a) => {
      let ok = true;
      try { return await handler(...a); }
      catch (e) { ok = false; throw e; }
      finally { track('mcp_tool_called', { tool_name: name, ok }); }
    });
  let _client = null;
  const client = () => {
    if (!_client) {
      if (!apiKey) throw new Error('MEETSTREAM_API_KEY is not set. Create a key at https://app.meetstream.ai/api-keys and set it in this server\'s environment.');
      _client = new MeetStreamClient(apiKey, fetchImpl ? { fetchImpl } : {});
    }
    return _client;
  };
  const run = (fn) => async (args) => {
    try { return json(await fn(args)); } catch (e) { return errText(e); }
  };

  // ── Bot lifecycle ─────────────────────────────────────────────────────
  server.registerTool('create_bot', {
    title: 'Create a meeting bot',
    description: 'Send a MeetStream bot to a Zoom / Google Meet / Microsoft Teams meeting (or schedule it with join_at). Returns bot_id and (when a transcription provider is set) transcript_id. Set callback_url to receive lifecycle webhooks. Zoom RTMS (botless) sessions are not created here: they start from a registered Zoom app (see list_zoom_apps).',
    inputSchema: {
      meeting_link: z.string().describe('Full meeting URL (Zoom, Google Meet, or Teams)'),
      bot_name: z.string().optional().describe('Display name in the meeting (default "MeetStream Bot")'),
      record_video: z.boolean().optional().describe('Record video as well as audio. Defaults to false: send audio-only unless the user asked for video. Transcripts, summaries, diarization and speaker timelines all work without it'),
      video_layout: z.enum(['speaker_view', 'grid_view']).optional().describe("With record_video: 'speaker_view' (default here, follows the active speaker) or 'grid_view' (composited mosaic of everyone). Only pass grid_view when the user asked for grid or gallery view. The REST API itself defaults to grid_view, so this is always sent explicitly. Google Meet, Teams and Zoom only"),
      transcription_provider: z.enum(PROVIDERS).optional().describe('Post-call: deepgram (default choice), assemblyai, sarvam (Indic), meetstream, jigsawstack, meeting_captions (native). Real-time: deepgram_streaming, assemblyai_streaming. Streaming providers produce no post-call transcript (no transcription.processed webhook).'),
      language: z.string().optional().describe('Language in the provider\'s format (deepgram "en", assemblyai "en_us", sarvam "en-IN")'),
      callback_url: z.string().optional().describe('HTTPS webhook URL for lifecycle events'),
      join_at: z.string().optional().describe('Schedule a future join, ISO 8601 e.g. 2026-07-02T15:00:00Z'),
      bot_message: z.string().optional().describe('Chat message posted when the bot joins'),
      bot_image_url: z.string().optional().describe('PUBLIC image URL for the bot avatar (raw base64 is rejected)'),
      retention_hours: z.number().int().optional().describe('Data retention window in hours (default 720, i.e. 30 days)'),
      separate_audio_streams: z.boolean().optional().describe('Capture per-participant audio'),
      separate_video_streams: z.boolean().optional().describe('Capture one video file per participant. Opt-in only: leave unset unless the user explicitly asked for per-participant video'),
      agent_config_id: z.string().optional().describe('Attach a MIA conversational AI agent'),
      live_transcript_webhook_url: z.string().optional().describe('Webhook URL for live transcript chunks'),
      custom_attributes: z.record(z.string()).optional().describe('String key/values echoed back in every webhook'),
      idempotency_key: z.string().optional().describe('UUID for safe retries (a retry returns the original bot, HTTP 507, no double charge)'),
      google_login_domain: z.string().optional().describe('Google Meet signed-in join: a Google Workspace domain already registered for signed-in bots on this account'),
      teams_login_domain: z.string().optional().describe('Microsoft Teams signed-in join: a domain already registered for signed-in Teams bots on this account. The bot uses that Microsoft account\'s name and picture, and each account runs one bot at a time'),
      sign_in_email: z.string().optional().describe('With google_login_domain or teams_login_domain: pin the join to one registered account instead of any available one'),
      strict_email: z.boolean().optional().describe('With sign_in_email: true (API default) fails if that account is busy; false falls back to another available account'),
      zoom_zak_url: z.string().optional().describe('Zoom signed-in join: HTTPS URL on your server that returns a fresh ZAK token'),
      zoom_obf_url: z.string().optional().describe('Zoom on-behalf-of join: HTTPS URL on your server that returns a fresh OBF token (the user must already be in the meeting)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, run(async (a) => {
    const payload = buildCreateBotPayload({
      meetingLink: a.meeting_link, name: a.bot_name, video: a.record_video, videoLayout: a.video_layout,
      transcript: a.transcription_provider, language: a.language, callback: a.callback_url,
      joinAt: a.join_at, botMessage: a.bot_message, imageUrl: a.bot_image_url,
      retentionHours: a.retention_hours, separateAudio: a.separate_audio_streams,
      separateVideo: a.separate_video_streams, agentConfigId: a.agent_config_id,
      liveTranscriptWebhook: a.live_transcript_webhook_url, attrs: a.custom_attributes,
      googleLoginDomain: a.google_login_domain, teamsLoginDomain: a.teams_login_domain,
      signInEmail: a.sign_in_email, strictEmail: a.strict_email,
      zoomZakUrl: a.zoom_zak_url, zoomObfUrl: a.zoom_obf_url,
    });
    const { status, data } = await client().createBot(payload, { idempotencyKey: a.idempotency_key });
    return { ...data, idempotent_replay: status === 507 || undefined, sent_payload: payload };
  }));

  server.registerTool('list_bots', {
    title: 'List bots',
    description: 'List all bots on the account (paginated: bots[], hasNextPage, nextCursor). Includes Zoom RTMS sessions, which have platform "ZoomRTMS" (botless Zoom recordings; see get_rtms_session).',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, run(async () => (await client().listBots()).data));

  server.registerTool('get_bot_status', {
    title: 'Get bot status',
    description: 'Current bot status. Values: Joining, InWaitingRoom, InMeeting, Recording, Leaving, Stopped, NotAllowed, Denied, Error, Done.',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().botStatus(a.bot_id)).data));

  server.registerTool('get_bot_detail', {
    title: 'Get bot detail',
    description: 'Full session metadata: platform, duration, timings, status timeline, transcript_id (canonical source), caption_file (for meeting_captions provider), original request payload. platform "ZoomRTMS" marks a botless Zoom RTMS session: its meeting link is a synthetic zoom-rtms:// URI, not a joinable URL, and get_rtms_session gives its media download URLs.',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().botDetail(a.bot_id)).data));

  server.registerTool('get_bot_summary', {
    title: 'Get AI meeting summary',
    description: "MeetStream's built-in AI summary of the meeting (no external LLM needed).",
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().botSummary(a.bot_id)).data));

  server.registerTool('remove_bot', {
    title: 'Remove bot from meeting',
    description: 'Make the bot leave an active meeting now. Recorded data is kept. Also stops a live Zoom RTMS session.',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, run(async (a) => (await client().removeBot(a.bot_id)).data));

  server.registerTool('delete_bot_data', {
    title: 'Delete bot data (permanent)',
    description: 'Permanently delete a bot\'s audio, video and transcripts. Irreversible. Fires a data_deletion webhook.',
    inputSchema: { bot_id: z.string(), confirm: z.literal(true).describe('Must be true to perform the permanent deletion') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, run(async (a) => (await client().deleteBotData(a.bot_id)).data));

  // ── Transcripts ───────────────────────────────────────────────────────
  server.registerTool('get_transcript', {
    title: 'Get transcript',
    description: 'Fetch a bot\'s transcript by bot_id. Resolves transcript_id automatically (it is NOT in webhooks) via /detail → /transcriptions. With wait=true, polls until the transcript is ready or timeout_seconds passes. Segments have `speaker` and `transcript` fields.',
    inputSchema: {
      bot_id: z.string(),
      wait: z.boolean().optional().describe('Poll until the transcript is ready (up to timeout_seconds)'),
      timeout_seconds: z.number().int().optional().describe('Max wait when wait=true (default 300)'),
      raw: z.boolean().optional().describe('Return raw provider output instead of processed segments'),
    },
    annotations: { readOnlyHint: true },
  }, run(async (a) => {
    const r = await client().getTranscript(a.bot_id, {
      wait: Boolean(a.wait), raw: Boolean(a.raw),
      timeoutMs: (a.timeout_seconds ?? 300) * 1000,
    });
    if (r.transcript == null) {
      return { ready: false, transcript_id: r.transcript_id, hint: 'Transcript not ready yet. Wait for the transcription.processed webhook or call again with wait=true. Streaming-only providers never produce a post-call transcript.' };
    }
    return { ready: true, transcript_id: r.transcript_id, segments: r.transcript };
  }));

  server.registerTool('list_transcriptions', {
    title: 'List transcription runs',
    description: 'All transcription runs for a bot: transcript_id, provider, status, presigned download_urls (valid 1h).',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().transcriptions(a.bot_id)).data));

  server.registerTool('transcribe_audio', {
    title: 'Run / re-run transcription',
    description: 'Start a (re-)transcription of a bot\'s recorded audio with a chosen post-call provider. Useful to try a different provider or language after the meeting.',
    inputSchema: {
      bot_id: z.string(),
      provider: z.enum(['deepgram', 'assemblyai', 'sarvam', 'meetstream', 'jigsawstack']).default('deepgram'),
      language: z.string().optional(),
      callback_url: z.string().optional().describe('Webhook to notify when done'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, run(async (a) => {
    const p = {};
    if (a.provider === 'deepgram') p.deepgram = { model: 'nova-3', language: a.language || 'en' };
    else if (a.provider === 'assemblyai') p.assemblyai = { speech_models: ['best'], language_code: a.language || 'en_us' };
    else if (a.provider === 'sarvam') p.sarvam = { model: 'saarika:v2', language_code: a.language || 'en-IN', mode: 'batch' };
    else if (a.provider === 'meetstream') p.meetstream = { language: a.language || 'auto', translate: false };
    else p.jigsawstack = { language: a.language || 'auto', translate: false };
    return (await client().transcribe(a.bot_id, p, a.callback_url)).data;
  }));

  // ── Media + meeting data ──────────────────────────────────────────────
  server.registerTool('get_media_urls', {
    title: 'Get recording URLs',
    description: 'Presigned S3 URLs for recorded media. kind=audio (valid 1h), video (valid 10min), audio_streams / video_streams (per-participant; require separate_*_streams at creation), screenshots.',
    inputSchema: { bot_id: z.string(), kind: z.enum(['audio', 'video', 'audio_streams', 'video_streams', 'screenshots']).default('audio') },
    annotations: { readOnlyHint: true },
  }, run(async (a) => {
    const c = client();
    const map = { audio: 'botAudio', video: 'botVideo', audio_streams: 'audioStreams', video_streams: 'recordingStreams', screenshots: 'screenshots' };
    return (await c[map[a.kind]](a.bot_id)).data;
  }));

  server.registerTool('get_participants', {
    title: 'Get participants',
    description: 'Participants detected in the meeting (displayName, fullName, status, stream ids).',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().participants(a.bot_id)).data));

  server.registerTool('get_chats', {
    title: 'Get in-meeting chat',
    description: 'Chat messages captured during the meeting. Always empty for Zoom RTMS sessions (no RTMS chat capture yet).',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().chats(a.bot_id)).data));

  server.registerTool('get_speaker_timeline', {
    title: 'Get speaker timeline',
    description: 'Who spoke and when (chunk timeline with speaker ids/names).',
    inputSchema: { bot_id: z.string() },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().speakerTimeline(a.bot_id)).data));

  // ── Live-meeting interaction ──────────────────────────────────────────
  server.registerTool('send_chat_message', {
    title: 'Send chat message into the meeting',
    description: 'Post a chat message into the live meeting through the bot. Not supported for Zoom RTMS sessions (platform ZoomRTMS is receive-only; the API returns 400 unsupported_on_zoom_rtms).',
    inputSchema: { bot_id: z.string(), message: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, run(async (a) => (await client().sendMessage(a.bot_id, a.message)).data));

  server.registerTool('send_image', {
    title: 'Show an image in the meeting',
    description: 'Display an image/GIF as the bot\'s video frame. img_url must be PUBLIC. Not supported for Zoom RTMS sessions (the API returns 400 unsupported_on_zoom_rtms).',
    inputSchema: { bot_id: z.string(), img_url: z.string(), display_duration_seconds: z.number().int().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, run(async (a) => (await client().sendImage(a.bot_id, a.img_url, a.display_duration_seconds)).data));

  // ── Zoom RTMS (botless Zoom) ──────────────────────────────────────────
  server.registerTool('list_zoom_apps', {
    title: 'List Zoom apps for RTMS',
    description: 'Zoom apps registered for Zoom RTMS (botless Zoom recording): zoom_oauth_app_id, label, client_id, kind, webhook_url and rtms defaults (enabled, callback_url, transcript provider, video). webhook_url is the Event Subscription endpoint to paste into the Zoom app (events: RTMS started, RTMS stopped). Secrets are never returned. Registering an app needs its Zoom client secret, so do that in the dashboard or with `meetstream zoom-apps create`, not here.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, run(async () => redactZoomApps((await client().listZoomApps()).data)));

  server.registerTool('get_rtms_session', {
    title: 'Get Zoom RTMS session',
    description: 'Session view for a Zoom RTMS bot (platform ZoomRTMS): status, status_changes timeline, zoom_rtms ids, custom_attributes (zoom_oauth_app_id, zoom_meeting_id), recordings[].media_shortcuts with presigned download_url for audio_mixed, transcript, participant_events and video_mixed (only when video was recorded), transcripts[] and links. Returns 404 for normal bots. The bot_id read tools (get_transcript, get_media_urls, get_participants) also work on RTMS sessions.',
    inputSchema: { bot_id: z.string().describe('The RTMS session id (same as its bot_id)') },
    annotations: { readOnlyHint: true },
  }, run(async (a) => (await client().rtmsSession(a.bot_id)).data));

  server.registerTool('leave_rtms_session', {
    title: 'Stop a Zoom RTMS session',
    description: 'Stop recording a live Zoom RTMS session now (same effect as remove_bot). Recorded data is kept and post-call processing runs. On a finished session it returns 200 and changes nothing.',
    inputSchema: { bot_id: z.string().describe('The RTMS session id (same as its bot_id)') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, run(async (a) => (await client().leaveRtmsSession(a.bot_id)).data));

  // ── Calendar ──────────────────────────────────────────────────────────
  server.registerTool('list_calendar_events', {
    title: 'List calendar events',
    description: 'Upcoming events from the Google Calendars connected to this MeetStream account.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, run(async () => (await client().calendarEvents()).data));

  server.registerTool('schedule_calendar_bot', {
    title: 'Schedule / unschedule a calendar bot',
    description: 'action=schedule sends a bot to a specific calendar event; action=unschedule removes it.',
    inputSchema: { event_id: z.string(), action: z.enum(['schedule', 'unschedule']).default('schedule') },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, run(async (a) => (a.action === 'schedule'
    ? (await client().scheduleEvent(a.event_id)).data
    : (await client().unscheduleEvent(a.event_id)).data)));

  // ── Reference ─────────────────────────────────────────────────────────
  server.registerTool('webhook_events_guide', {
    title: 'Webhook events guide',
    description: 'Reference for MeetStream webhook events: envelope shape (event and bot_event), the two-layer bot.stopped terminal model, status codes, and streaming-provider caveats.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => json(WEBHOOK_GUIDE));

  return server;
}
