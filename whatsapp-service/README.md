# NOVA NEWS WhatsApp Service

This folder contains a separate WhatsApp delivery service. It does not modify the Android app or its APK workflow.

## Runtime settings

Set these as private environment variables on the host. Do not commit real values:

- `PORT`: supplied by the host, or 3001 for local testing.
- `API_SECRET`: a long, random secret used to protect all admin and messaging endpoints. The service refuses to start if it is missing.
- `WHATSAPP_PHONE`: the additional WhatsApp account number in international digits-only format.
- `AUTH_DIR`: persistent session directory. On the existing SKYHOST volume, use `/data/whatsapp-auth`.
- `NOVA_NEWS_GROUP_ID`: WhatsApp group JID ending in `@g.us`, obtained from `GET /messages/groups`.
- `NEWS_INTERVAL_MINUTES`: publishing interval in minutes (default 30; minimum 15).
- `NEWS_STATE_FILE`: persistent duplicate-prevention file; use `/data/nova-news-state.json`.

The persistent volume must be mounted at `/data`. Never upload the auth directory or share its contents.

## Endpoints

- `GET /health`: public health check; does not reveal session details.
- `GET /admin/status`: protected connection status and current pairing code.
- `GET /messages/groups`: protected list of groups joined by the linked account.
- `POST /messages/send-group`: protected single-message send to a selected group.
- `GET /news/status`: protected scheduler status.
- `POST /news/run`: protected manual news fetch and test publication.

Every protected request requires `Authorization: Bearer API_SECRET`.

## Important

Baileys is an unofficial WhatsApp Web integration, not an official WhatsApp Business API. It may stop working when WhatsApp changes its protocol and use can lead to account restrictions. Use only the additional account and follow WhatsApp's terms. The news scheduler reads Arabic Google News RSS topic feeds (world, business, technology, science, sports, health and entertainment), sends up to three fresh headlines per cycle every 30 minutes, and stores sent links on the persistent `/data` volume to reduce duplicates. It needs no API key. Google News RSS is an observed feed interface, not a documented Google API, so feed availability must be monitored. The scheduler stays idle until `NOVA_NEWS_GROUP_ID` is configured.
