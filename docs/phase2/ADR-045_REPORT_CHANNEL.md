# ADR-045: the core's own report channel (Telegram)

Status: accepted (2026-12-06). Trigger: the owner wants to work without opening the dashboard - the core
should report an outcome to him directly.

## Decision
1. One outbound transport, Telegram Bot API `sendMessage`, from the core itself. No inbound polling, no
   bot framework, no new server.
2. Off unless configured: `NEXUS_TELEGRAM_BOT_TOKEN` + `NEXUS_TELEGRAM_CHAT_ID`. With either missing the
   channel reports `enabled: false` and the test route refuses with `TELEGRAM_NOT_CONFIGURED` - it never
   claims a message it did not send.
3. The token is a secret: it is never logged, never echoed in a response, never stored in the database.
   `GET /v1/sandbox/notifications/status` shows whether a token is set and which API base is used, nothing
   more. A transport error is reported by kind, never by the URL (the URL carries the token).
4. The token only travels over TLS. Plain `http://` is accepted only for `127.0.0.1` and `localhost`, which
   is how the test suite drives the real send path against a stand-in receiver.
5. What is reported: one short pointer per execution - outcome, capability key, org, execution id. Never the
   input, never the output, never a secret. Reporting runs on its own worker thread, so a slow or broken
   channel never slows down or fails the work it reports on.
6. `POST /v1/sandbox/notifications/test` sends one real message and returns the channel's own answer, so the
   channel is proven by a real delivery, not by configuration existing.

## Proof
`cargo test` in `services/core`: the base-URL rule, the payload shape, the report text, and a real send
against a loopback stand-in receiver - a genuine HTTP POST to `/bot<token>/sendMessage` carrying the chat id
and the text, parsed back from a real response body.

## Not done
No inbound commands, no per-event routing, no Slack or Discord transports, no retry queue. The owner has to
provide the bot token and the chat id (a BotFather step) before a live message can be sent.

## Amendment (2026-12-06): one digest instead of one message per event
The owner's rule: noise kills the signal, and a message per event means nobody reads any of them.
- Every reportable event is now **recorded** in `report_events` (kind, subject, status) instead of being
  pushed. `POST /v1/sandbox/notifications/digest` builds **one** message from everything not yet reported:
  counts per kind, the executions that did not succeed, and every approval still waiting for a decision.
- Only a delivered digest marks its events reported (`notified_at`); a failed send loses nothing and the
  next digest carries those events again. An empty digest sends nothing at all.
- The core has no timer, so the digest is triggered by whoever owns the schedule. That is deliberate: the
  same endpoint is what a cron calls once a day.
- **Exception:** a pending approval still goes out immediately (`report_approval`) and is also recorded, so
  the digest keeps showing it until it is decided. An approval is the one event where waiting a day is
  worse than one extra message.
